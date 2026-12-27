# Streamer 设计细化 · 流式连接、卡片门控与跨副本逐包重放

[服务设计索引](README.md) · 09 / 9 · Go + Gin · 默认端口 8102

> Streamer 用 `PSUBSCRIBE` 常驻订阅 Redis Pub/Sub 通配 `{env}:bus:s:*` 与 `{env}:bus:u:*`，按 `(run_id, seq)` 幂等缓冲并向客户端推送。
全平台下行 SSE 流式内容的唯一出口：用户离线或切网期间常驻保存原始公开流式包，重连（含跨副本重连）时按连续序号无损补发并衔接实时流，可操作卡片严格等待 DialogManager 落库确认后开放。

## 职责与状态归属

Streamer 只承载**下行实时推送与短期断线重放缓冲**，不接收任何上行业务写操作（上行统一经 Gateway），不维护会话归属副本（归属唯一向 DialogManager 实时校验），不持有模型或审批业务状态（卡片历史交互状态以 DialogManager 为准）。目标共享缓冲存储为按环境、用户与会话隔离的 Redis（键 `{env}:stream:s:{session_id}` / `{env}:stream:u:{user_id}`），未配置 `REDIS_URL` 时各环境均可显式回退进程内内存存储。

### ST-01 · 已确认的端点边界、双凭证鉴权与会话归属校验

Streamer 暴露 3 个 HTTP 端点，同时后台常驻订阅 Redis Pub/Sub 会话通道与用户通知通道：

| 路由 | 面向范围 | 鉴权方式 | 说明 |
|---|---|---|---|
| `GET /healthz` | 容器探针 | 免验 | 零外部调用、零 SQL，返回服务名、环境与缓冲后端类型 |
| `GET /api/v1/stream` | 公网三端客户端 | `?ticket=` 或 `Authorization: Bearer` | SSE 长连接：会话流或用户级后台通知流（`?user_channel=1`） |
| `POST /internal/stream/publish` | 内网测试/备用发布 | 强制 `X-Internal-Token`（全环境无免验旁路） | 请求体上限 2 MiB，超限返回 `413 / 10001` |

连接鉴权与归属规则：
1. **双凭证校验**：
   - `?ticket=<stream_ticket>`：使用 `STREAM_TICKET_SECRET` 校验 HMAC-SHA256 签名与 `exp` 过期时间，提取 `(user_id, session_id)`；若 URL 同时传入 `session_id` 且与票据声明不一致，直接返回 `403 / 11003`。
   - `Authorization: Bearer <credential>`：调用 **Gateway 内网 listener** `POST {AUTH_URL}/internal/auth/validate`（`AUTH_URL` 默认 local/prod `http://127.0.0.1:8112`，dev/test `http://gateway:8112`，env `AUTH_URL` 可覆盖），同时支持登录 `Session Token` 与 `ihub_` 个人 `API Key`；请求体只含凭证。
2. **错误码精确映射（禁止误踢登录态）**：
   - 缺失凭证、票据过期/篡改、Bearer 无效 → `HTTP 401 / 11001`；
   - 用户/会话归属不匹配（串会话、票据串通道）→ `HTTP 403 / 11003`；
   - Gateway authsrv 或 `DialogManager` 上游网络超时/`5xx` → `HTTP 502 / 10003`（严禁将上游抖动或权限拒绝伪报为 `401`，避免前端误触发登录失效清空本地会话）。
3. **会话归属强校验**：凡订阅会话流（`session_id` 非空），必须携带 `X-Internal-Token` 与 `X-User-Id` 向 `DialogManager GET /internal/dialog/sessions/:id/messages` 实时校验归属（用户 + 会话），Streamer 不缓存归属结论。
4. **会话通道与用户通道严格隔离**：
   - `?user_channel=1` 订阅当前 `user_id` 的用户级通知流（承载 `background_notify`，Redis Pub/Sub `{env}:bus:u:{user_id}`）；
   - 绑定了特定 `SessionID` 的会话专用 `ticket` 不得串用于 `user_channel=1`（返回 `403 / 11003`），同时传入 `user_channel=1` 与非空 `session_id` 返回 `400 / 10001`。
