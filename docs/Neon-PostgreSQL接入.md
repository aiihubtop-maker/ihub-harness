# Neon PostgreSQL 接入说明

使用 Neon 托管 PostgreSQL（免费档，ap-southeast-1），一个 Neon Project 下按有状态服务划分独立 database：

- `ihub_auth`：Gateway 进程内认证模块（`gateway/internal/authsrv/migrations/0001_init.sql`，启动时 embed 执行）
- `ihub_dialog`：DialogManager 会话、消息、审批、执行记录、交互事件与个人资源（`dialog-manager/migrations/0001_init.sql` ~ `0006_user_mcp_servers.sql`）

## 连接串规则

Neon 控制台提供两条连接串：
- **Pooled**（主机名带 `-pooler`）：服务运行时使用（走 PgBouncer）
- **Direct**（不带 `-pooler`）：执行迁移与建表时使用

注意事项：
- 保留 `sslmode=require`（及 `channel_binding=require`）参数。
- 环境变量统一使用 `DATABASE_URL`，绝不写进代码。
- `prod` 必须与 `dev/test` 物理隔离（独立分支或 database）。

## 一个 Neon 项目、多个 database 的原因

- 免费档额度按项目计算（1GB 存储、100 CU-hours/月、5GB 流量）。
- 集中管理分支、监控与唤醒，隔离通过 database 边界与独立连接串完成。
- 标准 PostgreSQL 协议，后续迁移成本低（`pg_dump` / `pg_restore`）。

## 空载零 SQL 唤醒纪律

为保障免费档空闲约 5 分钟自动休眠、不浪费 CU-hours：

1. 连接池统一设置 `MinConns = 0`（无流量自动归零物理连接）。
2. `/healthz` 存活探针绝不查询数据库。
3. Gateway `authsrv` 过期会话清理采用读取时惰性判断过期 + 低频按需清理。
4. DialogManager 在途执行超时收尾使用 Redis ZSET 延迟队列（`{env}:dialog:deadlines`）。
5. 建连/获取连接超时设为 `10s~15s`（覆盖冷启动唤醒窗口），并内置指数退避重试。
