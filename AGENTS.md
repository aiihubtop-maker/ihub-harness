# AGENTS.md

本仓库的开发约定，供所有参与开发的 Agent 与协作者遵循。

## 项目定位

ihub-agents 是企业级 Agent 平台（第一版），由 **3 个纯 Go 后端微服务** 与 **3 个前端端侧** 组成：
- 后端：`Gateway`（公网 `:8101` + 内网 `:8112` 认证与管理台）、`Streamer`（`:8102`）、`DialogManager`（`:8103`，内置进程内 `internal/agent` 运行时，支持 `master_agent` 与 `compact_agent`、`web_search` 与 MCP 接入）。
- 前端：`chat-web`、`chat-desktop`（Tauri 桌面端）、`admin-web`（内网管理后台）。
- 身份与数据隔离一律为用户级 `user_id` + `session_id`。架构决策见 `docs/` 与根目录 `README.md`。

## 架构红线

- **公网接入与内网管理严格隔离**：
  - `Gateway` 是面向外部开放的公网唯一业务网关（仅暴露聊天、用户登录登出与个人历史会话/模型/MCP/文件夹接口）；`admin-web` 及所有管理后台接口仅对内网开放，**绝不走公网 `Gateway`**，且管理接口本身必须校验管理员权限并记审计。
  - `Gateway` 不开任何免验后门，所有 `/internal/*` 仍统一校验 `X-Internal-Token`。
- **东西向零信任与防 SSRF**：全平台微服务的 `/internal/*` 接口统一通过 `shared/go/httpx` 校验 `X-Internal-Token`（`local` 可配免签调试，`dev/test/prod` 强制开启），仅在令牌有效时信任 `X-User-Id / X-User-Roles / X-User-Plan / X-User-Features` 等身份头（客户端伪造头一律清洗）；`DialogManager` 外部 MCP 与搜索出站地址在注册期与拨号期双次拦截回环、云元数据及核心内网网段（防 SSRF 与 DNS 重绑定）。
- **执行层全无状态（State-in, State-out）**：
  - `DialogManager` 内置 `internal/agent` 运行时与 `internal/platform` 编排器直接驱动 `master_agent` 与 `compact_agent`，承担生成端定序、流式发布与预算护栏；运行时不维护本地内存 `checkpoints` 或本地 `Checkpointer`，中断挂起上下文唯一随 `state_context` 持久化并由恢复执行传入。
- **用户级模型与无默认模型**：
  - `DialogManager` 不在配置文件中维护默认模型；所有模型调用（含 `master_agent` 与 `compact_agent`）必须使用用户端上报的 `model_id`，经 `user_custom_models` 解析密文 `api_key_enc` 后在调用前解密，缺失或未找到时直接返回明确错误。
- **状态归属唯一**：
  - 当前活跃会话消息、滑动历史窗口、会话前台单轮次原子抢占（同会话新前台消息自动取消上一条在途前台轮次，`background` 后台任务除外）、在途执行记录与 Redis 延迟队列超时收尾（终态优先级 `取消 > 超时 > 完成`）、审批与缺参追问挂起状态 **100% 唯一归 `DialogManager`**（消息带显式 `reply_to_message_id` 因果指针；恢复执行分配新 `run_id` + `parent_run_id`）；
  - 身份、角色、套餐等级与特性（`user_id / roles / plan / features`，同时支持登录 `Session Token` 与个人 `API Key` 校验）唯一归 Gateway 进程内的 `authsrv`，校验后只注入用户级身份头，下游只信透传值；
  - 超窗口上下文压缩摘要由 `DialogManager` 触发 `compact_agent` 生成并作为摘要锚点消息落库（不删历史原文）；
  - Desktop 完全访问的活动模式是本机执行策略，由桌面原生层进程内持有，不持久化、新进程默认受限，不属于会话状态；会话、事件与审批状态仍 **100% 唯一归 `DialogManager`**。Desktop 自动审批的审批自述在提示层要求模型随工具调用一并下发（`__needs_approval` / `__approval_reason`），其中自述提示词（`SelfReviewInstruction`）按前缀缓存优化追加在 `history` 尾部、当前 `user` 消息之前（若已包含则去重；真正放行与否仍由 Desktop 本机判定）。`internal/agent` 在参数校验、冻结与摘要之前剥离并写入事件 `ai_review`，不维护挂起状态。
- **本地执行护栏与预算熔断**：
  - 单次执行受时长、Token/成本、最大步数与后台并发四道本地硬上限护栏约束；超出即停止并返回 `budget_exceeded`；消息体内的 `usage` 仅作展示与审计元数据。
- **默认主助手路由**：
  - 所有新消息由 `DialogManager` 默认固定直达 `master_agent`（`regenerate` 与 `callback` 亦固定为 `master_agent`）；模型结合会话历史自行完成理解、消解与工具选择。
  - 配置仅来自本地 YAML 与环境变量。
