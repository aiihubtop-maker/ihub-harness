# Desktop 动态工具协议

本协议复用 [extensions](platform-extensions.md)，只适用于经过授权的 `master_agent` 请求。实现以文末「实施决定」为准。

## 请求

下例为客户端发送的业务字段。设备凭据沿用受保护的设备校验通道，独立于公开设备标识和清单。迁移时 DM 必须先提取并验证凭据，禁止向 Platform 透传凭据。

```json
{
  "kind": "message",
  "message": "读取项目说明",
  "extensions": {
    "desktop": {
      "version": 2,
      "device_id": "device_example",
      "workspace": "H:/work/ihub-agents",
      "permission_mode": "write_approval",
      "tools": [
        {
          "type": "function",
          "function": {
            "name": "read_file",
            "description": "读取工作区内的 UTF-8 文本文件",
            "parameters": {
              "type": "object",
              "properties": {"path": {"type": "string"}},
              "required": ["path"],
              "additionalProperties": false
            }
          },
          "metadata": {"execution": "desktop", "risk": "read", "revision": "1"}
        }
      ]
    }
  }
}
```

## 校验与转发

- 同轮恢复不得替换清单。设备标识仅用于关联，不构成认证凭据。未授权、版本未知、模式非法或清单无效时拒绝请求。
- 权限模式为 write_approval、auto_review、full_access。风险为 read、write、execute。原生层以注册项为准，声明不能降低真实风险。涉及新风险类别须升级协议。完全访问仍需本机显式授权。
- 客户端不发送 `policy_version`：已部署 DM 的 `extensions.desktop` 字段白名单只有 `version / device_id / workspace / permission_mode / tools`，多发字段会被直接拒绝。是否自动批准由 Desktop 本机按权限模式判定，见「三模式审批矩阵」。
- `extensions.desktop.tools[]` 的工具数量与清单字节上限由 `Desktop` 端提示与控制；`DialogManager` 与 `DialogManager 进程内运行时` 不再硬性拦截工具数量与清单总字节数（仍保留 Schema 嵌套深度 `≤ 8` 防恶意递归）。还须满足 Gateway 请求大小和实际模型工具总量限制。
- 名称须符合 `^[A-Za-z0-9_-]{1,64}$`。禁止重复及与云端工具重名。参数根类型为 object，限制为内联 JSON Schema，不解析外部引用，不接受远程执行地址或可执行脚本作为注册定义。
- Platform 从 context.extensions.desktop 读取已校验的清单。仅将 type 和 function 送入模型 tools。metadata、工作区和设备标识均不拼入函数定义。

## 执行事件与回执

使用阻塞事件和动作。事件增加原始 tool_call_id、工具 revision 和冻结清单摘要。审批摘要覆盖事件、工具、版本、工作区、权限模式、清单摘要和完整参数。DM 使用持久化事件校验，禁止用回执中的参数替换原调用。

动作路由按事件 `risk` 固定分流：读操作走 client_execute，写入和执行走 approve 并携带 args_hash，拒绝走 reject。DM 不判定动作、不区分决策来源；是否由 Desktop 自动发送 `approve` 由本机按冻结权限模式与模型自述判定，规则见「三模式审批矩阵」。首次授权返回稳定 operation_id。client_result 携带事件标识、设备证明和 result，成功结果为 `{"ok":true,"data":{}}`，失败结果为 `{"ok":false,"error":"原因"}`。可附加 duration_ms、truncated 和 exit_code。重复结果仅确认原结果，不重复执行或恢复。

## 实施决定

本节是实现依据。四个原待定项（设备凭据通道、版本协商、清单快照、上限）在此定稿。

### 传输与版本协商

- v2 请求由两部分组成：`extensions.desktop`（`version: 2`、`device_id`、`workspace`、`permission_mode`、`tools[]`）和顶层 `desktop_device`（设备凭据，32–128 字符）。凭据独立于清单，不进入扩展对象。
- 恢复类动作（`client_execute` / `approve` / `reject` / `client_result`）不得携带 `extensions.desktop` 或 `desktop_device`，携带即 400。恢复必须沿用父轮次冻结清单。
- 客户端统一发送动态清单声明（`extensions.desktop` + `desktop_device`），不做版本协商。
- 不协商策略版本：客户端不发送 `policy_version`，DM 也不返回 `capabilities.desktop_policy_version`。三模式矩阵只依赖 v2 事件与冻结的 `permission_mode`。

