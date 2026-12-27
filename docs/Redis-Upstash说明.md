# Redis 说明（Upstash）

本项目 Redis 使用 **Upstash**（upstash.io）托管服务，TLS 连接。

## 连接方式

- 连接串格式：`rediss://default:密码@主机.upstash.io:6379`（`rediss://` 表示 TLS）
- CLI：`redis-cli --tls -u <连接串>`
- 连接串只放环境变量 `REDIS_URL`，不写进代码。

## 用途与前缀隔离

所有服务共用一个 Upstash 实例，通过 `{env}:` 前缀与用户/会话段隔离：

| 服务 / 模块 | 前缀 / 键 | 用途 |
|---|---|---|
| `shared/go/eventbus` | `{env}:bus:s:{session_id}`（Pub/Sub） | 会话实时流（`delta` / `final`）与 `persisted` 确认 |
| `shared/go/eventbus` | `{env}:bus:u:{user_id}`（Pub/Sub） | 后台任务完成通知（`background_notify`）与用户维度确认 |
| `shared/go/eventbus` | `{env}:bus:events:run_finished`（Stream） | 终态事件持久化交付（消费组 `{service}-run.finished`） |
| Streamer | `{env}:stream:s:{session_id}` / `{env}:stream:u:{user_id}` | 事件缓冲与断线逐包补发（内部 live 频道 `{env}:stream:live`） |
| DialogManager | `{env}:dialog:deadlines`（ZSET） | 在途执行超时延迟队列 |
| Gateway | `{env}:gateway:*` | 内网令牌防重放等通用缓存 |

`{env}:bus:*` 与 `{env}:stream:*` 为两个独立命名空间，互不混用。

## 事件总线语义

共享库 `shared/go/eventbus`（go-redis v9），DialogManager 与 Streamer 复用既有 `REDIS_URL`：

- **Pub/Sub**（`PublishSession` / `PublishUser`）：火后即忘，顺序由 Redis 单线程保证。Redis glob `*` 可匹配冒号，Streamer 必须分前缀订阅 `{env}:bus:s:*` 与 `{env}:bus:u:*`。
- **Redis Streams**（`Publish` / `SubscribeRunFinished`）：`XADD` 使用 `MAXLEN ~100000` 近似裁剪；消费组启动时 `XGROUP CREATE ... MKSTREAM`；`XREADGROUP > COUNT 10 BLOCK 2s`，handler 成功 `XACK`，失败/panic 留 PEL，每 15s `XAUTOCLAIM`（MinIdle 30s、COUNT 50）崩溃回收；单条最多尝试 10 次。
- 未配置 `REDIS_URL` 或 URL 非法时，eventbus 降级为 disabled bus（发布只记日志并返回 nil、订阅为空实现），启动不做 Ping 探活。

## 注意

- Upstash 免费档有命令数与带宽上限，注意高频写入用量。
- 所有键必须带 `{env}:` 前缀，`prod` 与 `dev/test` 严格隔离。
