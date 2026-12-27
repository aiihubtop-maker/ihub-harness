# Auth Web · 认证管理台（Gateway authsrv）

Gateway 内网认证模块的管理前端：**用户、个人 API Key 与个人资料**管理。React 19 + Vite 6 + Ant Design 5。

> 2026-12-26 随原 Auth 服务并入 Gateway，本目录由 `auth/web/` 迁移至 `gateway/web/auth/`。租户、项目、成员、加入策略、入驻申请等页面与接口已随租户/项目模型整体删除；当前仅保留下列四个页面。子应用名仍为 `auth`，开发端口 `5184` 与生产入口 `/subapps/auth/` 均不变。

既是可独立运行的单体应用，也是 `admin-web`（qiankun 基座）的子应用 `auth`。

## 边界

- **只连 Gateway 内网 listener**（默认 `http://127.0.0.1:8112`，`auth.internal_addr`）：管理后台接口绝不走公网 Gateway（8101）。
- 只调用 `/api/v1/auth/*`；`/api/v1/auth/admin/*` 由 Gateway authsrv 的 `SessionAuth` + `RequireAdmin` 校验并记审计日志。
- 不保存业务数据；仅在浏览器存登录令牌与身份快照（与基座共享 localStorage 键 `admin_token` / `admin_identity`，已无 `tenant_id` 键）。
- 不含任何密钥；后端地址通过环境变量注入。

## 两种运行模式

入口 `src/main.jsx` 用 `qiankunWindow.__POWERED_BY_QIANKUN__` 判断：被基座加载时导出 `bootstrap / mount / unmount / update` 生命周期并挂到基座容器，独立运行时直接 `createRoot` 渲染。

| 模式 | 命令 | 访问 |
|---|---|---|
| 独立运行（开发） | `npm run dev` | `http://localhost:5184/`（`/api` 代理到 `http://127.0.0.1:8112`） |
| 作为子应用联调 | `VITE_SUBAPP_BASE=http://localhost:5184/ npm run build && npm run preview`，再起基座 `admin-web` 的 `npm run dev` | 基座 `http://localhost:5174/auth` |
| 生产部署 | `npm run build`，产物由 Gateway 内网 listener 以 `/subapps/auth/` 托管（或同步到 admin-web 静态目录由内网 Nginx 转发 8112） | `https://admin.example.com/subapps/auth/` |

- 子应用名固定为 `auth`，与 `admin-web/src/apps/registry.js` 注册名一致；端口 5184 与其 `entry` 一致。
- 登录态键名与基座对齐（`admin_token` / `admin_identity`），子应用与基座同源共享 localStorage；与用户端 chat-web 的键名隔离。
- `vite-plugin-qiankun` 的开发模式与 Vite 热更新冲突，默认关闭：子应用联调用 `build + preview`。确实需要 dev 直连时设 `VITE_QIANKUN_DEV=true`（会关闭 HMR）。

## 页面与接口

| 页面 | 接口 | 权限 |
|---|---|---|
| 登录 | `POST /api/v1/auth/login`（用户名 + 密码） | 公开 |
| 用户管理 | `GET /api/v1/auth/admin/users`、`POST /api/v1/auth/admin/users`、`PATCH /api/v1/auth/admin/users/:id`（角色/特性/禁用） | `admin`（管理员，审计） |
| API Key | `GET /api/v1/auth/admin/api-keys`（可按 `?user_id=` 过滤）、`POST /api/v1/auth/admin/api-keys`、`DELETE /api/v1/auth/admin/api-keys/:id` | `admin` |
| 个人中心 | `GET/PATCH /api/v1/auth/me`（昵称/头像）、`POST /api/v1/auth/logout` | 登录用户 |

> 已删除：租户管理、项目管理、项目成员、加入策略、入驻审批（applications）等全部页面与 `/admin/tenants`、`/admin/projects`、`/admin/applications` 接口。`users` 列表不再按租户/项目过滤，只按用户自身条件筛选。

## 用户管理

- 列表展示用户名、邮箱、角色（`roles`）、特性（`features`）、状态（启用/禁用）与注册时间；支持前端关键词过滤与分页。
- 新建用户：用户名、邮箱、密码、角色（管理端直接建号，无需邮箱验证码）。
- 编辑用户：调整角色、特性开关与禁用状态；禁用后该用户凭证立即失效并由 `user_revoked` 广播清理 Gateway 缓存。
- 用户邮箱不支持管理端修改（后端 `PATCH` 传 `email` 会返回 `400`）。

## API Key

- 列表可按 `user_id` 过滤（回车或点搜索生效），展示 Key ID、所属用户、状态（有效/已过期/已吊销）、过期时间。
- 可为指定用户签发新 Key（支持设置有效期天数 `ttl_days`），明文仅在创建响应中展示一次。
- 吊销立即生效：authsrv 在写事务成功后于同进程直接清除该 Key 的身份校验缓存（不经过 Redis 广播）。

## 筛选

管理页的筛选条用共用组件 `src/components/FilterBar.jsx` 排布（`FilterBar` + `FilterField`），标签在上、控件在下，窄屏自动换行，右侧带「重置筛选」。

