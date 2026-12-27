# Gateway

全平台唯一公网 HTTP 业务接入网关（公网默认 `:8101`），并承载原 Auth 服务的认证与用户管理（内网 listener 默认 `127.0.0.1:8112`）。无业务状态，负责双 listener 装配、公网路由白名单、双凭证鉴权与缓存失效、请求头清洗与内网签名、分层限流、请求体与超时护栏；认证模块为进程内 `internal/authsrv`。详细设计见 [10-Gateway.md](../docs/服务设计/10-Gateway.md) 与 [02-Auth.md](../docs/服务设计/02-Auth.md)。

## 双 listener

| Listener | 配置 / 环境变量 | 默认 | 内容 |
|---|---|---|---|
| 公网 | `server.addr` / `GATEWAY_ADDR` | `:8101` | 聊天 `/api/v1/chat`、用户认证端点（login/logout/me）、个人历史/模型/MCP 代理、`/healthz` |
| 内网 | `auth.internal_addr` / `AUTH_INTERNAL_ADDR` | `127.0.0.1:8112` | `/healthz`、`/internal/auth/validate`、`/internal/auth/check-user`（X-Internal-Token）、`/api/v1/auth/admin/*`（管理员+审计）、`/subapps/auth/*` 管理台静态产物 |

内网 listener 默认仅绑定回环，由部署侧（防火墙/Nginx/mTLS）保证仅内网可达；公网 listener 绝不挂载管理接口与 `/internal/*`。

## 职责与边界

- **公网路由白名单**：仅用户认证（`/api/v1/auth/{login,logout,me}`；已移除 `/register`、`/email-code`、`/reset-password` 及 Resend 发信，账号由管理员在内网 `/api/v1/auth/admin/users` 创建，登录仅支持用户名 + 密码或 API Key）、对话与动作单入口（`/api/v1/chat`）、个人历史会话（`/api/v1/sessions*`）、用户自定义模型（`/api/v1/me/models*`）、个人 MCP（`/api/v1/me/mcp-servers*`）与 `/healthz`。严禁暴露 `/api/v1/auth/admin/*`、`/subapps/auth/`、`/internal/*` 及 `/api/v1/stream`（流式长连接由 `Streamer :8102` 独立承载）。
- **双凭证鉴权与进程内失效缓存**：authsrv 进程内校验 `Session Token` 与 `ihub_` 前缀个人 `API Key`，Identity 仅 `user_id/roles/features/auth_type`；精确区分 `401/11001`、`403/11003`（用户/资源归属不匹配）与 `502/10003`。authsrv 持有带 TTL（默认 60s）的本地身份缓存（键为 `sha256(credential)`，上限 10000 条），登出、吊销 API Key、管理员变更角色/特性/禁用后**同进程直接失效**（按 hash 或 user_id 精确清理），不再经过 Redis 广播；当前 gateway 为单实例部署，Redis 仅用于内网令牌防重放等通用能力。非 `local` 环境强制开启 `auth.enabled`。
- **零信任头清洗与内网强签名**：无条件丢弃客户端伪造的 `X-Internal-Token / X-User-Id / X-User-Roles / X-User-Plan / X-User-Features / X-Tenant-Id / X-Project-Id / X-Tenant-Plan` 等头，复用 `shared/httpx` 签发 `X-Internal-Token`（非 local 缺 `INTERNAL_TOKEN_SECRET` 启动失败），校验后只重建三个用户级身份头（`X-User-Id / X-User-Roles / X-User-Features`）；全方法完整保留 URL Query 参数；CORS 保持 `*` 并暴露 `X-Request-Id` 等追踪头。
- **分层限流与防伪造 IP**：已认证路由按 `user:route` 限流，`/api/v1/auth/*` 按 `ip:route` 独立限流（默认 `server.trusted_proxies` 为空，不信任伪造 `X-Forwarded-For`，空闲桶自动回收）；请求体按 JSON（默认 `1 MiB`）限额，超限直接返 `413/10001` 不静默截断，并保留原始 `Content-Type`。
- **超时梯度**：`Gateway(120s) > DM(100s) > Auth(15s)`；Auth 现为进程内模块/内网 8112，15s 约束认证代理等下游调用。
- **配置仅两层**：`config.yaml` < `config.{env}.yaml`（项目层 `config.{project}.{env}.yaml` 已于 2026-12-26 删除）与环境变量，启动一次性加载，不做远程轮询。

## 内部组成

```
gateway/
├── .env.example            # 环境变量模板（双 listener、数据库、Redis、内部令牌）
├── cmd/gateway/            # 进程入口、双 listener 装配与资源生命周期
├── configs/                # local/dev/test/prod 分环境配置（仅两层）
├── web/auth/               # 认证管理台前端源码（React + Vite + antd），构建产物托管于 /subapps/auth/
└── internal/
    ├── authsrv/            # 原 Auth 服务：用户/会话/API Key/资料/进程内身份缓存与吊销
    │   ├── service.go      # store + cache + handler 统一装配与关闭
    │   ├── router.go       # 公网用户认证白名单与内网管理路由表
    │   ├── cache/          # Redis/内存 KV 缓存（主要用于内网令牌 SetNX 防重放）
    │   ├── handler/        # 公网用户端点、admin 用户/API Key 端点、validate/check-user、进程内身份校验 TTL 缓存
    │   ├── store/          # PostgreSQL（ihub_auth）+ SQLite 降级
    │   ├── middleware/     # SessionAuth、RequireAdmin、InternalToken 防重放适配
    │   └── migrations/     # 5 张用户级表（随 store //go:embed 打包，故位于 authsrv 内）
    ├── config/             # 配置合并、梯度校验与双 listener 默认值
    ├── handler/            # 白名单代理（handler.go 路由入口、auth.go 鉴权与身份头、proxy.go 转发与上限校验）
    ├── middleware/         # request_id(UUID v7)、访问日志、panic 恢复、CORS（双 listener 复用）
    ├── ratelimit/          # 支持动态速率与空闲回收的令牌桶限流器
    └── router/             # 公网/内网两套路由表（NewWithCleanup）与静态目录解析
```

认证管理台前端位于 `gateway/web/auth/`（React + Vite + antd，开发端口 5184），构建产物 `web/auth/dist` 由内网 listener 以 `/subapps/auth/` 托管（可通过 `AUTH_WEB_DIST_DIR` 指定，未设置时自动兼容 `web/auth/dist` 与 `gateway/web/auth/dist`）。

## 运行与测试

```bash
cd gateway
APP_ENV=local go run ./cmd/gateway   # 公网 :8101（local 默认免鉴权便于联调）；内网 :8112
curl localhost:8101/healthz
curl -X POST localhost:8112/internal/auth/validate -H "X-Internal-Token: local" -d '{"api_key":"..."}'
go test -race ./...
```

配置优先级：环境变量 > `configs/config.{env}.yaml` > `configs/config.yaml`。关键环境变量见 [.env.example](.env.example)：`APP_ENV`、`GATEWAY_ADDR`、`AUTH_INTERNAL_ADDR`、`AUTH_WEB_DIST_DIR`、`DATABASE_URL`（`ihub_auth`）、`SQLITE_PATH`、`REDIS_URL`、`INTERNAL_TOKEN_SECRET`。