5. **生产密钥强约束**：`dev / test / prod` 环境缺失 `STREAM_TICKET_SECRET` 或 `INTERNAL_TOKEN_SECRET` 时进程启动直接失败。

### ST-02 · 已确认的常驻订阅、原序号保持与公开包二次脱敏（对齐 Q23）

1. **常驻订阅与连接解耦**：每个 Streamer 副本用 PSUBSCRIBE 常驻订阅 Redis Pub/Sub `{env}:bus:s:*` 与 `{env}:bus:u:*`（Redis glob 的 `*` 可匹配冒号，两个前缀必须分开订阅）；前端连接断开仅注销该客户端通道，不影响后台订阅与原包落缓冲；首包到达前无任何客户端在线时，同样完整保存全部过程包（`delta`）与最终包（`final`）。
2. **会话流原序号保持与幂等去重**：会话流严格保留 DialogManager 内置 platform 执行器在生成端分配的 `(run_id, seq)` 原序号，Streamer 绝不改写会话事件序号；按 `(env, session_id, run_id, seq, type)` 幂等去重（Redis 键 `{env}:stream:s:{session_id}:r:{run_id}:events`），重复投递不覆盖原载荷、不重复推送。
3. **用户级通知流单调游标**：不同后台任务（`run_id` 不同）各自产出的 `background_notify` 在用户维度通道 `{env}:stream:u:{user_id}:events` 内由 Streamer 原子分配**用户流单调递增 `seq = 1, 2, 3...`**（按 `run_id + type` 幂等，同一后台任务重投不涨号），确保客户端按 `?user_channel=1&last_seq=<n>` 过滤与断线续传时不会将后续后台任务的完成通知误判为重复包丢弃。
4. **防御性二次脱敏**：尽管 DM 内置 platform 执行器发出的公开流已做脱敏，Streamer 在入缓冲前仍执行 `SanitizePayload` 二次递归剥离 `state_context` 与 `checkpoint_ref`，确保任何入口（含 `/internal/stream/publish`）绝不向公网泄露内部恢复快照。

### ST-03 · 已确认的可操作卡片门控与超时对账告警（对齐 Q22 / Q31）

1. **门控判定范围**：仅当 `phase == "final"` 且包含可操作内容（`type == "approval"`、`requires_persisted == true`、非空 `approval / clarification / interactive_events[]`，或 `status ∈ {needs_approval, needs_clarification, needs_client_execution}`）时启用门控；普通文本/错误最终包直接入缓冲并实时下发，不等待 DialogManager。
2. **双向乱序配对**：
   - `final` 先到、DialogManager 的 `persisted` 后到：先暂存 `pendingFinal`，待同 `(session, run_id, message_id)` 的 `persisted` 到达时，原子将 `final.Persisted` 置为 `true`，按 **`final(persisted=true) → persisted`** 顺序写入重放缓冲并推送在线客户端；
   - `persisted` 先到、`final` 后到：先暂存 `persisted`，待 `final` 到达时同样按 **`final(persisted=true) → persisted`** 顺序一次性解锁输出；
   - 重复的 `persisted` 或 `final` 被幂等去重拦截，卡片只解锁一次；历史重连回放仅按原包渲染展示，前端核对 DM 最新状态，禁止回放自动触发执行。
3. **未配对超时告警与回收**：暂存超过 `pending_confirm_timeout_seconds`（默认 `30s`）仍未收到配对事件的单边 `pendingFinal` 或 `persisted` 输出结构化 `WARN` 对账告警日志（携带 `session_id / run_id / message_id`），并在超出回放保留期后自动回收，不产生永久内存驻留。

### ST-04 · 已确认的按 Run 独立缓冲、共享 Redis 存储与回放回收（修复 R04 / R05 / R06）

1. **存储后端选择与回退**：
   - 配置 `REDIS_URL` 时启用 **共享 Redis 存储（`RedisStore`）**：键前缀严格按 `{env}:stream:s:{session_id}` / `{env}:stream:u:{user_id}` 隔离（无 project 段），利用 Lua 脚本原子执行幂等去重、门控配对与有序写入，支持跨副本无损断线补发（副本 A 接收前半段流后扩容副本 B，客户端重连至 B 可读出完整序列）；若显式配置了 `REDIS_URL` 但初始化连接失败，启动直接报错，不静默掩盖配置错误；
   - 未配置 `REDIS_URL` 时，所有环境允许回退使用进程内 **`MemoryStore`** 并打印明确提示日志。
