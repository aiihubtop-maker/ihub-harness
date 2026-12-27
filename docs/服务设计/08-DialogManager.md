# DialogManager 设计

[服务设计索引](README.md) · Go + Gin · 默认端口 `8103`

DialogManager 是会话、执行轮次、所有待用户处理操作（审批、追问、前端交互事件）的**唯一状态源**，并在进程内直接运行无状态 `internal/agent` 运行时（`master_agent` 与 `compact_agent`）。

## 职责与状态归属

- `ihub_dialog` 保存会话、消息、审批单、执行记录、交互事件与个人资源（自定义模型、远程 HTTP MCP）。
- Redis 承载在途执行超时延迟队列（`{env}:dialog:deadlines`）与事件总线（`{env}:bus:*`）。
- PostgreSQL 遵循 Neon 空载零 SQL 唤醒纪律（`MinConns = 0`、`/healthz` 不查库）。
- **状态归属边界**：
  - 挂起上下文（`State-in, State-out`）唯一归 DM 托管，`internal/agent` 不保存本地 `checkpoints`。
  - DM 不直连 `Streamer`，进程内编排器（`internal/platform/runner.go`）将公开流发往 Redis Pub/Sub（`{env}:bus:s:*` / `{env}:bus:u:*`），并将终态 `run.finished` 发往 Redis Streams（`{env}:bus:events:run_finished`），由 DM 消费组 `dialog-manager-run.finished` 落库并在可操作结果提交后发布 `persisted` 确认。

## 核心机制

### 1. 主消息、路由与用户级模型
- 所有新消息（`kind=message`）默认固定直达 `master_agent`；`regenerate` 与 `callback` 同样固定为 `master_agent`。
- **不配置默认模型**：所有对话与压缩调用均须由用户端上报 `model_id`，经 `user_custom_models` 解析出密文 `api_key_enc` 并在调用前解密；缺失或未找到时直接返回明确错误。
- 仅在确定启动新前台轮次前执行前台单轮次原子抢占（`preemptForeground`）。

### 2. 三态执行与终态裁决
- 对外对话默认 `stream`；内部上下文压缩使用 `sync`；阻塞事件续跑使用 `background`（受后台并发上限约束，`ReleaseBackgroundOnce` 幂等释放）。
- 终态优先级唯一：`canceled > timeout > complete`。
- 可操作结果（审批、追问、交互事件）须等 DM 落库并发出 `persisted` 确认后才由 `Streamer` 开放点击。

### 3. 进程内运行时（`internal/agent`）
- `model.go`：OpenAI 兼容 Chat Completions（SSE 流式 + 非流式）与 Anthropic Messages API 客户端。
- `tools.go`：内置 `web_search`（秘塔搜索）与请求级远程 HTTP MCP（均经 `httpx.OutboundPolicy` 防 SSRF）。
- `desktop.go`：动态工具定义、`auto_review` 审批自述剥离与 `args_hash` 计算。
- `runtime.go`：无状态 ReAct 循环，支持步数/Token/时长护栏与 `state_context` 挂起恢复。

### 4. 审批、追问与交互事件（`kind=action`）
- 强制校验 `user_id == X-User-Id && session_id == sess.ID`（不符返 `403 / 11003`）与 `idempotency_key`。
- `approve / reject`：支持本人自确认与 `approver_roles` 角色代批；`approve` 强校验 `args_hash`，原子转 `processing`（失败释放回 `pending`），生成稳定 `operation_id` 与新 `run_id + parent_run_id` 无状态续跑。
- `select_option / submit_form`：按 `ask_id` 精确定位挂起项续跑。
- `client_execute / client_result`：原子认领与幂等回执；阻塞事件收齐终态后触发一次 `background` 续跑。
- `cancel`：最高优先级标记 `canceled`，并直接中止本进程内对应 goroutine 的 `context`。

### 5. 上下文压缩
- 手动 `action.type=compact`（`keepTail=0`）或自动（估算 Token 达模型 `max_input_tokens` 90% 阈值，`keepTail=2`）同步执行 `compact_agent`。
- 摘要作为 `role=system, kind=compact_summary` 锚点消息落库，**不删除历史原文**。

### 6. 接口与配置
- 主要接口（`/internal/*` 统一校验 `X-Internal-Token`）：`GET /healthz`、`POST /internal/dialog/messages`、`GET/DELETE /internal/dialog/sessions*`、`GET/POST/PUT/DELETE /internal/dialog/models*`、`GET/POST/PUT/DELETE/refresh /internal/dialog/mcp-servers*`。
- 关键配置：`APP_ENV`、`INTERNAL_TOKEN_SECRET`、`server.addr`（`:8103`）、`dialog.*`、`platform.default_timeout_ms`（`75000`）、`platform.background_timeout_ms`（`600000`）、`search.metaso_url/metaso_api_key`、`guardrails.*`。

[共用约定](README.md#common) · 下一份 [Streamer](09-Streamer.md)
