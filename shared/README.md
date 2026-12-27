# Shared 共享协议

全平台唯一的协议定义来源。各服务引用同一份契约，禁止私自复制改版；`shared/go/` 仅放与业务无关的纯技术工具包（`httpx / configx / eventbus`），严禁放业务 DTO（见根目录 `AGENTS.md`）。

## 组成

```
shared/
├── events/                # 事件总线协议文档
├── desktop-tools-v2.md    # Desktop 动态工具协议与三模式审批矩阵
├── platform-extensions.md # DialogManager 进程内运行时 扩展命名空间约定
├── README.md              # 通用约定、ChatInput 等共享结构、错误码规范
└── go/                    # 纯技术公共包（httpx / configx / eventbus）
```

## 通用约定

### 请求头（东西向强制 `X-Internal-Token`）

| 头 | 说明 |
|---|---|
| `X-Internal-Token` | 全内网 `/internal/*` 服务间零信任加密令牌（`local` 可配免签调试，`dev/test/prod` 强制） |
| `X-Request-Id` | 请求唯一 ID（Gateway 或发起方生成，UUID v7），全链路透传 |
| `X-Session-Id` | 会话 ID（DialogManager 生成/恢复） |
| `X-User-Id` | 用户 ID（Gateway 校验 `Session Token` 或 `API Key` 后注入，用户级唯一归属） |
| `X-User-Roles` | 用户角色列表（逗号分隔，来自 Gateway `authsrv`，供 DM 审批角色代批校验） |
| `X-User-Plan` | 用户套餐等级（来自 Gateway `authsrv`） |
| `X-User-Features` | 用户特性开关列表（逗号分隔，如 `master_agent`、`master_agent.desktop_tools`） |

Gateway 入口无条件清洗客户端伪造的身份头，校验后只注入上述用户级身份头。`/internal/auth/validate` 请求体只收 `api_key` 或 `session_token`，`Identity` 字段为 `user_id / roles / features / plan / auth_type`。

### 统一响应信封

```json
{
  "code": 0,
  "message": "ok",
  "request_id": "019...",
  "data": {}
}
```

- `code = 0` 成功；非 0 见本文「错误码规范」章节
- 所有响应必须带 `request_id`

### 分页

请求参数 `page`（从 1 起）、`page_size`（默认 20，上限 100）；响应 `data` 含 `list` 与 `total`。

---

## 核心数据结构

### 1. 统一会话输入协议 ChatInput（Gateway `/api/v1/chat` → DM `/internal/dialog/messages`）

单一入口接口，通过顶层判别字段 `kind`（缺省 `"message"`）区分自然语言发话与结构化交互动作；外部对话默认固定流式下行（`stream`），不要求前端传 `response_mode`。

```json
{
  "kind": "message | action",
  "session_id": "019...",
  "message": "帮我查本周待办",
  "idempotency_key": "019...",
  "action": {
    "type": "approve | reject | cancel | regenerate | select_option | submit_form | feedback | callback | callback-func | event | compact | client_execute | client_result",
    "target_id": "apr_... | run_... | msg_... | ask_...",
    "event_key": "report.explain_chart",
    "args_hash": "sha256:...",
    "payload": {}
  }
}
```

#### 执行模式（DM 内部）
- **`stream`（对外对话默认）**：DM 预分配 `run_id + message_id`，在返回受理前持久化执行记录（含截止时间）并投递 Redis 延迟队列；DM 内置执行器启动后立即返回 `{session_id, message_id, run_id, status: "streaming"}`。过程包与终包经 `Streamer` 推前端。
- **`sync`（内部上下文压缩）**：DM 调用 `compact_agent` 生成 `compact_summary` 锚点消息时使用同步模式；超时梯度 `Gateway(120s) > DM(100s) > DM 内置执行器(75s) > DialogManager 进程内运行时(60s)`。
- **`background`（内部阻塞事件续跑）**：Desktop 工具等阻塞事件收齐终态回执后，DM 内部使用 `background` 模式拉起续跑子轮次（`parent_run_id`），不锁前台会话，受后台并发上限约束。

#### `kind = "action"` 分流、资源归属与审批权限
- `idempotency_key` 必填（同会话同键幂等重放）。
- DM 对所有会话关联动作强制校验 `user_id == X-User-Id && session_id == sess.ID`，不匹配返 `403`（`11003`）。
- **动作细则**：
  - `approve` / `reject`（目标 `approval_id`）：支持发起人自确认与 `approver_roles` 角色代批，固化 `requested_by / approved_by`；`approve` 必填并强校验 `args_hash`，原子转 `processing`（失败不丢单），生成稳定 `operation_id`，分配新 `run_id` + `parent_run_id` 随 `state_context` 恢复执行。
  - `cancel`（目标 `run_id`）：按 `canceled > timeout > complete` 最高优先级取消，中止本地转发并向上游发 `/internal/platform/cancel`。
  - `regenerate`（目标 `message_id`）：定位原轮次用户输入与历史，固定直达 `master_agent` 重新生成（仅允许覆盖模型与思考参数）。
  - `select_option` / `submit_form`（目标 `ask_id`）：按 `ask_id` 精确定位挂起项，清除挂起后续跑。
  - `callback` / `callback-func`：按助手消息与已登记 `event_id` 校验后固定转发至 `master_agent` 的 `/internal/platform/callback`，其中 `feedback.up` / `feedback.down` 与消息唯一评分联动。
  - `feedback`（目标 `message_id`）：在会话内幂等记录评分并写审计日志。
  - `event`（带 `event_key`）：统一交由 `master_agent` 处理，载荷随输入透传。
  - `compact`：手动触发会话上下文压缩（调用 `compact_agent`）。
  - `client_execute` / `client_result`：前端可交互事件认领与回执，阻塞事件收齐终态后触发一次续跑。