2. **按 Run 独立保存原包（防跨轮次截断）**：
   - 会话流事件按 `(env, session_id, run_id)` 独立分桶存储，同会话其他历史或新 `run` 不会挤占当前 `run` 的原包；
   - 单 `run` 默认保护上限 `max_events_per_run = 10000`（兼容 `buffer_size` 配置覆盖）；若极端超长输出触及单 `run` 上限，保留最新窗口并打印结构化容量告警，后续若有客户端请求已被淘汰的早期序号则由缺口检测（`ST-05`）显式通知。
3. **生命周期与元数据回收**：
   - 回放保留期 `replay_ttl_seconds` 默认 `1800s`（30 分钟）：Redis 键通过 `EXPIRE` 自动过期；内存存储通过惰性与周期扫描清理过期的 `run` 原包、`seen` 去重键及超期未配对门控记录；
   - 最后一个客户端断开连接时立即移除空的订阅表键，消除空 map 累积。

### ST-05 · 已确认的无损重连衔接、缺口显式通知与慢客户端保护（修复 R05）

1. **暂存衔接（无重无漏）**：`Subscribe` 在同一锁/原子读取边界内先注册实时订阅通道，再读取 `seq > last_seq` 的重放快照；Handler 先写出重放包并记录已发送 `(run_id, seq, type)` 水位，再消费实时通道并按水位去重。
2. **`last_seq` 与 `Last-Event-ID` 兼容解析**：优先取 Query `last_seq`，其次取 Query `last_event_id` 或请求头 `Last-Event-ID`；除纯非负整数外，支持从标准事件 ID（如 `delta_<run_id>_<seq>` 或缓冲内已知 `EventID`）反解析出对应序号；非法或负数值按 `0`（全量补发）处理。
3. **缺口显式检测（禁止静默跳号）**：
   - 当指定 `run_id` 重连且出现以下任一缺口时：① `last_seq > 0` 但该 `run_id` 缓冲已整体过期为空；② 缓冲最早可用正序号 `first_seq > last_seq + 1`；③ 补发正序号序列内部出现断号 `next_seq > prev_seq + 1`；
   - Streamer 立即向客户端发送一条显式控制事件 `event: replay_gap`（载荷包含 `type: "replay_gap", run_id, last_seq, expected_seq, first_available_seq, reason`）并主动结束本次 SSE 连接，引导客户端直接调用 `GET /api/v1/sessions/:id/messages` 以 DialogManager 最新落库状态为准恢复界面，绝不用残缺片段拼接伪造完整流。
   - 注：首包产生前提前建连（`last_seq == 0` 且缓冲为空）以及客户端已收齐当前最高序号（`last_seq == max_seq`）均属正常同步态，非缺口，正常保持长连接等待后续实时包或心跳。
4. **慢客户端背压断连重追**：单连接实时通道缓冲默认 `256` 帧；当客户端消费过慢导致实时通道满载溢出时，不静默丢包继续维持“假正常”连接，而是立即标记该连接溢出并主动闭合 SSE 连接，触发客户端自带的 `last_seq` 重连机制从重放缓冲无损补齐积压帧。

### ST-06 · 本地配置加载（修复 R25）

配置在启动时加载 `config.yaml` < `config.{env}.yaml`（两层；2026-12-26 起原 `config.{project}.{env}.yaml` 项目层随租户/项目模型删除），运行期不做远程轮询与热更新；`heartbeat_seconds`、`replay_ttl_seconds`、`max_events_per_run`（或 `buffer_size`）、`pending_confirm_timeout_seconds` 为全局用户级策略，非法值（`<= 0`）启动失败。CORS 保持 `Access-Control-Allow-Origin: *` 并通过 `Access-Control-Expose-Headers` 暴露 `X-Request-Id`。

---

## 配置清单

Streamer 配置全部来自本地 YAML 深合并与环境变量，启动时加载。

### 运行策略配置（本地 YAML）

