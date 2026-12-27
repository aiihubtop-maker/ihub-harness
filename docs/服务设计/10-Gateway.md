# Gateway · 双 listener、公网入口、认证与流量护栏

[服务设计索引](README.md) · Go + Gin · 公网 `:8101` / 内网 `127.0.0.1:8112`

Gateway 承担**公网业务网关**与**内网认证管理**（`gateway/internal/authsrv/` + `gateway/web/auth/`）双 listener 职责。身份模型为纯用户级（`user_id`），数据隔离一律 `user_id + session_id`。外部用户仅通过受限公网入口访问认证、对话、个人历史与个人资源代理；内网管理接口、`/internal/*` 与认证管理台静态资源仅在内网 listener 提供。

Gateway 的会话、审批、追问与交互事件状态唯一归 DialogManager，下行 SSE/WebSocket 长连接唯一归 Streamer；用户（`users`）、登录会话（`sessions`）、个人 API Key（`api_keys`）、展示资料（`profiles`）、昵称占用（`nickname_owners`）及进程内凭证校验缓存（TTL 60s）由 `authsrv` 持有。

## 监听拓扑（双 listener）

| Listener | 配置键 / 环境变量 | 默认值 | 承载内容 |
|---|---|---|---|
| 公网 listener | `server.addr` / `GATEWAY_ADDR` | `:8101` | 公网白名单路由：聊天、用户级认证、个人历史、个人模型/MCP/文件夹代理；`/healthz` |
| 内网 listener | `auth.internal_addr` / `AUTH_INTERNAL_ADDR` | `127.0.0.1:8112` | `/healthz`、`/internal/auth/validate`、`/internal/auth/check-user`（X-Internal-Token）、`/api/v1/auth/admin/*`（管理员+审计）、用户认证组（管理台登录自用）、`/subapps/auth/*` 管理台静态产物 |

- 内网 listener 默认仅绑定回环，部署侧（容器网络/防火墙/mTLS Nginx）保证其仅内网可达；公网 listener 上**绝不挂载** `/api/v1/auth/admin/*`、`/subapps/auth/` 与任何 `/internal/*`。
- 两个 engine 共享同一 authsrv store、进程内身份缓存与 Redis 防重放缓存，由 `router.NewWithCleanup` 装配并在优雅停机时统一关闭。
- 监控项 8112 在 monitor-server 中已改名 `gateway-internal 网关内网(认证管理)`。

## GW-01 · 公网路由白名单

公网 listener 采用**显式静态路由白名单**，未列入路径一律 `404`。

| 类别 | 方法与路径 | 鉴权 | 限流维度 | 下游 |
|---|---|---|---|---|
| 探活 | `GET /healthz` | 免验 | 不限流 | 本地直接返回（零下游/零 SQL） |
| 认证 | `POST /api/v1/auth/login` | 免验 | `ip + route` | 进程内 authsrv（用户名 + 密码） |
| 认证 | `POST /api/v1/auth/logout` | `Session Token` | `ip + route` | 进程内 authsrv |
| 认证 | `GET /api/v1/auth/me` | `Session Token` | `ip + route` | 进程内 authsrv |
| 认证 | `PATCH /api/v1/auth/me` | `Session Token` | `ip + route` | 进程内 authsrv |
| 对话 | `POST /api/v1/chat` | 双凭证强制 | `user + route` | DM `/internal/dialog/messages` |
| 历史 | `GET /api/v1/sessions` | 双凭证强制 | `user + route` | DM `/internal/dialog/sessions` |
| 历史 | `GET /api/v1/sessions/:id/messages` | 双凭证强制 | `user + route` | DM `/internal/dialog/sessions/:id/messages` |
| 历史 | `DELETE /api/v1/sessions/:id` | 双凭证强制 | `user + route` | DM 会话删除代理 |
| 自定义模型 | `GET/POST /api/v1/me/models`、`PUT/DELETE /api/v1/me/models/:id` | 双凭证强制 | `user + route` | DM `/internal/dialog/models*`（加密托管） |
| 个人 MCP | `GET/POST /api/v1/me/mcp-servers`、`PUT/DELETE /api/v1/me/mcp-servers/:id`、`POST /api/v1/me/mcp-servers/:id/refresh` | 双凭证强制 | `user + route` | DM `/internal/dialog/mcp-servers*`（加密托管） |

隔离红线：