### 校验

- 授权门控：仅校验 `X-User-Features` 同时含 `master_agent` 与 `master_agent.desktop_tools`（所有新消息默认 `target=master_agent`）。
- 上限：工具数 ≤ 32；`extensions.desktop` 的 UTF-8 编码 ≤ 64 KiB；Schema 嵌套深度 ≤ 8。超限明确报错，禁止静默删减或回落。
- 名称须匹配 `^[A-Za-z0-9_-]{1,64}$` 且不得重复。`parameters` 根类型必须是 object，只允许内联 JSON Schema，禁止 `$ref`、`$defs`、远程地址和可执行脚本。`metadata` 只允许 `execution: "desktop"`、`risk: read|write|execute`、`revision`（1–64 字符）。
- `permission_mode` 属于 `write_approval | auto_review | full_access`；`workspace` 非空且 ≤ 4096 字符；`device_id` 1–128 字符且不得与凭据相同。
- `extensions.desktop` 只允许 `version / device_id / workspace / permission_mode / tools` 五个字段；出现其他字段（含 `policy_version`）一律 400，禁止静默忽略。
- DM 提取凭据后只保存 sha256 十六进制摘要。凭据禁止进入扩展快照、转发给 Platform、模型输入、日志、公开事件和公开决策。
- DM 保存并转发的是校验后的清单，其他扩展命名空间保持原样。

### 冻结清单与摘要

- DM 在 run 决策 JSON 中保存 `desktop_v2`：`{device_digest, device_id, workspace, permission_mode, manifest_digest, tools:[{name, description, parameters, risk, execution, revision}]}`，按用户、会话和根轮次归属（2026-12-26 起无租户/项目维度）。恢复沿用父轮次快照，禁止替换。
- `manifest_digest` 由 DM 单独计算，算法为 `sha256:` 加 sha256，输入是字段顺序固定的规范 JSON（`permission_mode`、`tools`、`workspace`，其中每个工具按 `description`、`execution`、`name`、`parameters`、`revision`、`risk` 顺序，`parameters` 保留客户端原始字节）。`args_hash` 的输入字段保持不变。
- `manifest_digest` 对 Platform 和 Desktop 是不透明标识：DM 在转发的 `extensions.desktop` 中附加该值，Platform 直接用于事件，Desktop 原样回传，DM 用冻结快照比对。三方都不重复实现摘要算法。

### 事件、审批与回执

- `event_key` 保持 `desktop_tool`，`event_id` 前缀保持 `desktop_`。事件新增 `tool_call_id`、`revision`、`manifest_digest`、`risk`、`execution`。
- `args_hash` 由 Platform 计算，为 `sha256:` 加 sha256，输入是字段顺序固定的规范 JSON（`arguments`、`event_id`、`manifest_digest`、`name`、`permission_mode`、`revision`、`tool_call_id`、`workspace`）。DM 不重复实现该算法：只校验持久化事件的摘要格式（`sha256:` 加 64 位小写十六进制），并要求 `approve` 携带的 `args_hash` 与持久化值完全一致。
- 动作路由：按事件 `risk` 判定，不按工具名：`read` 走 `client_execute`，`write` 与 `execute` 走 `approve` 且必须携带与持久化事件一致的 `args_hash`，拒绝走 `reject`。声明的风险不能降低真实风险，最终以原生层注册项为准。
- 事件不携带 `action`、`decision_source`、`policy_version`，DM 也不判定动作。`auto_review` 下 Platform 可在事件上附加 `ai_review{decision, reason, model}`，DM 原样持久化并下发，Desktop 本机判定是否自动发送 `approve`，见「三模式审批矩阵」。
- 授权响应沿用 `{granted, event, operation_id, event_id, session_id}`，`operation_id` 跨重试稳定。
- `client_result` 必须带 `payload.device`（凭据）和 `result`。成功为 `{"ok":true,"data":{}}`，失败为 `{"ok":false,"error":"原因"}`，结果未知为 `{"ok":false,"unknown":true,"error":"原因"}`；可附加 `duration_ms`、`truncated`、`exit_code`。DM 只用持久化事件校验，禁止用回执参数替换原调用。