Gateway authsrv 的列表接口不分页（直接返回 `items` 全量），因此**只有服务端支持的参数走服务端，其余一律在前端过滤**，不额外发请求：

| 页面 | 服务端过滤 | 前端过滤 |
|---|---|---|
| 用户管理 | 无（全量列表） | 角色、状态、关键词（用户名 / 邮箱 / 用户 ID）、注册时间区间 |
| API Key | 用户 ID（`?user_id=`） | 状态（有效 / 已过期 / 已吊销）、关键词（Key ID）、过期时间区间 |

- 切换服务端筛选项会重新拉取；前端筛选项只影响当前已加载的列表。
- 选项从**当前已加载的行**汇总去重；用户 ID 过滤生效后列表只含该用户的 Key。
- 空状态区分「没有数据」与「没有符合条件的结果」，分页计数按过滤后的条数统计。

## 运行

```bash
cp .env.example .env    # 按需修改（VITE_AUTH_BASE 留空走同源 / Vite 代理）
npm install
npm run dev             # 独立运行：http://localhost:5184
```

环境变量（代码实际读取）：

| 变量 | 说明 |
|---|---|
| `VITE_AUTH_BASE` | Gateway 内网地址。留空走同源（开发态由 Vite 代理到 `http://127.0.0.1:8112`）；填绝对地址则前端直连（如 `http://127.0.0.1:8112`） |
| `VITE_SUBAPP_BASE` | 生产作为子应用部署时的站点 base；留空用相对路径 `./` |
| `VITE_QIANKUN_DEV` | `true` 时 dev 服务器可被基座加载（关闭 HMR） |
| `VITE_DEV_NO_AUTH` | `true` 时跳过登录直接看界面；**只在 Vite dev 服务器生效**，生产构建恒不生效 |

> `.env.example` 中遗留的 `VITE_DEFAULT_TENANT` / `VITE_DEFAULT_PROJECT` 已无任何代码读取（租户/项目模型已删除），保留仅为历史占位，可在后续清理配置时删除。

## 本地免登录预览

只看界面样式时不必登录：

```bash
VITE_DEV_NO_AUTH=true npm run dev   # PowerShell：$env:VITE_DEV_NO_AUTH='true'; npm run dev
```

- 预览身份写在 `src/auth/devBypass.js`（管理员角色），只存在内存里，不写 localStorage。
- 开关要求 `import.meta.env.DEV` 且显式设置该变量，两者缺一不可；生产构建里 `import.meta.env.DEV` 恒为 false，整段会被摇树移除，不会打进发布产物。
- 数据仍来自 `VITE_AUTH_BASE` 指向的 Gateway authsrv；没有可用后端时页面会显示错误提示与空表格。
- 预览态下点"退出登录"会跳到登录页，刷新页面即恢复预览。

## 品牌图标

- 唯一来源是仓库根目录的 `ihub-icon.png`，各 web 复制一份到自己的 `public/`：`gateway/web/auth`、`admin-web`、`chat-web`、`chat-desktop`。
- Flutter 的 `chat-app` 没有 `public` 目录，等价位置是 `chat-app/web/`。
- 前端统一通过 `src/branding.js` 的 ``ICON_URL = `${import.meta.env.BASE_URL}ihub-icon.png` `` 引用；用 `BASE_URL` 是为了 qiankun 子应用被基座加载时仍能解析到自己的站点地址。
- `index.html` 里用 `<link rel="icon" type="image/png" href="/ihub-icon.png" />` 声明站点图标；构建时 Vite 会按 `base` 把它改写成相对路径（独立部署为 `./ihub-icon.png`，子应用部署为子应用域名下的同一路径）。

## 视觉风格

浅色侧栏 + 靛蓝主色 + 胶囊状态标签 + 柔和阴影面板。设计令牌集中在 `src/styles.css` 的 `:root` 变量与 `src/theme.js`，改色只改这两处。

## 已知限制

- **登录为纯用户名 + 密码**：后端已移除 `/register`、`/email-code`、`/reset-password` 及 Resend 发信（若本前端登录页仍留有发验证码 UI，需同步调整）。
- local 环境由 gateway authsrv 种子出开发管理员（用户名 `dev`、密码 `dev-password`，见 `gateway/internal/authsrv/service.go` 的 `SeedLocal`），可直接用用户名 + 密码登录。
- 列表接口不分页（直接返回 `items` 全量），前端做本地分页与过滤；数据量很大时需要后端补分页。
- 前端按 `roles` 控制菜单可见性，但真正的权限校验在后端（`RequireAdmin`）。
- 子应用未运行在 qiankun JS 沙箱内（`vite-plugin-qiankun` 的限制），不要在子应用里往 `window` 上挂全局属性。
- **子应用构建必须带绝对 base**：入口脚本会被插件内联成 `import(...)`，用相对 base 时会按基座地址解析而加载失败；生产部署请设 `VITE_SUBAPP_BASE` 为子应用地址（与基座 registry 的 `entry` 一致）。未设置时构建会打印警告，产物仅适合独立部署。
