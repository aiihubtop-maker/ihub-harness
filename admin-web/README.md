# Admin Web 管理后台

React + qiankun 微前端基座：统一入口、统一登录、统一布局，各服务前端作为子应用接入。

## 职责

- 基座布局：顶栏、侧边菜单、路由分发
- 统一登录：经 Gateway 内网认证模块（原 Auth 服务，现 `gateway/internal/authsrv`，内网 listener 8112）登录，登录态共享给子应用
- 子应用注册：按路由加载各服务 web 子应用，独立部署、独立迭代

## 子应用清单

| 子应用 | 来源 | 路由 | 生产入口 | 开发端口 | 状态 |
|---|---|---|---|---|---|
| Auth（用户/API Key/资料管理） | `gateway/web/auth`（2026-12-26 由 `auth/web` 迁入） | `/auth` | `/subapps/auth/`（Gateway 内网 listener 8112 托管） | `:5184`（vite proxy → 8112） | 已上线（React + Vite + antd；无租户/项目/申请页） |
| AgentPlatform | `agent-platform/web` | `/platform` | `/subapps/agent-platform/` | `:5186` | 已上线（React + Vite） |

> 2026-12-26 起 auth 子应用仅保留用户、API Key、个人资料页面（租户/项目/成员/加入策略/入驻申请已随模型删除）；入口 URL `/subapps/auth/` 与开发端口 `:5184` 保持不变，vite proxy 指向 Gateway 内网 8112。
>
> 原 `config-center`（`:5181`）、`eval`（`:5182`，eval-center）、`quota`（`:5183`）与 `scheduler`（`:5185`）子应用随对应服务下线，已从清单移除；开发端口保留空缺、不再分配。

## 内部组成

```
admin-web/
├── monitor-server/     # 内网服务监控后端（server.py）
├── src/
│   ├── layout/         # 基座布局（顶栏/菜单）
│   ├── apps/           # qiankun 子应用注册表（registry.js）
│   ├── pages/          # 基座内置页面（含 MonitorPage.jsx 监控页）
│   └── auth/           # 统一登录与登录态共享
└── package.json
```

## 约定

- 子应用各自独立构建部署，基座按路由动态加载
- 子应用间不直接通信，共享状态经基座下发（登录态、用户身份；无租户/项目概念）
- 技术选型：React + qiankun

## 运行

```bash
npm install && npm run dev   # :5174
```

两个子应用均已上线并在 `src/apps/registry.js` 注册为 `status: 'live'`，生产环境通过 `admin.example.com` 同源子路径 `/subapps/*` 挂载，避免跨域与 mTLS 证书重复校验。

> 各子应用技术栈不统一：`gateway/web/auth`、`agent-platform/web` 均为 React + JS。新增子应用请按自身需要选型，但登录态键名（`admin_token` / `admin_identity`，2026-12-26 起不再有 `tenant_id` 键）必须与基座保持一致。