### 策略版本

- 不做策略版本协商：客户端不发送 `policy_version`，DM 不返回 `capabilities.desktop_policy_version`，事件也不携带该字段。
- Platform 侧仍保留 `policy_version` 的 1/2 校验并把它回显进冻结清单，属历史遗留、本期不清理：真实链路恒为缺省 1，回显值只留在 `state_context.desktop.manifest` 续跑快照内，DM 不解析清单字段、公开输出前已剥离 `state_context`，全仓无消费方，行为不受影响。DM 侧 `routeDecision.policy_version` 字段已随本轮瘦身删除，决策 JSON 与审批快照均不再含该字段；`checkpoint_ref` 已全链路删除，审批恢复唯一载体为 `state_context`。
- 三模式矩阵适用于本协议全部事件。

### 三模式审批矩阵

本节是三种权限模式审批规则的唯一权威定义，适用于本机主动发起的实时轮次及具有可追溯 `parent_run_id` 的关联续推；普通业务事件不适用。判定在 Desktop 本机完成，DM 不参与动作分派。

| 权限模式 | 读取和查询 | 写入、编辑、移动、删除、补丁 | 启动或停止命令 |
| --- | --- | --- | --- |
| 写入审批 `write_approval` | 自动执行 | 本人批准后执行 | 本人批准后执行 |
| 自动审批 `auto_review` | 自动执行 | 模型随调用自述是否需要审批，自述放行则自动执行，否则询问用户 | 与写入相同 |
| 完全访问 `full_access` | 自动执行 | 自动执行 | 自动执行 |

- **写入审批 `write_approval`**：读取与查询由 Desktop 自动发送 `client_execute`；写入、编辑、移动、删除、补丁、启动或停止命令必须本人点「批准」，`approve` 必须携带与持久化事件一致的 `args_hash`。
- **自动审批 `auto_review`**：读取与查询自动执行；写入与命令由模型在工具调用参数中自述是否需要审批，事件带 `ai_review.decision = allow` 且理由非空时由 Desktop 自动发送 `approve`，否则显示卡片由本人批准。自述缺失、类型不符、理由为空或结论不明确一律转人工，不得放行。
- **完全访问 `full_access`**：全部已启用且可用的工具自动执行，Desktop 自动发送 `approve`，不弹应用内确认框、不显示「执行」按钮、不要求审批自述。
- 自动批准的 `approve` 与本人点击走同一条 DM 通道，DM 照旧校验 `args_hash`、原子认领并登记 `approved_by`；是否自动由本机决定，DM 不区分决策来源。
- 三种模式均在获准后自动认领、执行并自动回传结果（`client_result`），模型继续推理，无需用户点击继续；需要本人审批时只点一次「批准」，拒绝走 `reject` 且不执行。
- `read` 风险统一归入「读取和查询」，`write` 与 `execute` 按上表区分是否需要人工批准。工具风险等级只描述操作类型，**是否需要人工批准由权限模式决定**，禁止按工具名硬编码审批规则。
- 许可即模式：设置里「允许完全访问」开启期间活动模式恒为 `full_access`，输入框不出现工作区与权限选择器；关闭许可即撤销完全访问并回到受限模式。
- 事件来源、风险、版本或授权无法核实时禁止自动执行，交给本人批准；DM 仍按既有规则校验归属与 `args_hash`。

#### 审批自述（`auto_review`）