| 字段 | 默认值 | 校验与生效行为 | 作用域 |
|---|---:|---|---|
| `streamer.heartbeat_seconds` | `15` | `> 0`，SSE `: heartbeat` 注释帧发送间隔秒数 | 环境 |
| `streamer.max_events_per_run`（兼容 `buffer_size`） | `10000` | `> 0`，单 `run`（或单用户通知流）最大保留事件数 | 环境 |
| `streamer.replay_ttl_seconds` | `1800` | `> 0`，重放缓冲与去重记录保留秒数（默认 30 分钟） | 环境 |
| `streamer.pending_confirm_timeout_seconds` | `30` | `> 0`，可操作 `final` 与 `persisted` 未配对告警阈值秒数 | 环境 |
| `streamer.subscriber_queue_size` | `256` | `> 0`，单 SSE 连接实时内存队列深度（满载断开重追） | 环境 |

### 部署与本地静态配置

| 键名 | 来源 | 默认值或缺失行为 | 说明 |
|---|---|---|---|
| `APP_ENV` | 环境变量 | 缺省 `local`，仅允许 `local/dev/test/prod`，非法值启动失败 | 环境标识 |
| `CONFIG_DIR` | 环境变量 | `configs` | 本地配置文件目录 |
| `app.name` | YAML | `streamer` | 服务名 |
| `server.addr` | YAML，`STREAMER_ADDR` 覆盖 | `:8102` | HTTP 监听地址（`WriteTimeout = 0` 适配 SSE 长连接） |
| `log.level` / `log.format` | YAML | `local/dev` 为 `debug/text`，`test/prod` 为 `info/json` | 日志配置 |
| `upstreams.auth` | YAML，`AUTH_URL` 覆盖 | `local`/`prod` 为 `http://127.0.0.1:8112`，`dev/test` 为 `http://gateway:8112` | Gateway 内网 listener 认证校验地址 |
| `upstreams.dialog_manager` | YAML | `local` 为 `http://localhost:8103`，其余为 `http://dialog-manager:8103` | DialogManager 会话归属校验地址 |
| `dependencies.redis_url` | `REDIS_URL` 环境变量，敏感 | 配置后启用共享 Redis 缓冲（连接失败启动报错），并作为 eventbus 的 Redis 连接（Pub/Sub 订阅 `{env}:bus:s:*` / `{env}:bus:u:*`；eventbus 连接失败仅降级为空订阅，不阻塞启动）；未配置时缓冲回退内存存储、eventbus 为 disabled bus | 跨副本重放缓冲 Redis 与事件总线 Pub/Sub |
| `STREAM_TICKET_SECRET` | 环境变量（或本地 `streamer.ticket_secret`），敏感 | `local` 有默认联调密钥，非 `local` 缺失直接启动失败 | `stream_ticket` HMAC 密钥 |
| `INTERNAL_TOKEN_SECRET` | 环境变量，敏感 | `local` 有默认联调密钥，非 `local` 缺失直接启动失败 | 东西向 `/internal/*` 鉴权密钥 |

---

## 接口与协作

- **三端客户端 → Streamer**：`GET /api/v1/stream`（会话实时流与断线重连补发、`?user_channel=1` 后台完成通知流）。
- **Streamer → Auth / DialogManager**：连接建立时调 `Auth POST /internal/auth/validate`（Bearer 模式）与 `DialogManager GET /internal/dialog/sessions/:id/messages`（会话归属校验）。
- **DialogManager（内置 platform 执行器）→ Redis Pub/Sub → Streamer**：内置执行器经 `PublishSession` / `PublishUser` 发布 `delta`、`final` 与 `background_notify`（通道 `{env}:bus:s:{session_id}` / `{env}:bus:u:{user_id}`）；DM 在可操作结果事务落库后发布 `persisted` 确认。

