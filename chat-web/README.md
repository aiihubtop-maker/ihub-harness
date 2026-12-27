# Chat Web

用户端聊天界面（Web）：对话、流式渲染、审批确认、会话历史。

## 职责

- 对话窗口：消息列表、输入框、Markdown 渲染
- 流式渲染：接 Streamer SSE，逐字输出与执行进度展示
- 审批卡片：`needs_approval` 操作在对话内确认/拒绝
- 会话管理：会话列表、历史记录、新建/切换、文件夹置顶分类与拖拽归类、侧栏折叠
- 待发送队列：支持 `prefs.sendMode === 'queue'` 排队发送，队列按会话隔离（`queuesBySession`），切换会话保留各自队列不误发
- 设置与自定义模型：主题（跟随系统/亮色/暗色）、发送快捷键/模式与用户自定义模型加密托管
- 登录：经 Gateway 用户认证端点（原 Auth 服务已并入 Gateway，公网 8101）

## 技术选型

| 项 | 选型 |
|---|---|
| 框架 | React 19 + TypeScript 5（strict） |
| 构建 | Vite 6 |
| 样式 | Tailwind CSS v4（设计令牌在 `src/index.css`）+ SCSS（结构层 `src/styles/`） |
| 组件 | shadcn/ui 风格（Radix UI + CVA），源码内置于 `src/components/ui/` |
| 路由/状态 | 无第三方路由与状态库；视图切换与会话状态由 Hooks 承担 |
| Markdown | react-markdown + remark-gfm + shiki（按语言懒加载） |
| 测试 | Vitest |

## 内部组成

```
chat-web/
├── src/
│   ├── lib/            # 无 UI 的领域逻辑
│   │   ├── api/        # Gateway/Streamer 请求封装与认证
│   │   ├── stream/     # SSE 解析、进度幂等、流式客户端
│   │   ├── interaction/# 前端业务事件认领/执行/回传
│   │   ├── messages.ts # 服务端消息 → 前端模型归一化
│   │   ├── preferences.ts # 主题、发送快捷键与发送模式偏好
│   │   ├── storage.ts  # localStorage 安全封装
│   │   └── types.ts    # 共享类型与契约
│   ├── hooks/          # useAuth / useChatWorkspace
│   ├── components/
│   │   ├── ui/         # shadcn 风格基础组件
│   │   ├── app/        # 登录面板、侧栏（含文件夹分类）、SettingsModal、ModelConfigPanel
│   │   ├── chat/       # 消息列表、输入框（含待发送队列）、Markdown
│   │   └── cards/      # 审批、追问、前端事件卡片
│   ├── styles/         # SCSS 结构层
│   └── index.css       # Tailwind 入口与设计令牌
└── tests/              # Vitest 单元测试
```

## 边界

- 发消息走 Gateway，收流式走 Streamer
- 审批、追问与前端业务事件统一走 `kind=action`，必须携带 `args_hash`（审批）与 `ask_id`（追问）
- 可操作卡片必须等 DM 事务落库确认（`persisted`）后才解锁；历史回放绝不自动执行
- 流式事件按 `(run_id, seq)` 幂等去重，断线按 `last_seq` 续传
- 前端事件回执失败会落本地待补报，重连后先核对服务端最新状态再补报
- 模型选择器：一级点击即切换模型，思考等级按落位规则自动确定（沿用当前档位 → 回落到新模型首个可用档 → 不支持则关闭）；二级面板仅用于切换后显式微调

## 首屏加载策略

首屏是**登录页**，因此凡是用不到登录的代码一律懒加载，避免占用首屏带宽：

| 代码 | 加载时机 | 体积（gzip） |
|---|---|---|
| 入口（React 运行时 + 认证 + Button/Input/Alert） | 首屏必载 | ~87 KB |
| `ChatWorkspace`（流式客户端、侧栏、设置弹窗、消息列表、审批/追问卡片） | 登录成功后 | ~35 KB |
| `ModeSelect` / `AccountMenu`（Radix 弹层栈） | 用户首次点击 | ~17 KB |
| `Markdown`（react-markdown/remark 栈） | 出现助手消息时 | ~48 KB |
| `shiki` 各语言包 | 出现对应语言代码块时 | 单包 5–53 KB |

实现要点：

- 入口 chunk **无任何静态依赖**，只通过 `React.lazy` 动态引用工作区；
- 手工 `manualChunks` 会把懒加载依赖与入口静态关联，Vite 随即在 HTML 写入
  `modulepreload`，反而拖累首屏——因此只对 shiki 核心做分组，其余交给 Vite 自然分块；
- shiki 语言包必须直接引用 `@shikijs/langs/<lang>`。若走 `shiki/langs/<lang>.mjs`
  转发，会连带拉入聚合了全部语言的 `shiki/dist/langs.mjs`，产物膨胀到 2MB+；
- `tailwind-merge`（~19 KB gzip）保留：cva 变体与外部 `className` 的冲突合并
  （如 `SelectTrigger` 的 `h-9` 需被外部 `h-7` 覆盖）依赖其类族判定，
  手写替代会在后续新增组件时埋样式回归的雷。

## 运行

```bash
npm install && npm run dev   # :5173，/api 代理 Gateway 8101，/api/v1/stream 代理 Streamer 8102
npm run typecheck            # tsc --noEmit
npm test                     # vitest run
npm run build                # 类型检查 + 生产构建
```
