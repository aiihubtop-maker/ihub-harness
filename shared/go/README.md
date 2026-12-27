# shared/go 公共 Go 包

全平台共用的 Go 基础件，协议定义以 `shared/README.md` 为唯一来源；本目录是其代码实现，各服务引用同一份。

独立 module `ihub-agents/shared`（Go 1.25.5），事件总线依赖 `github.com/redis/go-redis/v9`。

## 包一览

| 包 | 内容 |
|---|---|
| `eventbus` | Redis 事件总线（Pub/Sub + Streams）连接、发布、订阅、统一事件信封、主题常量与 `{env}:` 前缀。未配置 `REDIS_URL` 或 URL 非法时为 disabled bus（Publish 只记日志返回 nil、Subscribe 返回空订阅），启动不做 Ping 探活，go-redis 自动重连 |
| `httpx` | 统一响应信封 `Envelope`、`X-Internal-Token` 签发与校验、`request_id` 中间件（UUID v7）、recovery、access log（slog 带 `request_id/service/env`）、CORS、统一 HTTP 连接池 |
| `configx` | 本地 YAML 两层深合并加载：`config.yaml`（最低）< `config.{env}.yaml` < 环境变量 `${VAR}` 展开；`APP_ENV` 非法值启动失败 |

事件通道与 Stream（自动加 `{env}:` 前缀）：
- `bus:s:{session_id}`（`PublishSession`，DialogManager 内置执行器 → Streamer，含审批卡片与 `persisted`）
- `bus:u:{user_id}`（`PublishUser`，后台完成通知与用户维度确认）
- `bus:events:run_finished`（`Publish`，DialogManager 内置执行器发布、DialogManager 消费组 `dialog-manager-run.finished` 消费落库）

配置仅来自本地 YAML 深合并与环境变量，由 `configx` 启动时一次性加载；变更配置需重启服务。

## 服务接入方式

服务 `go.mod` 加 replace：

```
require ihub-agents/shared v0.0.0
replace ihub-agents/shared => ../shared/go
```

```go
import (
    "ihub-agents/shared/configx"
    "ihub-agents/shared/eventbus"
    "ihub-agents/shared/httpx"
)

env, err := configx.LoadInto(dir, "", &cfg)

r.Use(httpx.RequestID(), httpx.Recovery(log), httpx.Logger(log, cfg.App.Name, cfg.App.Env), httpx.CORS())
httpx.Envelope(c, http.StatusOK, 0, "ok", data)

bus := eventbus.Connect(eventbus.Options{Env: cfg.App.Env, Service: cfg.App.Name, Logger: log})
defer bus.Close()

// 过程包与用户通知：Redis Pub/Sub（火后即忘）
_ = bus.PublishSession(ctx, sessionID, eventbus.Event{
    RequestID: requestID, SessionID: sessionID, UserID: userID,
    Type: "delta", Payload: payload,
})
subS, _ := bus.SubscribeSessions(func(ctx context.Context, e eventbus.Event) { /* ... */ })
defer subS.Close()
subU, _ := bus.SubscribeUsers(func(ctx context.Context, e eventbus.Event) { /* ... */ })
defer subU.Close()

// 终态 run.finished：Redis Streams 消费组（at-least-once）
_ = bus.Publish(ctx, eventbus.TopicRunFinished, eventbus.Event{ /* ... */ })
subRun, _ := bus.SubscribeRunFinished(func(ctx context.Context, e eventbus.Event) error {
    return nil // 返回 error 或 panic 时消息留 PEL，由 XAUTOCLAIM 回收重投
})
defer subRun.Close()
```

两类通道语义：

- **Pub/Sub**（`PublishSession` / `PublishUser`，Streamer 用 `SubscribeSessions` / `SubscribeUsers`）：即发即弃；Streamer 用 `PSUBSCRIBE` 分前缀订阅 `{env}:bus:s:*` 与 `{env}:bus:u:*`。
- **Redis Streams**（`Publish` / `SubscribeRunFinished`）：持久化，Stream 键 `{env}:bus:events:run_finished`，`XADD` 时 `MAXLEN ~100000` 近似裁剪；消费组名 `{service}-run.finished`；`XREADGROUP > COUNT 10 BLOCK 2s`，handler 成功 `XACK`，失败/panic 留 PEL，每 15s `XAUTOCLAIM`（MinIdle 30s、COUNT 50）崩溃回收，单条最多尝试 10 次。消费方须按 `event_id` 幂等。

## 当前接入服务

- `streamer`：用 `SubscribeSessions` / `SubscribeUsers` 订阅总线事件并转发到客户端 Hub，缓冲键前缀 `{env}:stream:*` 与总线 `{env}:bus:*` 严格隔离。
- `dialog-manager`：`internal/platform/runner.go` 发布 `PublishSession` / `PublishUser` / `Publish(run.finished)`，`internal/handler/runtime.go` 订阅 `SubscribeRunFinished` 消费终态。
- `gateway`：接入 `configx` 与 `httpx`。