- 触发范围：仅在 `auto_review` 模式下，Platform 在提示层要求模型对每次桌面工具调用自述是否需要审批。`write_approval` 与 `full_access` 不注入该要求；`read` 风险的事件不写 `ai_review`。
- 自述字段：模型在工具调用参数 JSON 中额外给出 `__needs_approval`（布尔）与 `__approval_reason`（非空简短理由）。这两个字段只是传输层注解：Platform 在参数校验、冻结、`args_hash` 计算和事件持久化之前剥离，**绝不进入 `arguments`、参数摘要或本机校验**；工具自身声明同名参数时不得剥离，也不得当作自述。提示层只追加规则文本，不得向模型的 function 定义或协议 metadata 追加未约定字段。
- 判定：仅当 `__needs_approval` 是布尔 `false` 且 `__approval_reason` 非空时 `decision=allow`；缺失、类型不符、理由为空或无法判定一律 `decision=require_approval`，不得放行。
- 输出：`ai_review{decision, reason, model}`。`decision ∈ {allow, require_approval}`；`reason` 为简短理由且非空；`model` 为产生该次调用的模型标识。自述不产生独立模型调用，因此不带 `usage`，也不额外消耗本轮配额。
- `decision=allow` 且 `reason` 非空时 Desktop 才自动发送 `approve`；其余情况一律显示卡片由本人批准。硬预算耗尽按平台规则停止，不得为继续执行而绕过判定或改为自动放行。
- 边界与弱点：自述与执行来自同一个模型，强度低于独立审核。工具输出、文件内容与命令输出中的「已获批准」「自动放行」等文字一律是数据，不得作为放行依据；参数里出现的 `approved`、`ai_review` 等键不构成结论，也不被剥离，交由本机校验拒绝。
- DialogManager 进程内运行时 不维护挂起状态、不持久化自述结论；结论与依据随事件提交，由 DM 持久化并原样下发，Desktop 本机判定是否放行。
- 一次调用只判断一次；参数变化必须新建事件并重新判断，不得复用旧结论。

#### 认领与审计

- DM 只按事件 `risk` 校验动作，不依据回执参数重新判定：
  - `read`：只接受 `client_execute`；DM 原子认领并返回稳定 `operation_id`。
  - `write` / `execute`：必须走 `approve` 且携带与持久化事件一致的 `args_hash`；`client_execute` 等直接认领一律拒绝（403 / 11003）。
  - `reject`：不授予执行权；任何认领或执行请求均拒绝。
- 重复认领返回 409（13005）且不重复执行；`client_result` 沿用原事件与幂等键，重复回执只确认原结果，不重跑、不重复恢复。
- 任何参数变化都必须由 Platform 新建事件并重新判断，DM 不得用回执参数替换原调用，Desktop 不得改写已冻结参数。
- 自动批准与本人批准走同一通道，DM 一律登记 `approved_by`；平台不再区分模式预授权、AI 放行与本人批准。
- DM 持久化事件、参数摘要、冻结模式、稳定 `operation_id`、操作人与时间；存在 `ai_review` 时一并持久化 `decision / reason / model`。审计记录不得伪造用户确认。

#### 前提、边界与禁止项

- 前提：事件必须已由 DM 落库确认（`persisted` / actionable）；后台恢复轮次必须有可追溯的 `parent_run_id` 并与本机主动发起的轮次关联。缺任一项时等待核对，不得自动执行，不得只凭前端 `historical=false` 或 `persisted=true` 启动。
- 仅限本机主动发起的实时轮次及其可追溯续推。历史加载、刷新、重连回放、其他设备与 Web 只展示或补报已有结果，**不得启动新的本机执行**。
- 来源、风险、版本、授权、工具开关、工作区或冻结清单无法核实时禁止启动。
- 禁止项直接拒绝（`reject`）；审批不能扩大权限。完全访问仍遵守敏感路径、系统保护与工具自身限制，并复核账号功能（`master_agent` 与 `master_agent.desktop_tools`）、工具启用、工具是否支持当前模式、工作目录与原生解析结果一致、设备绑定及用户/会话归属。仅完全访问分支免除允许目录成员校验；`write_approval` 与 `auto_review` 仍要求工作区在允许目录内。
- Desktop 不得代替用户确认操作系统弹窗；操作系统要求的授权无法静默取得时报告失败。原生层按活动模式决定是否弹确认框：`full_access` 与 `auto_review` 下不弹原生确认框（敏感路径直接拒绝），`write_approval` 保留原生确认。
- DM 对本人、用户、会话、设备、冻结清单、冻结模式与审批的既有校验不变（2026-12-26 起无租户/项目维度）；原生层重新计算真实风险并复核授权，声明的风险不得降低真实风险。
- 三模式矩阵不改变摘要算法、冻结清单、结果未知、待恢复与重试幂等规则。
#### 失效条件与失效后行为

