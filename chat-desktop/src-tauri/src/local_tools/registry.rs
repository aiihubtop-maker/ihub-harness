use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    Read,
    Write,
    Execute,
}

impl Risk {
    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "read" => Ok(Self::Read),
            "write" => Ok(Self::Write),
            "execute" => Ok(Self::Execute),
            _ => Err(format!("未知风险类别：{value}")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathRule {
    /// 命令类工具不解析工作区文件路径。
    None,
    /// 路径必须已存在（读取、搜索、元信息）。
    Existing,
    /// 允许在工作区内新建文件。
    Create,
}

pub struct Context<'a> {
    pub root: &'a Path,
    pub path: Option<&'a Path>,
    pub call: &'a Call,
    pub full: bool,
    pub before: Option<String>,
}

#[derive(Serialize)]
pub struct Tool {
    pub name: &'static str,
    pub description: &'static str,
    pub parameters: Value,
    pub risk: Risk,
    pub execution: &'static str,
    pub revision: &'static str,
    pub supported_modes: &'static [&'static str],
    #[serde(skip_serializing)]
    pub path_rule: PathRule,
    #[serde(skip_serializing)]
    pub execute: fn(&Context) -> Result<Value>,
}

/// 返回给前端的统一工具注册表条目（聚合内置工具与动态发现的 MCP 工具）。
#[derive(Clone, Debug, Serialize)]
pub struct ToolEntry {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub risk: Risk,
    pub execution: String,
    pub revision: String,
    pub supported_modes: Vec<String>,
}

impl From<Tool> for ToolEntry {
    fn from(tool: Tool) -> Self {
        Self {
            name: tool.name.to_owned(),
            description: tool.description.to_owned(),
            parameters: tool.parameters,
            risk: tool.risk,
            execution: tool.execution.to_owned(),
            revision: tool.revision.to_owned(),
            supported_modes: tool.supported_modes.iter().map(|s| (*s).to_owned()).collect(),
        }
    }
}

/// 注册表按模块聚合，顺序固定：只读与检索、文件变更、补丁、命令、运行环境。
///
/// 各工具的参数契约、风险登记与支持模式由所属模块维护，集成层只负责聚合与查找；
/// `paths` 只提供路径守卫，不注册工具。
pub fn tools() -> Vec<Tool> {
    let mut list = Vec::new();
    list.extend(super::files::tools());
    list.extend(super::search::tools());
    list.extend(super::mutations::tools());
    list.extend(super::patch::tools());
    list.extend(super::commands::tools());
    list.extend(super::environment::tools());
    list.extend(super::browser::tools());
    list
}

pub fn find(name: &str) -> Option<Tool> {
    tools().into_iter().find(|tool| tool.name == name)
}
