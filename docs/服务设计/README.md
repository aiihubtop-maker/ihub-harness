# 微服务设计索引

第一版共包含 **3 个纯 Go 后端微服务**：

| 编号 | 服务 | 默认端口 | 职责范围 |
|---|---|---|---|
| 10 | [Gateway](10-Gateway.md) | 8101（公网） / 8112（内网） | 公网业务网关、用户认证与凭证管理（`internal/authsrv/`）、管理台与审计、限流与身份头注入 |
| 09 | [Streamer](09-Streamer.md) | 8102 | SSE/WebSocket 长连接、Redis Pub/Sub 常驻订阅、卡片 `persisted` 门控与按 `(run_id, seq)` 无损补发 |
| 08 | [DialogManager](08-DialogManager.md) | 8103 | 会话与运行态唯一状态源、审批/追问/交互事件、Desktop 动态清单校验、个人模型/MCP 托管与进程内 `internal/agent` 运行时 |

## 共用约定

- 服从 [AGENTS.md](../../AGENTS.md) 与 [架构设计文档](../架构设计文档.md)。管理入口仅对内网开放，校验管理员权限并记录审计日志；内部接口统一校验 `X-Internal-Token` 后才信任身份头，所有资源严格按用户（`user_id`，会话叠加 `session_id`）归属隔离。
- 配置仅来自本地 YAML 两层深合并（`config.yaml < config.{env}.yaml`）与环境变量，启动时一次性加载。
- 跨服务协议与错误码唯一定义在 [shared/README.md](../../shared/README.md)。

## 相关资料

[系统图-架构流程时序](../系统图-架构流程时序.md) · [多环境与配置约定](../多环境与配置约定.md) · [Neon-PostgreSQL接入](../Neon-PostgreSQL接入.md) · [Redis-Upstash说明](../Redis-Upstash说明.md) · [线上部署完整手册](../线上部署完整手册.md)
