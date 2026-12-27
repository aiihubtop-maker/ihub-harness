# Desktop 技能市场协议（`desktop-skill-market`）

> 适用范围：`chat-desktop` 从用户配置的远端技能市场 JSON 地址拉取技能清单、展示图标并受控下载安装本地 `stdio` MCP 程序。
> 托管目录：`app_config_dir()/stdio/`（复用 `src-tauri/src/local_tools/mcp/stdio_store.rs`）。
> 定版说明：本契约为正式定版结构（`schema_version: 1`），后续变更仅允许向后兼容的增量字段。

---

## 1. 顶层清单结构

```json
{
  "schema_version": 1,
  "updated_at": "2026-12-25T15:30:00Z",
  "key_id": "market-2026-01",
  "signature": "base64-ed25519-signature-of-canonical-skills-json",
  "skills": [
    {
      "id": "demo-stdio-skill",
      "name": "示例技能",
      "description": "一句话说明功能用途",
      "category": "productivity",
      "tags": ["file", "search"],
      "icon": "https://cdn.example.com/skills/demo/icon.png",
      "author": "iHub Team",
      "homepage": "https://example.com/skills/demo",
      "license": "MIT",
      "version": "1.2.0",
      "min_app_version": "0.1.4",
      "status": "active",
      "revoked_versions": [],
      "changelog": "修复若干稳定性问题",
      "permissions": ["读取本地工作区文件", "访问外部 HTTPS API"],
      "mcp": {
        "transport": "stdio",
        "args": ["--mode", "mcp"],
        "timeout_secs": 30,
        "env": [
          {
            "key": "DEMO_API_KEY",
            "label": "API Key",
            "description": "用于调用第三方接口",
            "placeholder": "sk-...",
            "default": "",
            "required": true,
            "secret": true
          }
        ]
      },
      "artifacts": [
        {
          "os": "windows",
          "arch": "x86_64",
          "min_os_version": "10.0.19041",
          "format": "binary",
          "file_name": "demo-stdio-skill.exe",
          "entry": "demo-stdio-skill.exe",
          "url": "https://cdn.example.com/skills/demo/1.2.0/demo-stdio-skill-win-x64.exe",
          "size_bytes": 12345678,
          "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          "key_id": "market-2026-01",
          "signature": "base64-ed25519-signature-of-sha256"
        },
        {
          "os": "macos",
          "arch": "aarch64",
          "min_os_version": "13.0",
          "format": "binary",
          "file_name": "demo-stdio-skill",
          "entry": "demo-stdio-skill",
          "url": "https://cdn.example.com/skills/demo/1.2.0/demo-stdio-skill-macos-arm64",
          "size_bytes": 11223344,
          "sha256": "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
          "key_id": "market-2026-01",
          "signature": "base64-ed25519-signature-of-sha256"
        }
      ]
    }
  ]
}
```

---

## 2. 字段约束

### 2.1 顶层

| 字段 | 类型 | 必填 | 约束 |
|---|---|---|---|
| `schema_version` | integer | 是 | 固定 `1`；客户端遇到不支持的主版本直接拒载并提示升级 |
| `updated_at` | string | 否 | ISO 8601 UTC 时间 |
| `key_id` | string | 否 | 顶层签名公钥 ID，用于密钥轮换 |
| `signature` | string | 否 | Ed25519 Base64 签名（对规范化后的 `skills` JSON 字节串） |
| `skills` | array | 是 | 技能条目数组 |

### 2.2 技能条目（`skills[]`）

