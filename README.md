# ihub-harness

企业级 Agent 平台（`ihub-agents` 第一版），由 **3 个纯 Go 后端微服务** 与 **3 个前端端侧** 组成：接入与认证（Gateway）、流式推送（Streamer）、会话与智能体运行时（DialogManager）。

## 服务一览

| 服务 | 目录 | 职责 | 技术选型 |
|---|---|---|---|
| Gateway | `gateway/` | 双 listener：公网 `:8101` 唯一业务入口（`Session Token` / `API Key` 双凭证鉴权、限流、用户认证、历史会话、个人模型/MCP/文件夹与对话转发）；内网 `:8112`（`auth.internal_addr`）承载认证校验、管理员接口（审计）与认证管理台静态产物 | Go + Gin |
| Streamer | `streamer/` | 流式推送：SSE/WebSocket、连接身份与会话归属鉴权、Redis Pub/Sub 常驻订阅与按 `(run_id, seq)` 断线逐包补发 | Go |
| DialogManager | `dialog-manager/` | 会话与运行态唯一状态源（PostgreSQL 关系表行级读写）：多轮会话、滑动历史、前台单轮次原子抢占、审批/追问挂起、交互事件认领与回执、Desktop 动态工具协议校验、个人模型/MCP/文件夹托管，以及进程内无状态 `agent.Runtime`（OpenAI/Anthropic 流式调用、ReAct 循环、`web_search` 与远程 MCP、`master_agent` 与 `compact_agent`） | Go |

## 请求链路

```
用户 → Gateway → DialogManager (内置 agent.Runtime, master_agent / compact_agent)
                      │  ├──► 用户自定义模型 API（按请求 model_id 解密调用，无默认模型）
                      │  ├──► 内置 web_search / 远程 HTTP MCP（防 SSRF）
                      │  │
                      │  ├─ delta/final (Redis Pub/Sub) ──► Streamer ──SSE/WS──► 前端
                      │  └─ run.finished (Redis Streams) ──► DialogManager（终态落库/挂起单）
```

- 认证模块（`gateway/internal/authsrv/`）与认证管理台（`gateway/web/auth/`）由 Gateway 内网 listener（`:8112`）承载；`admin-web/` 仅内网直连管理面，不走公网 Gateway。
- 身份与数据隔离采用纯用户级维度（`user_id` + `session_id`），身份头仅包含 `X-User-Id / X-User-Roles / X-User-Plan / X-User-Features`。
- 事件总线基于 Redis（Upstash，`shared/go/eventbus`）：过程包与终包走 Redis Pub/Sub（`{env}:bus:s:{session_id}` / `{env}:bus:u:{user_id}`），终态 `run.finished` 走 Redis Streams（`{env}:bus:events:run_finished`，消费组 + 显式 ACK / 崩溃回收）。

## 设计原则

- **极简纯 Go 三服务**：后端无独立 Python 服务，智能体 ReAct 循环以无状态 `State-in, State-out` 方式直接运行于 DialogManager 进程内（`internal/agent/`）。
- **用户级自带模型**：DialogManager 不配置默认模型，所有对话与压缩调用均使用用户端上报的 `model_id`（对应 `user_custom_models` 密文配置）。
- **默认直达主助手**：所有新消息默认直达 `master_agent`，指代消解与工具选择由大模型结合会话历史自行完成；缺参追问与审批均由执行层提出。
- **两级有序流式下行**：外部对话固定流式下行（内部上下文压缩使用 `sync`，阻塞事件续跑使用 `background`）；生成端按 `(run_id, seq)` 严格定序，区分过程包（`delta`）与最终包（`final`）。

## 目录结构

- `gateway/` — 公网网关与内网认证/管理服务（`internal/authsrv/`、`web/auth/`）
- `streamer/` — SSE/WebSocket 流式推送与断线补发服务
- `dialog-manager/` — 会话、运行态、审批、交互事件、Desktop 动态清单校验与进程内 `agent.Runtime`
- `chat-web/` — 用户端 Web 聊天界面（React 19 + TypeScript + Vite 6 + Tailwind v4）
- `chat-desktop/` — 用户端桌面应用（Tauri + React，支持本地动态工具清单与三模式审批）
- `admin-web/` — 内网管理后台主应用（React 19 + qiankun 微前端基座）
- `shared/` — 共享协议文档（`shared/go/` 仅放纯技术工具包 `httpx / configx / eventbus`，禁放业务 DTO）
- `docs/` — 架构设计文档、系统图与多环境配置约定
- 断线恢复（Q23）与前端事件（Q31）详见 [共享协议](shared/README.md)。

## 快速启动

### 前置依赖

- Go 1.26+、Node.js 20+
- PostgreSQL（建议两个库：`ihub_auth`、`ihub_dialog`）
- Redis（支持 TLS `rediss://`）

### 配置环境变量

各服务目录均提供 `.env.example` 模板，复制为 `.env` 后填入真实连接串与密钥：

- `gateway/.env.example`：`DATABASE_URL`、`REDIS_URL`（可选）、`INTERNAL_TOKEN_SECRET`
- `streamer/.env.example`：`REDIS_URL`、`INTERNAL_TOKEN_SECRET`、`STREAM_TICKET_SECRET`
- `dialog-manager/.env.example`：`DATABASE_URL`、`REDIS_URL`、`INTERNAL_TOKEN_SECRET`、`MODEL_KEY_SECRET`（以及可选的 `METASO_API_KEY`）

> 生产环境务必设置 `APP_ENV=prod` 并覆盖所有密钥，切勿使用 `local` 联调默认值。

### Docker 一键启动

```bash
docker compose up -d --build
```

启动后访问：
- 用户端 `chat-web`：`http://localhost:8080`
- 管理端 `admin-web`：`http://127.0.0.1:8081`（仅本机监听）
- 后端探活：`http://localhost:8101/healthz`、`http://localhost:8102/healthz`、`http://127.0.0.1:8103/healthz`

> 生产部署请通过 `.env` 或环境变量覆盖 `POSTGRES_PASSWORD`、`INTERNAL_TOKEN_SECRET`、`MODEL_KEY_SECRET`、`STREAM_TICKET_SECRET` 并设置 `APP_ENV=prod`。

### 本地手动启动后端

```bash
# 分别在三个服务目录下运行
cd dialog-manager && go run ./cmd/dialog-manager
cd streamer && go run ./cmd/streamer
cd gateway && go run ./cmd/gateway
```

### 启动前端

```bash
cd chat-web && npm install && npm run dev
cd chat-desktop && npm install && npm run dev
cd admin-web && npm install && npm run dev
```

## License

本项目采用 [MIT License](LICENSE) 开源。