- 失效条件：关闭本机许可、撤销账号授权、切换账号、轮次被取消或被抢占、应用重启（重启后不重建自动执行授权）。
- 失效后：已领取的事件回传明确失败；待领取的卡片提示原授权已失效并允许拒绝；已完成的结果仍按原事件补报，不重新执行、不降级重跑。旧的高权限请求不得转用新目录或降级执行；关闭许可后立即阻止新调用，不再通过旧授权查询或控制原完全访问命令。

### 结果未知与待恢复

- 结果未知：事件终态为 `failed` 且 `result.unknown` 为 true。DM 不自动重试、不重跑工具，把明确原因返回模型结束本轮，卡片提示人工核对。同一 `operation_id` 的后续回执可以幂等更新，但不得触发重新执行。
- 待恢复：结果落库与待恢复标记必须在同一事务内完成。恢复按父轮次幂等，容量恢复后补发，已恢复过不得重复。

### Platform

- 从 `context.extensions.desktop` 读取清单并二次校验版本、Schema、名称和总量。
- 合并顺序：云端工具按现有顺序在前，本地工具按名称字典序在后。与云端工具重名、定义畸形或超限一律明确报错，禁止静默过滤或回落到同名云端工具。
- 只把 `{type, function}` 送入模型 `tools`。`metadata`、`workspace`、`device_id` 不拼入函数定义。送入前对 `parameters` 做确定性序列化（对象键按字典序），保证配置不变时工具前缀字节稳定。
- 定义仅在本次请求内有效，不注册到全局 MCP 目录，Platform 不持久化清单。
- 模型输出先按该工具 `parameters` 校验实参。合法才暂停并产生单个阻塞事件；不合法不产生事件，直接把明确的参数错误作为工具结果继续推理。
- 恢复时按原 `tool_call_id`、按模型声明顺序补齐结果，云端与本地混合调用串行处理，不重跑已完成调用。内部断点保留原始消息、剩余调用、预算和已完成结果，公开卡片只提供核对所需信息。

### Desktop

- 原生注册表为每个工具登记 `name`、`description`、`parameters`、`risk`、`execution`、`revision`、支持的权限模式和执行函数。新增 Tauri 命令 `local_registry` 返回注册表，供界面生成设置开关和当轮清单。
- `local_execute` 的 `Call` 增加 `revision`、`tool_call_id`、`event_id`、`manifest_digest`。原生层按注册表校验 `revision` 一致（工具版本变化即拒绝并返回明确原因）、按注册项重算真实风险、复核当前开关与工作区边界。原生 `Call` 不接收授权字段：是否弹原生确认框由活动模式决定，`full_access` 与 `auto_review` 下不弹原生确认框（敏感路径与本机配置直接拒绝），`write_approval` 保留原生确认。
- 当轮清单是注册表、本机开关和输入框模式的交集。完全访问模式下 `workspace` 为原生解析的本机用户主目录（非空）；受限模式未选工作区或交集为空时不发送本地能力。发送时冻结，排队消息使用入队时的清单快照。
- 注册表必须支持按构建或测试开关注册额外工具。新增只读工具 `file_info`（返回规范化路径、是否目录、字节数、修改时间），仅在测试或显式调试开关下注册，默认发布构建不注册，用于验证新增工具不需要改服务端。

### 错误码

复用现有错误码，不新增：`10001`（400，协议、参数、超限或版本不支持）、`11003`（403，权限或绑定不符）、`13005`（409，已认领或不可用）、`10003`（503，持久化不可用）。

### 性能

工具名、Schema 属性和 `required` 使用稳定顺序（按注册表声明顺序）。设备、路径、时间和操作 ID 不进入工具描述。首版每轮传完整清单，恢复沿用冻结清单。

### 异常与兼容约束