| 字段 | 类型 | 必填 | 约束 |
|---|---|---|---|
| `id` | string | 是 | 唯一标识，匹配 `^[a-z0-9][a-z0-9_-]{0,63}$` |
| `name` | string | 是 | 展示名称 |
| `description` | string | 是 | 简短功能描述 |
| `category` | string | 否 | 分类标识（用于筛选） |
| `tags` | string[] | 否 | 搜索标签列表 |
| `icon` | string | 否 | 仅允许 `https://`；缺失或加载失败时前端显示默认图标 |
| `author` | string | 否 | 发布方/作者 |
| `homepage` | string | 否 | 主页/文档 URL（仅 `https://`） |
| `license` | string | 否 | 许可证标识（如 `MIT`、`Apache-2.0`） |
| `version` | string | 是 | 严格 SemVer（如 `1.2.0`），用于判断安装/升级状态 |
| `min_app_version` | string | 否 | 严格 SemVer；低于当前 `chat-desktop` 版本时禁止安装 |
| `status` | string | 否 | 枚举：`active`（默认）/ `deprecated` / `revoked` |
| `revoked_versions` | string[] | 否 | 需禁止安装并告警旧用户的已撤回版本列表 |
| `changelog` | string | 否 | 更新说明 |
| `permissions` | string[] | 否 | 能力与风险说明（供安装前向用户展示） |
| `mcp.transport` | string | 是 | 固定 `"stdio"` |
| `mcp.args` | string[] | 否 | 默认启动参数 |
| `mcp.timeout_secs` | integer | 否 | 单次调用超时秒数（缺省 30） |
| `mcp.env[]` | array | 否 | 环境变量声明：`key`、`label`、`description`、`placeholder`、`default`、`required`、`secret`（**禁止包含真实密钥**） |
| `artifacts[]` | array | 是 | 平台构建产物列表 |

### 2.3 平台产物（`artifacts[]`）

| 字段 | 类型 | 必填 | 约束 |
|---|---|---|---|
| `os` | string | 是 | 枚举：`windows` / `macos` / `linux` |
| `arch` | string | 是 | 枚举：`x86_64` / `aarch64` |
| `min_os_version` | string | 否 | 最低系统版本（如 Windows `10.0.19041`、macOS `13.0`） |
| `format` | string | 是 | 枚举：`binary` / `zip` / `tar.gz` |
| `file_name` | string | 是 | 最终落盘文件名，必须通过 `stdio_store.rs` 的 `validate_file_name` |
| `entry` | string | 是 | 入口可执行文件路径（`binary` 时与 `file_name` 相同；压缩包时禁止 `..` 与绝对路径） |
| `url` | string | 是 | 仅允许 `https://`（本地开发调试可显式允许 loopback），并做防 SSRF 校验 |
| `size_bytes` | integer | 是 | 正整数；下载时作为流式读取硬上限 |
| `sha256` | string | 是 | 64 位小写十六进制 SHA-256 摘要，下载后在 Rust 侧强制校验 |
| `key_id` | string | 否 | 产物签名公钥 ID |
| `signature` | string | 否 | Ed25519 Base64 签名（对 `sha256` 原始摘要签名） |

---

## 3. 客户端校验与安装顺序（Rust 侧）

1. **清单层**：校验 `schema_version == 1`；若启用市场签名校验，验证顶层 `key_id + signature`；过滤 `status == "revoked"` 的新安装请求（已安装项标记告警）。
2. **兼容层**：校验当前客户端版本 ≥ `min_app_version`；按当前 `os + arch` 匹配 `artifact`；校验当前系统版本 ≥ `min_os_version`。
3. **版本层**：对比本地已安装记录（`id` / `version` / `sha256` / `file_name`）与远端 `version` / `revoked_versions`，判定 `install` / `upgrade` / `up_to_date` / `revoked_warning`。
4. **完整性与落盘**：
   - 校验 `url` 合法性与出网安全（防 SSRF / 私有网段）；
   - 流式下载到临时文件，超出 `size_bytes` 立即中止并删除；
   - 计算 SHA-256 并严格比对 `artifact.sha256`（启用签名时同步验签 `signature`）；
   - 升级/卸载前先停止正在运行的对应 `stdio` 进程（避免 Windows 文件锁）；
   - 按 `format` 落盘/解包并校验 `file_name`、`entry` 无路径穿越，非 Windows 补充 `chmod +x`；
   - 原子替换至 `app_config_dir()/stdio/` 并注册到本地 MCP 配置。

---

## 4. 客户端市场地址配置约定

- 用户可在 `chat-desktop`「设置 → 技能列表 → 技能市场地址」中维护多个市场 JSON 地址（支持添加、启用/停用、删除、去重）。
- 地址仅接受 `https://`（以及本地调试用 `http://localhost` / `http://127.0.0.1`）。
- 列表持久化在本机偏好设置（`ihub_chat_prefs_v1.skillMarkets`），拉取远端时应做超时控制并保留最近一次成功缓存。