- **两级有序流式下行**：
  - 对外对话固定流式下行（内部上下文压缩使用 `sync`，阻塞事件续跑使用 `background`）。
  - 流式事件只经 Redis 事件总线（`shared/go/eventbus`，go-redis v9）+ `Streamer` 下行（强制校验连接身份与会话归属，公开下行包不携带内部恢复快照）。`DialogManager` 内置执行器在生成端按 `(run_id, seq)` 严格定序，过程包（`delta`）与最终包（`final`）经 Redis Pub/Sub 会话通道 `{env}:bus:s:{session_id}` 同通道保序直推 `Streamer`（`background` 用户通知走用户通道 `{env}:bus:u:{user_id}`）；最终包经 Redis Streams `{env}:bus:events:run_finished`（消费组 `dialog-manager-run.finished`；handler 成功 XACK，失败/panic 留 PEL 由 XAUTOCLAIM 回收）落库会话/挂起单；**仅可操作结果（审批卡片、追问表单、前端业务事件）须等 `DialogManager` 事务落库并发出确认后才由 `Streamer` 开放点击**，普通结果直推不等。
  - Streamer 用 PSUBSCRIBE 常驻订阅 `{env}:bus:s:*` 与 `{env}:bus:u:*`，客户端断开只释放该连接。即使无人在线，也按 `(run_id, seq)` 幂等保存全部公开过程包与最终包；其缓冲键前缀 `{env}:stream:*` 与事件总线通道前缀 `{env}:bus:` 严格隔离。（Q23）
  - 前端业务操作由最终包携带可交互事件，DM 落库确认后才可点击。用户点击经 Gateway 上报，DM 校验归属和权限并原子认领，前端获准后执行并回传结果。独立事件只更新事件状态，阻塞事件挂起任务，收到有效结果后恢复。重连和历史回放按 DM 最新状态展示，禁止自动执行或绕过审批。（Q31）
  - Desktop 三模式审批矩阵详见 `shared/desktop-tools-v2.md`「三模式审批矩阵」。
- **审批不可跳过、资源归属校验与写操作幂等标识**：批准与拒绝统一走 `ChatInput (kind=action)` 并共用 `DialogManager` 的 `user_id + session_id` 归属及本人自确认 / `approver_roles` 角色代批校验（固化 `requested_by / approved_by` 审计），`approve` 必填并强制比对 `args_hash`，原子转入处理中（执行失败不丢单），为每个经批准写操作生成稳定 `operation_id` 跨重试沿用后恢复执行。
- **用户级隔离**：平台只有「用户 → 会话/个人资源」两级归属；`X-User-Id` 由 Gateway 校验凭证后注入，下游只信任注入值，所有数据查询、Redis 键、事件与 Streamer 缓冲均按 `user_id`（会话再叠加 `session_id`）隔离。

## ID 与可观测性

- 分层 ID 全链路透传：`request_id`（Gateway 生成）/ `session_id` / `run_id` / `message_id` / `step_id`，优先 UUID v7。
- 所有日志必须携带 `request_id`；报错返回给调用方时带 `request_id`。

## 安全

- 密钥、Token、真实账号凭据只放配置文件或 `.env` 等环境变量文件，绝不写进代码。
- 写操作工具默认 dry-run，真实执行需人工确认。Desktop 动态清单工具按「三模式审批矩阵」执行。

## 多环境与配置

- 每服务四套环境 `local` / `dev` / `test` / `prod`，`APP_ENV` 选择，缺省 `local`，非法值启动失败。细则见 `docs/多环境与配置约定.md`。
- 配置优先级：环境变量 > 服务内 `configs/config.{env}.yaml` > `configs/config.yaml`（只放非敏感默认值）；文件中的 `${VAR}` 占位由环境变量展开，未设置展开为空串。
- PostgreSQL 用 Neon（免费档，ap-southeast-1）：每有状态服务一个 database（`ihub_auth` / `ihub_dialog`）；运行时用 pooler 连接串、迁移用直连；保留 `sslmode/channel_binding` 参数；**严守空载零 SQL 唤醒纪律**（`MinConns = 0`、`/healthz` 不查库、`10~15s` 首连超时 + 指数退避重试、Gateway authsrv 惰性过期判断、`DialogManager` Redis 延迟队列超时收尾）。
- Redis 用 Upstash（TLS，`rediss://`）：共用一个实例，key 前缀 `{env}:{service}:{user_id}:` 隔离；连接串只放 `REDIS_URL` 环境变量。
- 环境隔离：数据库、Redis key/通道前缀都带 `env`；`prod` 数据与密钥绝不进 `dev/test`。

## 开发约定

- 每个服务独立目录，内部结构写入各自 README。
- 共享协议只定义在 `shared/` 文档，各服务引用同一份契约；`shared/go/` 仅放与业务无关的纯技术工具包（`httpx / configx / eventbus`），严禁放业务 DTO。
- 改架构先改 `docs/` 文档，再改代码。
- 提交信息写清改了哪个服务、为什么。

# AI 编码助手通用指令

1. **可读性优先**、2. **控制复杂度**、3. **合理组织文件**、4. **便于维护和优化**、5. **保证健壮性**（不静默吞错或虚假成功）、6. **遵循项目约定**、7. **验证结果**、8. **注释解释原因**、9. **最小化修改范围**、10. **从根因解决问题**、11. **确保实现完整**、12. **禁止虚假实现**、13. **保证数据一致性与并发安全**、14. **合理使用资源**、15. **保证安全性**、16. **保持代码与文档一致**、17. **如实报告执行结果**、18. **保持独立判断**。

完成后，请简要说明实现思路、主要改动、测试结果，以及仍存在的风险或权衡。
