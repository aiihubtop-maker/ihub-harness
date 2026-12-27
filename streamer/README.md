# Streamer

全平台下行 SSE 流式内容唯一出口（默认 `:8102`）。用 PSUBSCRIBE 常驻订阅 Redis Pub/Sub 会话通道 `{env}:bus:s:*` 与用户通知通道 `{env}:bus:u:*`（2026-12-26 起替代 NATS Core，仅用 `REDIS_URL`），按 `run_id` 独立保留公开原包，支持共享 Redis 跨副本无损补发、显式 `replay_gap` 缺口检测、慢客户端背压断连重追与可操作卡片 `final → persisted` 门控。详细设计见 [09-Streamer.md](../docs/服务设计/09-Streamer.md)。

## 职责与边界

- **只做下行推送与短期重放**：不接收业务写请求（上行统一经 Gateway），不维护会话归属副本（实时向 DialogManager 校验）。
- **双凭证鉴权与精确错误分类**：`GET /api/v1/stream` 支持短时效 `?ticket=` 与 `Authorization: Bearer`（同时支持 `Session Token` / `ihub_` `API Key`），精确返回 `401/11001`（无效凭证）、`403/11003`（用户/会话归属不匹配、会话票据串用用户通道）、`502/10003`（Gateway authsrv/DM 不可用，绝不误踢登录态）。Bearer 经 Gateway 内网 listener（`AUTH_URL`，默认 local/prod `http://127.0.0.1:8112`、dev/test `http://gateway:8112`；旧 `http://auth:8112` 已失效）调 `/internal/auth/validate`，票据载荷仅 `user_id/session_id/exp`。非 `local` 环境强制校验 `STREAM_TICKET_SECRET` 与 `INTERNAL_TOKEN_SECRET`。
- **共享 Redis 与内存回退**：配置 `REDIS_URL` 时启用 `RedisStore`（键 `{env}:stream:s:{session_id}` 会话流、`{env}:stream:u:{user_id}` 用户通知流，无 project 段；Lua 原子去重/门控/写入 + `EXPIRE` TTL），跨副本支持断线补发与实时分发（连接失败启动报错）；未配置 `REDIS_URL` 时全环境允许回退 `MemoryStore`。
- **按 Run 独立分桶与无损重连（Q23）**：会话流保留生成端 `(run_id, seq)` 原序号；支持 `last_seq`、`last_event_id` 与 `Last-Event-ID`（数字、`delta_<run>_<seq>` 或缓冲索引 UUID）解析；遇到缓冲过期或断号时显式发送 `event: replay_gap` 并闭合连接，严禁静默跳号。
- **用户通知流单调游标**：`?user_channel=1` 订阅当前 `user_id` 的 `background_notify`（Redis Pub/Sub `{env}:bus:u:{user_id}`），由 Streamer 按用户维度原子分配单调递增序号，防止第 2 个及之后后台通知被前端游标误丢。
- **可操作卡片门控与防御性脱敏（Q22 / Q31）**：可操作 `final`（审批/追问/交互事件）与 DM `persisted` 支持双向乱序配对，按 `final(persisted=true) → persisted` 一次性开放；入缓冲前二次递归剥离 `state_context / checkpoint_ref`；未配对记录超时输出 `WARN` 告警并随 TTL 回收。
- **慢客户端保护与本地配置**：单连接队列溢出时主动断开 SSE，触发客户端带 `last_seq` 重连追赶；心跳、容量、TTL 与队列深度仅由本地 YAML 配置（启动校验，非法配置直接失败）。

## 内部组成

```
streamer/
├── cmd/streamer/           # 进程入口、Redis/内存存储装配与优雅停机
├── configs/                # local/dev/test/prod 分环境配置
└── internal/
    ├── auth/               # stream_ticket HMAC 验签、Gateway authsrv validate 与 DM 会话归属校验
    ├── buffer/             # MemoryStore（按 run 分桶/TTL/告警）与 RedisStore（Lua 原子共享）
    ├── config/             # 本地 YAML 加载与运行参数校验
    ├── handler/            # /api/v1/stream SSE 与 /internal/stream/publish（2MiB/413）
    ├── middleware/         # request_id(UUID v7)、访问日志、panic 恢复、CORS(Expose X-Request-Id)
    └── router/             # 路由注册、Redis Pub/Sub 常驻订阅（bus:s:* / bus:u:*）与周期回收
```

## 运行与测试

```bash
cd streamer
APP_ENV=local go run ./cmd/streamer   # :8102
curl localhost:8102/healthz
go test -v -timeout 30s ./...
```