相关决策见 [Q2](../架构评审问题清单.md)、[Q22](../架构补充评审清单-Q22-Q30.md#q22)、[Q23](../架构补充评审清单-Q22-Q30.md#q23)、[Q28](../架构补充评审清单-Q22-Q30.md#q28)、[Q31](../架构补充评审清单-Q22-Q30.md#q31)。跨服务字段、错误码和事件格式以[共享协议](../../shared/README.md)为准。

## 当前实现与差距

Streamer 侧已闭环落地：
- `RedisStore` 共享重放缓冲（`{env}:stream:s:{session_id}` / `{env}:stream:u:{user_id}` + Lua 原子去重/门控/写入 + `EXPIRE`）与无 Redis 时 `MemoryStore` 显式回退；
- 按 `run` 独立分桶存储、重连连续性缺口检测（显式下发 `replay_gap` 并闭合连接）、慢客户端溢出主动断连触发 `last_seq` 重追（闭环 Streamer 侧 [R05](../全量复审-5eb746f至c9c033a.md#r05)）；
- 回放 TTL 过期清理、空订阅表即时释放、未配对 `pendingFinal / persisted` 超时对账告警与回收（闭环 [R06](../全量复审-5eb746f至c9c033a.md#r06)）；
- 用户后台通知通道单调递增序号、`?user_channel=1` 隔离校验、`Last-Event-ID` 序号反解、鉴权/归属 `401/403/502` 精确错误映射、本地 YAML 两层配置（项目层已删除，[R25](../全量复审-5eb746f至c9c033a.md#r25) 原多项目快照要求随模型删除）与非 `local` 双密钥启动强校验。

可从[服务说明](../../streamer/README.md)和以下实现入口核对：

[cmd/streamer/main.go](../../streamer/cmd/streamer/main.go) · [internal/config/config.go](../../streamer/internal/config/config.go) · [internal/buffer/buffer.go](../../streamer/internal/buffer/buffer.go) · [internal/buffer/redis_store.go](../../streamer/internal/buffer/redis_store.go) · [internal/auth/auth.go](../../streamer/internal/auth/auth.go) · [internal/auth/ownership.go](../../streamer/internal/auth/ownership.go) · [internal/handler/handler.go](../../streamer/internal/handler/handler.go) · [internal/router/router.go](../../streamer/internal/router/router.go)

仍待上下游在各自细化时配合对齐的关联点：
- **DialogManager**（[08-DialogManager.md](08-DialogManager.md)）：需保证终态、可操作单据与 `persisted` 发布具备同事务/补发保证（[R22](../全量复审-5eb746f至c9c033a.md#r22)）；
- **三端客户端**：后续可识别显式 `event: replay_gap` 事件直接触发一次历史消息刷新（当前连接闭合后已能自动重连或刷新）。

## 建议验收场景

- [ ] 离线状态下副本 A 写入完整多包流，随后启动副本 B（挂载同一 Redis），客户端仅连接副本 B 按 `last_seq` 重连，逐包核对序号、内容与类型完全一致。
- [ ] 同会话连续运行多轮 `run`，新 `run` 大量输出不会挤掉另一在途 `run` 的原包；故意制造缓冲缺口或过期后以 `last_seq > 0` 重连，收到 `event: replay_gap` 且连接立即闭合。
- [ ] 阻塞慢客户端读取使其队列溢出，Streamer 主动断开该连接，客户端随后凭已收到的 `last_seq` 重连补齐全部遗漏事件。
- [ ] 交换可操作 `final` 与 `persisted` 到达顺序（含跨副本分别到达），卡片仅解锁一次且公开载荷无 `state_context / checkpoint_ref`；单边 `pendingFinal` 超时未收到 `persisted` 时输出对账告警并在 TTL 后回收。
- [ ] 同一用户连续完成两个后台任务，`?user_channel=1` 依次收到 `seq=1` 与 `seq=2` 两条 `background_notify`，以 `last_seq=1` 重连仅补发第 2 条。
- [ ] Gateway authsrv / DM 短暂返回 `503` 时 Streamer 返回 `502 / 10003`（不误返 `401`），非本人会话或票据串通道返回 `403 / 11003`；`prod` 环境缺 `STREAM_TICKET_SECRET` 或 `INTERNAL_TOKEN_SECRET` 时拒绝启动；`AUTH_URL` 指向 `gateway:8112` 内网 listener 时 validate 成功。

[共用约定](README.md#common) · 上一份 [DialogManager](08-DialogManager.md) · 下一份 [Gateway](10-Gateway.md)