#### 公网 Gateway 暴露路由边界与会话抢占
- 公网仅暴露用户认证（`/api/v1/auth/*`）、会话与历史查询（`GET /api/v1/sessions`、`GET /api/v1/sessions/:id/messages`、`DELETE /api/v1/sessions/:id`）、个人模型/MCP/文件夹接口及对话入口（`POST /api/v1/chat`）。
- 管理接口 `/api/v1/auth/admin/*` 与 `/subapps/auth/` 仅挂 Gateway 内网 listener（`:8112`）。
- **会话前台单轮次原子抢占**：同会话新前台 `kind=message` 自动取消上一条在途前台轮次（`background` 除外），随后立即接管处理新消息。

---

### 2. 无状态执行协议（`State-in, State-out`）

DM 内置执行器（`dialog-manager/internal/platform`）直连 `DialogManager 进程内运行时` 的 `/internal/platform/execute`、`/internal/platform/cancel` 与 `/internal/platform/callback`。

- 请求体携带 `request_id`、`run_id`、`parent_run_id`、`message_id`、`session_id`、`user_id`、`response_mode`、`target`（`master_agent | compact_agent`）、`input`、`context`、`state_context`、`approved`、`approval_context`、`model_config`（自定义模型密文）、`remote_mcp_servers`（用户级远程 MCP 密文）。
- 响应 `ExecuteResult` 状态：`success | streaming | background | needs_approval | needs_clarification | needs_client_execution | failed | canceled | timeout | budget_exceeded`。
- 审批恢复唯一载体为 `state_context`；公开流式包剥离 `state_context`、`tool_history`、`context_history` 等内部字段。

### 前端可交互事件（Q31）

- 最终结果的 `interactive_events[]` 携带稳定 `event_id`、展示信息与 `blocking` 标记。DM 将事件与消息一并落库并发出 `persisted` 确认后才开放点击。
- 独立事件只更新状态；阻塞事件返回 `needs_client_execution`，全部阻塞事件收齐终态后只恢复一次（新 `run_id` + `parent_run_id`）。
- Desktop 本地工具遵循 [desktop-tools-v2.md](desktop-tools-v2.md)：统一使用 `extensions.desktop` 动态清单与顶层 `desktop_device`，按三模式审批矩阵执行。

---

## 事件与流式下行协议（Redis 事件总线 + Streamer）

事件总线基于 Redis（Upstash，`shared/go/eventbus`，go-redis v9）：

| Redis 键 / 通道 | 发布者 | 订阅者 | 语义 |
|---|---|---|---|
| `{env}:bus:s:{session_id}`（Pub/Sub） | DialogManager（内置执行器 & 事务确认） | Streamer（`PSUBSCRIBE {env}:bus:s:*`） | 过程包（`phase=delta`）、终包（`phase=final`）与 `persisted` 确认 |
| `{env}:bus:u:{user_id}`（Pub/Sub） | DialogManager | Streamer（`PSUBSCRIBE {env}:bus:u:*`） | `background_notify` 与用户维度确认 |
| `{env}:bus:events:run_finished`（Stream） | DialogManager（内置执行器） | DialogManager（消费组 `dialog-manager-run.finished`） | 仅投递最终包，at-least-once，`XACK` / `XAUTOCLAIM` 崩溃回收 |

事件总线前缀 `{env}:bus:*` 与 Streamer 缓冲前缀 `{env}:stream:*` 严格隔离。

### 两级流式包信封

生成端按 `(run_id, seq = 1, 2, ...)` 严格单调递增打号，`Streamer` 原样透传并按 `(run_id, seq)` 幂等缓冲，支持无损断线逐包补发（Q23）：

```json
{
  "event_id": "019...",
  "request_id": "019...",
  "run_id": "run_019...",
  "parent_run_id": "",
  "message_id": "msg_019...",
  "session_id": "019...",
  "user_id": "u_01",
  "phase": "delta | final",
  "type": "step_started | step_completed | token | progress | approval | persisted | done | error | background_notify",
  "seq": 1,
  "payload": {},
  "ts": 1765987200000
}
```

---

## 配置加载约定

各服务配置仅来自本地 YAML 两层深合并（`config.yaml < config.{env}.yaml`）与环境变量，由 `shared/go/configx` 在启动时一次性加载，变更需重启服务。

---

## 错误码规范

| 区间 | 类别 | 典型错误码 |
|---|---|---|
| 0 | 成功 | `0 ok` |
| 10000–10999 | 通用（参数错误、未找到、超时） | `10001 invalid_request`、`10002 not_found`、`10003 upstream_unavailable` |
| 11000–11999 | 鉴权与权限 | `11001 unauthorized`、`11003 forbidden_resource_owner` |
| 12000–12999 | 限流与预算护栏 | `12001 rate_limited`、`12003 budget_exceeded`、`12004 background_concurrency_exceeded` |
| 13000–13999 | 会话轮次与挂起 | `13001 input_required`、`13004 compact_failed`、`13005 stale_ask_or_turn_superseded` |
| 14000–14999 | 执行 | `14002 platform_unavailable` |
| 15000–15999 | 审批 | `15001 approval_not_found_or_expired`、`15002 approval_args_hash_mismatch` |
| 50000+ | 服务内部错误 | `50000 internal_error` |