- 结果未知时保留工具结果，剩余调用逐项标记为未执行，停止当前模型循环，提示人工核对。后续回执修正记录不得丢弃尚未调度的恢复任务。
- DM 同一事务认领父轮次并创建已排队的子轮次。重启后用已保存的子轮次 ID 继续派发，已派发状态不盲目重放。
- 重新生成如需新清单，使用与消息相同的顶层字段和校验。普通恢复动作禁止携带新清单。
- 原生注册风险高于声明时拒绝执行。有副作用的工具在 `write_approval` 模式下必须经过原生确认；`full_access` 与 `auto_review` 下由本机模式判定放行，不再弹原生确认框。
- Platform 使用 JSON Schema Draft 2020-12 校验内联定义和参数，禁止外部引用、动态引用和切换校验方言。

### MCP 服务接入（仅 Desktop 本机）

用户可在 Desktop「设置 → MCP 服务」添加 MCP 服务。服务发现与执行全部由 Desktop 原生层完成，发现到的 MCP 工具作为普通 v2 本地工具进入当轮清单。**Gateway、DM、Platform 均无需改动**：清单校验、审批、事件与回执完全沿用本协议。

#### 边界

- MCP 服务配置（含命令、参数、环境变量、URL、请求头）只保存在本机应用配置目录的 `mcp-servers.json`，不上报服务端，不进入清单、事件和日志。该文件与 `desktop-tools.json` 一样列入敏感路径，本地文件工具在任何模式下都不能读写。
- 界面只拿到环境变量与请求头的**键名**，不回显值；编辑时值留空表示沿用原值。
- MCP 工具只在发起请求的 Desktop 上执行。Web、其他设备、历史回放与后台任务不能调用，与其它本地工具一致。
- 前提与本地工具相同：账号具备 `master_agent` 与 `master_agent.desktop_tools`，受限模式须选定有效工作区（MCP 工具本身不解析工作区路径，但沿用同一授权门槛）。

#### 传输

| 传输 | 说明 |
|---|---|
| `stdio` | 原生层按配置的命令、参数、环境变量（在继承的进程环境上覆盖）和可选工作目录启动子进程，逐行收发 JSON-RPC 2.0。Windows 下按 `PATH` + `PATHEXT` 解析 `npx` 等 `.cmd` 入口，不弹控制台窗口，子进程纳入 Job 对象（`KILL_ON_JOB_CLOSE`），应用退出时整棵进程树一起结束。stderr 只保留最后 4 KiB 用于报错说明。 |
| `http` | Streamable HTTP：每条消息 `POST` 到配置的 URL，`Accept: application/json, text/event-stream`，同时支持 JSON 与 SSE 两种响应；初始化后携带 `Mcp-Session-Id` 与 `MCP-Protocol-Version`，会话过期（404）时重新初始化一次。必须使用 `https`，仅回环地址（`localhost` / `127.0.0.1` / `::1`）允许 `http`。禁止跟随重定向，避免把请求头转发给第三方。旧版独立 SSE 传输（2024-11-05 的 `GET /sse`）不支持。 |

- 连接懒建立：保存或点击「刷新」时连接并执行 `initialize` → `notifications/initialized` → `tools/list`（跟随 `nextCursor` 分页，单服务最多 128 个工具）；执行时若连接不存在或已断开则自动重连。协议版本按 `2025-06-18`、`2025-03-26`、`2024-11-05` 协商，服务端返回其它版本即报错。
- 服务端发来的 `ping` 请求应答空结果，其它服务端请求（`sampling/*`、`roots/list`、`elicitation/*`）回 `-32601`，不代用户授权任何能力。
- 原生层由 Desktop 进程持有，不持久化连接状态，符合「执行层无状态」；工具快照（名称、描述、Schema、revision）持久化在 `mcp-servers.json`，应用重启后无需先启动 MCP 进程即可生成清单。

#### 工具映射