1. **绝不暴露管理接口**（`/api/v1/auth/admin/*`）、管理台静态资源（`/subapps/auth/`）与任何 `/internal/*`；这些只在内网 listener。
2. **绝不为内网服务开免验后门**：所有 `/internal/*` 校验 `X-Internal-Token`（`shared/go/httpx` 动态签名；`local` 可配免签调试，`dev/test/prod` 强制）。当前不存在绕回公网 Gateway 的内网调用方。
3. **绝不代理流式长连接**：`/api/v1/stream` 由 Streamer `:8102` 独立暴露并自行校验票据/凭证与会话归属，公网 Gateway 对该路径返回 `404`。
4. 新增用户侧认证路由时，仅在白名单增补并在 authsrv 注册，不介入令牌签发或轮换逻辑。

## GW-02 · 内网 listener 路由

| 方法与路径 | 鉴权 | 说明 |
|---|---|---|
| `GET /healthz` | 免验 | 本地探活 |
| `POST /internal/auth/validate` | `X-Internal-Token` | 体仅 `api_key` 或 `session_token`；返回 `user_id/roles/features/auth_type` |
| `POST /internal/auth/check-user` | `X-Internal-Token` | 体 `{user_id}`；`200` 返回 `allowed` 与原因，供撤权补查 |
| `/api/v1/auth/{login,logout,me}` | 同公网 | 管理台自身登录/资料复用（已移除 `/register`、`/email-code`、`/reset-password`） |
| `GET/POST /api/v1/auth/admin/users`、`PATCH /api/v1/auth/admin/users/:id` | SessionAuth + `RequireAdmin` + 审计 | 用户管理 |
| `GET/POST /api/v1/auth/admin/api-keys`、`DELETE /api/v1/auth/admin/api-keys/:id` | 同上 | API Key 管理 |
| `GET /subapps/auth/*` | 内网可达 | auth 管理台 `gateway/web/auth/dist` 静态产物（缺失返回 404，不影响启动） |

Nginx 部署要求（内网管理域名）：`/api/v1/auth/admin/` 与 `/subapps/auth/` 显式转到 `127.0.0.1:8112`（`/api/v1/auth/` 下用户级端点同样转 8112，因公网域名不暴露 admin 路径）；公网 `chat` 域名只放行 Gateway 8101 的用户级端点，`/internal/` 一律 403。

## GW-03 · 双凭证鉴权与错误码映射

1. **凭证提取**：业务接口只接受 `Authorization: Bearer <token>` 或 `X-API-Key: <key>`，不接受 URL Query 传凭证。
2. **双凭证同源校验**：`ihub_` 前缀作为 `api_key`，其余作为 `session_token`，经进程内 authsrv（或内网 `POST /internal/auth/validate`）换回纯用户级 Identity：`user_id / roles / features / auth_type`。**请求不再携带 `X-Project-Id`，validate 请求体无 project_id。**
3. **错误分类映射**（禁止把权限拒绝或上游故障一刀切吞为 401）：
   - 缺失凭证、过期或无效 → `401 / 11001`；
   - 凭证有效但用户/资源归属不匹配 → `403 / 11003`（语义已由原「project not allowed」改为「用户/资源归属不匹配」）；
   - authsrv 不可用/超时/`5xx`（内网 HTTP 场景）→ `502 / 10003`，不写入鉴权缓存。
4. **免鉴权联调约束**：`auth.enabled=false` 仅允许 `APP_ENV=local`（默认注入 `user_id=local-dev` 等本地身份）；`dev/test/prod` 关闭鉴权启动直接失败。

## GW-04 · 请求头清洗与身份重建

1. 合法 UUID 的 `X-Request-Id` 原样沿用，缺失/非法由 Gateway 生成 UUID v7 并注入下游与响应头；报错信封必带 `request_id`。
2. 入口剥离客户端伪造头：`X-Internal-Token`、`X-User-Id`、`X-User-Roles`、`X-User-Plan`、`X-User-Features`、`X-Auth-Type` 一律作废；**`X-Tenant-Id` / `X-Project-Id` / `X-Tenant-Plan` 永远删除，客户端即使携带也被清洗，不识别、不透传**。
3. 转发 DM 时重新签发 `X-Internal-Token`，按校验结果重建 `X-User-Id`、`X-User-Roles`（逗号拼接）、`X-User-Features`；保留 `X-Session-Id`（若传入）并注入 `X-Timeout-Ms`；剥离原始 `Authorization` / `X-API-Key`。
4. `dev/test/prod` 缺 `INTERNAL_TOKEN_SECRET` 启动失败，运行期签名异常返回 `500 / 10000`，严禁无签转发。

