# DialogManager

会话、运行态与进程内智能体运行时层：唯一托管多轮对话状态、审批/追问挂起、交互事件与 Desktop 动态工具绑定校验，并在本进程内直接执行 `master_agent` 与 `compact_agent`。

## 职责

- **会话管理**：session 创建/查询/删除、消息分页、滑动历史窗口、幂等防重放
- **进程内智能体运行时（`internal/agent`）**：无状态（`State-in, State-out`）原生 Go ReAct 循环；支持用户端上报的 `model_id`（解析 `user_custom_models` 密文配置调用 OpenAI 兼容或 Anthropic 端点，**不配置默认模型**）、内置 `web_search`（秘塔搜索）与请求级远程 HTTP MCP（防 SSRF）
- **上下文压缩**：手动 `/compact` 或估算 Token 达到当前模型 `max_input_tokens` 90% 阈值时，同步执行 `compact_agent` 生成 `compact_summary` 锚点消息（历史原文保留）
- **主助手路由**：所有新消息默认固定直达 `master_agent`（`regenerate` 与 `callback` 同样固定为 `master_agent`）；模型与思考参数支持按请求覆盖
- **三态运行与超时收尾**：前台对话默认 `stream`（内部压缩用 `sync`，阻塞事件续跑用 `background`）；维护前台单轮次原子抢占、后台并发上限、Redis ZSET 超时延迟队列与终态优先级（`canceled > timeout > complete`）
- **审批与交互事件**：托管审批单（归属校验、`approver_roles` 代批、`args_hash` 强校验、稳定 `operation_id`）、追问表单与前端 `interactive_events`（认领、回执与阻塞续跑）
- **Desktop 动态工具协议**：校验 `extensions.desktop` 清单与内联 JSON Schema、分离设备凭据并仅存 SHA-256 摘要、计算并冻结 `manifest_digest`、校验父子续跑链路与回执结构；执行侧剥离 `auto_review` 审批自述并计算 `args_hash`
- **个人扩展资源（纯 PostgreSQL）**：加密托管用户自定义模型（`usermodels`）、远程 HTTP MCP 服务（`usermcp`，含 `tools/list` 探测）与会话文件夹（`folders`）

## 内部组成

```
dialog-manager/
├── cmd/dialog-manager/  # 启动入口（main.go）
├── configs/             # 四套环境 YAML（config.yaml < config.{env}.yaml）
├── internal/
│   ├── agent/           # 进程内无状态 Agent 运行时（model / tools / desktop / runtime）
│   ├── config/          # 本地 YAML 配置加载
│   ├── middleware/      # 请求 ID、恢复、日志、CORS 中间件
│   ├── router/          # HTTP 路由表与 /internal/* 令牌校验装配
│   ├── handler/         # 对内接口与业务编排（chat/action/desktop/models/mcp/compact/callback）
│   ├── session/         # 会话状态管理、消息分页与滑动窗口
│   ├── execution/       # 在途执行记录、抢占、终态优先级、阻塞恢复队列与 Redis 延迟队列
│   ├── approval/        # 审批单状态机与原子认领
│   ├── platform/        # 执行编排器（定序 / Redis Pub/Sub / Streams run.finished / 取消）
│   ├── persist/         # PostgreSQL 关系表行级读写（RelationalPG）
│   ├── usermodels/      # 用户自定义模型配置加密托管（PGRepo）
│   └── usermcp/         # 用户级远程 MCP 配置加密托管（PGRepo）
└── migrations/          # 迁移脚本（0001_init ~ 0006_user_mcp_servers）
```

## 运行与接口

```bash
cd dialog-manager && APP_ENV=local go run ./cmd/dialog-manager  # :8103
go test ./...
```

主要接口（`/internal/*` 统一校验 `X-Internal-Token`，仅 `local` 允许显式配置免签）：

- `GET /healthz`
- `POST /internal/dialog/messages`（统一消息与 `kind=action` 动作入口）
- `GET /internal/dialog/sessions`、`GET /internal/dialog/sessions/:id/messages`、`DELETE /internal/dialog/sessions/:id`
- `GET / POST /internal/dialog/models`、`PUT / DELETE /internal/dialog/models/:id`
- `GET / POST /internal/dialog/mcp-servers`、`PUT / DELETE /internal/dialog/mcp-servers/:id`、`POST /internal/dialog/mcp-servers/:id/refresh`