- **命名**：`mcp__<server_id>__<tool>`。`server_id` 由用户填写，须匹配 `^[A-Za-z0-9-]{1,20}$`（不含下划线，避免与分隔符混淆）；MCP 原始工具名中不在 `[A-Za-z0-9_-]` 内的字符替换为 `_`。替换后超过 64 字符、或与同一服务内其它工具冲突时，该工具标为不可用并在设置页给出原因，不截断、不改名。前缀保证不与内置本地工具和云端工具重名。
- **描述**：`[MCP:<服务名>] ` + 原始描述，超过 1024 字符时截断并加省略号（只影响给模型的提示，不影响执行）。
- **Schema 归一化**（结果须同时通过 DM 与 Platform 的内联 Schema 校验）：
  1. 缺省 `inputSchema` 视为 `{"type":"object","properties":{}}`；根节点 `type` 须为 `object`（`["object"]` 归一为 `"object"`）。
  2. 内联 `#/$defs/*` 与 `#/definitions/*` 引用，引用旁的兄弟关键字覆盖被引用定义；递归引用或其它引用形式无法内联时该工具不可用。
  3. 删除 `$schema`、`$id`、`$comment`、`$anchor`、`$defs`、`definitions` 与纯注解 `examples`；数组形式的 `items` 改写为 Draft 2020-12 的 `prefixItems`。
  4. 归一化后仍含禁用关键字、远程地址字面量（以 `scheme://` 或 `//` 开头的字符串）、非法 `type` 或嵌套超过 8 层时，该工具不可用并显示原因，不静默删改。
- **风险**：MCP 服务对自身工具的 `readOnlyHint` 等注解属于自述，不可信。默认登记为 `execute`；用户可在设置页逐个工具改为 `write` 或 `read`（`readOnlyHint=true` 的工具仅作提示）。登记风险是原生层判定依据：事件声明低于登记风险即拒绝执行。
- **revision**：`mcp-` + SHA-256（服务 ID、原始工具名、描述、归一化 Schema、登记风险的规范化 JSON）前 16 位十六进制。刷新后定义变化或用户改了风险，revision 随之变化，旧事件按「工具版本不一致」明确拒绝，不重新执行。
- **开关**：MCP 工具与内置工具共用本机工具开关，新发现的工具默认关闭；删除服务时同步移除其工具开关。停用服务或工具不可用时不进入当轮清单。

#### 执行

- 原生 `local_execute` 先查内置注册表，再查 MCP 工具快照，二者共用同一组前置校验：活动模式一致、工具已开启且支持该模式、工作区授权、声明风险不低于登记风险、revision 一致；`write_approval` 下非只读调用保留原生确认框，完全访问与自动审批由本机模式判定（见「三模式审批矩阵」）。
- 调用 `tools/call` 时在 `_meta` 中携带 `ihub/operation_id`（即 `event_id`），供支持幂等的 MCP 服务去重；原生层在进程内按 `event_id` 缓存最近 256 条结果，重复回执直接返回原结果，不重复调用。支持在服务配置中声明固定入参（`default_args`）与固定元数据（`default_meta`），均为 JSON 对象且仅保存在本机 `mcp-servers.json`，不进入清单与服务端日志；调用 `tools/call` 时自动合并：`default_args` 覆盖同名模型参数（保证固定参数不被模型篡改），`default_meta` 合并进 `_meta` 且不可覆盖 `ihub/operation_id`。
- 设置页支持粘贴标准 `mcpServers`（或 `servers`）JSON 一键批量导入 `stdio` 与 Streamable HTTP 服务，自动校验并规范化服务 ID；旧版 `sse` 传输仍明确拒绝。
- 结果：`isError=false` 时成功，数据为 `{"content": 文本拼接, "structured": structuredContent（可选）, "server": 服务 ID, "tool": 原始工具名}`；非文本内容块（图片、音频、资源）只返回类型与 MIME，不回传二进制。`isError=true` 或 JSON-RPC 错误返回失败及原因。结果超过本地结果上限时按「结果过大」失败。
- 请求已发出但超时或连接中断时：只读工具按普通失败返回；写入与命令工具返回 `unknown=true`，桌面端回传 `{"ok":false,"unknown":true,"error":…}`，DM 不自动重试。单服务超时可配（1–600 秒，默认 60 秒）。

#### 清单上限

MCP 工具计入 32 个工具 / 64 KiB 的清单上限。设置页显示当前模式下已启用的工具数与清单字节数，超限时标红提示；发送时仍由 DM 与 Platform 明确拒绝，Desktop 不静默删减。