## GW-05 · 鉴权缓存与进程内吊销

1. 缓存由 authsrv 持有（与权威 store 同一组件），缓存键 `sha256(credential)`（用户级，不拼 project_id），默认 TTL 60s、上限 10000 条，惰性清理过期项，满载淘汰最早过期条目。
2. 吊销在写事务成功后**同进程直接失效**，不经过 Redis：
   - 吊销 API Key：按 `key_hash` 删除该条缓存；
   - 登出：按 `token_hash` 删除对应缓存；
   - 管理员变更角色/特性或禁用用户：按 `user_id` 删除该用户全部凭证缓存（含 Session Token 与 API Key）。
3. Gateway 已为单实例部署，进程内失效即时且无消息丢失窗口；Redis 不再承载任何 `{env}:auth:events:*` 频道。跨实例的实时撤权补查仍由 Streamer 等调用方经 `/internal/auth/check-user` 完成；若未来 gateway 扩容多副本，需重新引入跨副本失效机制。

## GW-06 · 请求体限额与 Content-Type

- 统一 `LimitReader(body, maxBytes+1)` 探测，超限立即 `413 / 10001`，禁止截断转发。
- JSON 接口（`/api/v1/chat`、`/api/v1/auth/*`）默认上限 1 MiB（`limits.json_max_bytes`）。
- 转发保留客户端原始 `Content-Type` 完整值；请求体非空且未携带时兜底 `application/json`。

## GW-07 · 超时梯度

外大内小，内层先超时返回结构化错误：

- HTTP Server `ReadTimeout=30s`、`WriteTimeout=125s`、`IdleTimeout=60s`；
- `timeout.gateway_ms=120000`（120s） >
  - DM：`timeout.dm_ms=100000`（100s，大于 DM 内置执行器与 DialogManager 进程内运行时 的内部超时梯度）；
  - 认证：`timeout.auth_ms=15000`（15s；认证现为 Gateway 进程内模块/内网 8112，约束认证代理等下游调用）；
  - 内网 validate 短调用客户端超时固定 5s。
- 对下游超时配置仅保留 `dialog_manager`（默认 `100s`）。

## GW-08 · 分层限流

1. 已认证业务接口按 **`user_id:route`** 令牌桶限流（默认 20 RPS / 40 Burst），覆盖 `/chat`、`/sessions*`、`/me/models*`、`/me/mcp-servers*`。
2. 未认证 `/api/v1/auth/*` 按 **`ip:<client_ip>:route`** 限流（默认 10 RPS / 20 Burst）。默认 `server.trusted_proxies` 为空，直取连接 `RemoteAddr`，不信任伪造 `X-Forwarded-For`；前置受信 LB/Nginx 时按 CIDR 显式配置。
3. 限流桶进程内维护，返回 `429 / 12001`，空闲 10 分钟惰性回收；多副本总上限为副本数乘单机阈值。

## GW-09 · ChatInput 窥探、CORS 与配置

- 仅 `POST /api/v1/chat` 解析顶层 `{kind, action.type}` 写 `X-Input-Kind` / `X-Action-Type` 监控头；原始字节流原样转发 DM。
- CORS 暂为 `Access-Control-Allow-Origin: *`，放行 `Authorization, Content-Type, X-Request-Id, X-Session-Id, X-API-Key`（**已移除 `X-Project-Id`**）等头与 `GET, POST, PATCH, PUT, DELETE, OPTIONS`；`OPTIONS` 预检直接 204。
- 配置仅来自本地 YAML：`config.yaml < config.{env}.yaml`（**项目层 `config.{project}.{env}.yaml` 已删除**）与环境变量，启动一次性加载，不做远程轮询/热更新；校验超时梯度、正数限流与大小上限，非 local 禁止 `auth.enabled=false`。

---

## 配置清单

| 字段 | 默认值 | 说明 |
|---|---:|---|
| `auth.cache_ttl_seconds` | `60` | 凭证校验缓存 TTL |
| `auth.internal_addr` | `127.0.0.1:8112` | 内网 listener 监听地址（`AUTH_INTERNAL_ADDR` 覆盖） |
| `ratelimit.rps` / `burst` | `20` / `40` | 已认证接口单用户单路由速率/突发 |
| `ratelimit.auth_rps` / `auth_burst` | `10` / `20` | 认证接口单 IP 单路由速率/突发 |
| `timeout.gateway_ms` | `120000` | 网关全局兜底，须大于 dm_ms/auth_ms |
| `timeout.dm_ms` | `100000` | 转发 DM 超时 |
| `timeout.auth_ms` | `15000` | 认证代理/发信超时（进程内/内网 8112） |
| `limits.json_max_bytes` | `1048576` | JSON 请求体 1 MiB 上限 |

| 部署键名 | 来源 | 默认/缺失行为 |
|---|---|---|
| `APP_ENV` | 环境变量 | 缺省 `local`，非法值启动失败 |
| `server.addr` | YAML / `GATEWAY_ADDR` | `:8101` |
| `server.trusted_proxies` | YAML | 空=不信任转发头，非法 CIDR 启动失败 |
| `dependencies.postgres_dsn` | `DATABASE_URL` | 未配置降级 SQLite；`ihub_auth` 现属 gateway |
| `dependencies.redis_url` | `REDIS_URL` | 仅用于内网令牌防重放等通用缓存；缺失时回退进程内内存 |
| `INTERNAL_TOKEN_SECRET` | 环境变量 | 非 local 缺失启动失败 |

> 认证为进程内模块；`upstreams.dialog_manager` 默认 `http://127.0.0.1:8103`。

## 接口与协作

- 公网三端调用 Gateway 用户认证、`/api/v1/chat`、`/api/v1/sessions*` 与个人资源代理；流式直连 Streamer。
- Gateway 进程内 authsrv 提供 validate 与吊销（同进程直接失效缓存）；Streamer 经内网 `:8112` 调 `/internal/auth/validate`，不订阅任何吊销频道；会话归属仍实时调 DM 校验。
- 相关决策见[共享协议](../../shared/README.md)。跨服务字段、错误码以共享协议为准。

## 当前实现与差距

双 listener、公网白名单（含历史/文件夹/模型/MCP 代理）、进程内认证与用户级 Identity、头清洗、`401/403/502` 映射、进程内身份缓存与直接吊销失效（hash/user_id）、用户级/IP 分层限流、413 拦截与 Content-Type 保留均已落地；`X-Tenant-Id/X-Project-Id` 等头在入口无条件清洗。单实例下吊销无消息丢失窗口；跨实例撤权补偿（`check-user`）已具备，未来多副本需重建跨实例失效机制。

实现入口：[cmd/gateway/main.go](../../gateway/cmd/gateway/main.go) · [internal/router/router.go](../../gateway/internal/router/router.go) · [internal/authsrv/router.go](../../gateway/internal/authsrv/router.go) · [internal/authsrv/handler/identity_cache.go](../../gateway/internal/authsrv/handler/identity_cache.go) · [internal/config/config.go](../../gateway/internal/config/config.go)

## 建议验收场景

- [ ] 以 `Session Token` 与 `ihub_` API Key 访问，下游收到一致的 `X-User-Id/X-User-Roles/X-User-Features`；客户端伪造的 `X-Tenant-Id/X-Project-Id/X-User-Id/X-User-Roles/X-User-Plan/X-Tenant-Plan/X-Internal-Token` 均被清洗或覆盖。
- [ ] 公网 `:8101` 访问 `/api/v1/auth/admin/users`、`/subapps/auth/`、`/internal/auth/validate` 均 `404`；内网 `:8112` 携带有效 `X-Internal-Token` 可 validate/check-user，管理接口无管理员身份返回 403。
- [ ] 资源归属不匹配返回 `403 / 11003`；凭证缺失/无效 `401 / 11001`；认证上游不可用 `502 / 10003`；`prod` 下 `auth.enabled=false` 或缺 `INTERNAL_TOKEN_SECRET` 拒绝启动。
- [ ] 发布 `user_revoked` 后该用户缓存立即失效；`key_revoked` 仅影响对应 Key。
- [ ] 超过 1 MiB 请求体返回 `413 / 10001`，原始 `Content-Type` 不被篡改。
- [ ] 未配置 `trusted_proxies` 时伪造 `X-Forwarded-For` 不影响真实 IP 限流（`429 / 12001`）。

[共用约定](README.md#common) · 上一份 [Streamer](09-Streamer.md)
