# Chat Desktop（桌面端）

用户端桌面应用：Windows/macOS/Linux 原生窗口，界面与对话能力对齐 chat-web。

## 职责

- 桌面窗口：自定义标题栏、系统托盘、全局快捷键、关闭到托盘
- 对话能力：与 chat-web 一致（流式、审批、追问、会话）
- 本地能力：系统通知（回复完成 / 待审批 / 待补充 / 后台任务）

## 代码组织

前端是 chat-web 的一份**独立副本**（`src/` 下 `components / hooks / lib / styles` 与 chat-web 同构），
桌面专属逻辑集中在 `src/desktop/` 与 `src/styles/desktop.scss`，互不影响、各自演进：

```
chat-desktop/
├── src/
│   ├── components/ hooks/ lib/   # 与 chat-web 同构的对话前端（独立维护）
│   ├── desktop/                  # 桌面专属：宿主桥接、窗口控制、系统通知
│   │   ├── host.ts               # Tauri 桥接（窗口控制/通知/宿主事件），浏览器下全部降级为无操作
│   │   ├── DesktopRoot.tsx       # 桌面根组件：窗口控制浮层 + 聊天应用
│   │   ├── DesktopWindowControls.tsx # 窗口控制按钮（最小化/最大化/关闭到托盘），浮在应用顶部右侧
│   │   ├── DesktopGuestShell.tsx # 未进工作区（恢复会话/登录）时的整页拖拽外壳
│   │   └── useDesktopNotifications.ts # 窗口不在前台时的系统通知
│   ├── styles/desktop.scss       # 桌面结构层：标题栏与窗口内布局
│   ├── runtime-config.js         # Gateway/Streamer 地址解析（纯函数，Node 可单测）
│   └── main.tsx                  # 桌面入口
├── src-tauri/                    # Rust 壳：托盘菜单、全局快捷键、通知插件、关闭到托盘
└── tests/                        # node --test（运行时配置）+ Vitest（前端逻辑）
```

改对话界面/交互：同步改 chat-web 与本目录两份；只改桌面外观或宿主能力：只动 `src/desktop/`、`src/styles/desktop.scss`、`src-tauri/`。
例外：主区头部与侧栏顶栏上的 `data-tauri-drag-region="deep"`（无边框窗口的拖拽区）是桌面专属，
chat-web 副本不带这两个属性，改这两处时不要同步到 chat-web。

## 技术选型

Tauri 2（Rust 壳）+ React 19 + TypeScript 5（strict）+ Vite 6 + Tailwind CSS v4 + SCSS，
组件与 chat-web 一致（shadcn/ui 风格，Radix UI + CVA）。

## 宿主能力

| 能力 | 行为 |
|------|------|
| 自定义标题栏 | 无独立标题栏：Windows/Linux（`decorations: false`）下主区头部与侧栏顶栏即拖拽区，窗口控制浮在右上角，双击拖拽区切换最大化；macOS 保留系统原生标题栏 |
| 系统托盘 | 左键单击显示/隐藏窗口；菜单：显示/隐藏窗口、新建会话、退出 |
| 全局快捷键 | `Ctrl+Shift+I` 显示/隐藏主窗口 |
| 关闭到托盘 | 关闭窗口只隐藏窗口，应用常驻托盘；**退出需走托盘菜单** |
| 单实例 | 重复启动不再开新进程，直接显示并聚焦已有窗口；全局快捷键只注册一次，不会因多开抢热键而启动失败 |
| 系统通知 | 窗口不在前台时提醒回复完成、执行失败、待审批、待补充与后台任务 |

窗口控制与通知的权限声明在 `src-tauri/capabilities/default.json`；
`dragDropEnabled: false` 是为了让侧栏的 HTML5 拖拽归类在 Windows WebView2 下可用。

## 边界

- 发消息走 Gateway，收流式走 Streamer，与 Web 端同一链路
- 审批、追问与前端业务事件统一走 `kind=action`，必须携带 `args_hash`（审批）与 `ask_id`（追问）
- 可操作卡片必须等 DM 事务落库确认（`persisted`）后才解锁；历史回放绝不自动执行
- 流式事件按 `(run_id, seq)` 幂等去重，断线按 `last_seq` 续传
- 模型选择器：一级点击即切换模型，思考等级按落位规则自动确定（沿用当前档位 → 回落到新模型首个可用档 → 不支持则关闭）；二级面板仅用于切换后显式微调

## 本地工具与完全访问

- **入口与退出**：设置 → 本地工具。首次开启确认按钮为“开启并进入完全访问”，确认并保存成功后立即进入。**许可即模式**：只要本机许可 `full_access` 开启，活动模式就恒为完全访问；应用启动（`ensureDesktopState`）、账号切换（`resetAccessMode`）与重新授权时都会自动调用原生 `local_access_mode('full_access')`，并以原生返回的 `active_mode` 为准，重启与切换账号不再自动退回受限模式，账号两项权限仍由服务端独立校验。设置页只保留“允许完全访问”开关作为唯一入口，不再提供进入/退出按钮；关闭“允许完全访问”走 `disableFullAccess()` 撤销许可并退出，恢复之前的受限模式和仍有效的工作区。本机工具列表提供“一键全部开启 / 全部关闭”：按注册表顺序逐项写回原生设置，每项成功后立即更新界面，任何失败都保留已完成结果并把原因汇总到错误提示。
- **输入框选择器**：写入审批与自动审批模式下显示工作区选择器和权限选择器，本地工具仅在选中有效工作区后提供。完全访问模式下同时隐藏工作区选择器和权限选择器，会话顶部显示只读状态“完全访问中”，不渲染禁用控件或占位；退出后恢复两个选择器。账号无本地工具权限或非桌面宿主时同样隐藏选择器，设置页说明原因。
- **工作目录语义**：完全访问模式下工具实际使用的 `workspace` 为 Rust 原生解析并规范化的当前 Windows 用户主目录（与目录选择器结果一致），仅用于相对路径解析和命令初始目录，不加入允许目录列表，不改写受限工作区；解析失败返回具体错误并暂停本地能力，不回落。真实主目录可能含 Windows 用户名，该路径会随请求发给服务端并保存在执行记录中，开启确认与设置页需明示。
- **授权边界**：账号须同时具备 `master_agent` 与 `master_agent.desktop_tools`。活动模式由桌面原生层进程内持有，不持久化，新进程默认受限；但本机许可开启即自动进入完全访问：启动、退出登录、切换账号、重新授权时都会自动调用原生确认完全访问并以原生返回结果为准，重启与切换账号不再自动退回受限模式（账号两项权限仍由服务端独立校验）；仅持久化本机许可、目录与工具开关。完全访问分支需同时满足本机许可、当前活动模式、工作目录与原生解析结果一致、工具启用且支持该模式，仅此分支免除允许目录成员校验；不信任前端或模型传入的目录与模式。写入审批与自动审批仍要求工作区在允许列表内，并保留风险校验、按模式执行的审批判定、原生确认、操作幂等与输出上限。关闭许可后旧的高权限调用不得降级重跑。
- **三模式审批矩阵（桌面工具 v2）**：工具风险等级只描述操作类型，是否需要人工批准由权限模式决定，禁止按工具名硬编码。事件不再携带 `action` / `decision_source` / `policy_version`，卡片按事件声明的风险、冻结权限模式与 `ai_review` 在本机判定展示：读取恒自动执行；写入与命令按矩阵判定人工批准或自动执行；模型自述缺失、非法或结论不明确一律按需人工批准展示。

  | 权限模式 | 读取和查询 | 写入、编辑、移动、删除、补丁 | 启动或停止命令 |
  | --- | --- | --- | --- |
  | 写入审批 `write_approval` | 自动执行 | 本人批准后执行 | 本人批准后执行 |
  | 自动审批 `auto_review` | 自动执行 | 模型随调用自述是否需要审批，自述放行则自动执行，否则询问用户 | 与写入相同 |
  | 完全访问 `full_access` | 自动执行 | 自动执行 | 自动执行 |

  三种模式均自动认领、执行并自动回传结果，模型继续推理，无需用户逐次点击；需要本人审批时只点一次“批准”，拒绝则走 `reject` 且不执行。完全访问下全部已启用且可用的工具自动执行，不弹应用内确认框、不显示“执行”按钮、不要求审批自述。
- **策略判定与版本**：不做策略版本协商——客户端不发送 `policy_version`（已部署 DM 的清单字段白名单只有 `version / device_id / workspace / permission_mode / tools`），DM 也不返回 `desktop_policy_version`；事件同样不携带 `action` / `decision_source` / `policy_version`，DM 不计算动作，由客户端按事件声明的风险、冻结权限模式与 `ai_review` 在本机判定三模式审批矩阵。判定在客户端完成，自动执行沿用稳定幂等键与 `parent_run_id` 追溯，只有本机主动发起的实时轮次及可追溯续推才自动执行；v1 事件（无 `risk` 声明）保持原手动审批与执行展示，仍须用户点击领取后执行。
- **自动审批的模型自述**：仅 `auto_review` 模式要求模型在每次桌面工具调用的参数里额外给出 `__needs_approval`（布尔）与 `__approval_reason`（非空简短理由）。平台在参数校验、冻结与摘要之前剥离这两个字段，只把结论写进事件 `ai_review{decision, reason, model}`（`decision` 仅 `allow` 或 `require_approval`，无 `usage`）；缺失、类型不符、理由为空或结论不明确一律按需人工批准展示。不再有独立审核调用，因此不产生额外用量。DM 原样保存并下发 `ai_review`，不判定动作；参数变化必须新建事件并重新判断。
- **自动执行前提与边界**：仅本机主动发起的实时 v2 轮次及可追溯 `parent_run_id` 的续推；事件须已由 DM 落库确认（`persisted` / actionable），缺任一项时等待核对。来源、风险、版本或授权无法核实时禁止启动。历史加载、刷新、重连回放、其他设备与 Web 只展示或补报已有结果，不得启动新的本机执行。自动执行改为客户端直接发 `approve`（读取走 `client_execute`），`approved_by` 由 DM 照写，平台不再区分模式预授权、AI 放行与本人批准；严禁代替用户确认操作系统弹窗，操作系统要求的授权无法静默取得时报告失败。原生层按活动模式决定是否弹确认框：v2 调用在完全访问与自动审批下不弹，写入审批保留写入与命令的原生确认，v1 调用保持原有弹窗行为；敏感路径与系统保护路径在任何模式下都直接拒绝，不再弹敏感路径确认框。审批不能扩大权限；完全访问仍遵守敏感路径、系统保护与工具自身限制。
- **失效条件**：关闭本机许可、撤销账号授权、切换账号、轮次被取消或被抢占、应用重启（重启后不重建自动执行授权）。失效后已领取的事件回传明确失败，待领取的卡片提示原授权已失效并允许拒绝；已完成的结果仍按原事件补报，不重新执行、不降级重跑。
- **原生注册表（17 个正式工具）**：注册表按模块聚合只读与检索（list_directory / read_file / file_info / search_files / search_content）、文件变更（write_file / edit_file / create_directory / move_file / delete_file）、补丁（apply_patch）、命令（execute_command / execute_powershell / execute_cmd / get_command_output / stop_command）与运行环境（get_environment），当轮清单按注册表顺序生成；file_info 已由调试工具转为正式工具，原 debug-tools 特性移除。单路径与多路径、补丁工具共用路径守卫：设备路径、备用数据流、目录穿越与重解析点一律拒绝，受限模式不得越出工作区，敏感路径与系统保护路径在任何模式下都直接拒绝。文件变更工具按 event_id（缺省用 tool_call_id）做操作幂等，结果无法确认时原生层返回 unknown=true，桌面端回传 {"ok":false,"unknown":true,"error":"原因"}，DM 不自动重试。解释器与输出查询能力跟随本机工具开关：关闭 execute_powershell / execute_cmd 后通用入口不能再选择该解释器，关闭 get_command_output 后拒绝启动外部命令。本机人工停止入口（commands::manual_stop）已就绪，尚未暴露界面入口。

- **本机 MCP 服务接入（仅 Desktop，不改服务端）**：设置 → MCP 服务支持添加本机 `stdio` 命令（Windows 按 `PATH`+`PATHEXT` 解析 `npx`/`uvx` 等入口、无控制台窗口、Job 对象清理进程树）与远程 Streamable HTTP（必须 `https`，仅回环允许 `http`，禁止重定向，支持 JSON/SSE 与 404 会话重建），并支持粘贴标准 `mcpServers` JSON 一键批量导入。配置、密钥与服务级固定入参/元数据（`default_args` / `default_meta`）仅保存在应用配置目录 `mcp-servers.json`（列入敏感路径，环境变量与请求头仅向界面返回键名）。发现的工具按 `mcp__<server_id>__<tool>` 映射并归一化内联 Schema，默认关闭且按高风险 `execute` 登记（可逐工具调整为 `write`/`read`，`revision` 随定义与风险变化），通过现有 v2 动态清单随请求发送并在本机执行。详见 [shared/desktop-tools-v2.md](../shared/desktop-tools-v2.md)。

## 应用更新

打包后的应用自带更新能力（Tauri Updater）：启动约 5 秒后静默检查一次，失败完全静默；设置 → 关于与更新可查看当前版本、手动检查与下载安装。更新包由 minisign 私钥签名，客户端只接受与 `plugins.updater.pubkey` 匹配的包。

- 签名密钥：`src-tauri/keys/updater.key`（私钥，无密码，仅因私有仓库才随仓库提交）与 `updater.key.pub`（公钥，已写入 `tauri.conf.json`）
- 更新源：`plugins.updater.endpoints`，当前是占位地址 `https://chat.example.com/desktop/latest.json`，发布前改成真实清单地址（改配置后需重新打包）
- 安装包：`bundle.targets = ["nsis", "msi"]`，安装界面为简体中文（`windows.nsis.languages = ["SimpChinese"]`、`windows.wix.language = "zh-CN"`）。Windows 上建议用 NSIS 作为更新通道（支持静默安装），MSI 仅供首次安装
- 安装界面品牌图在 `src-tauri/icons/installer/`，底色取自 `public/ihub-icon.png`：NSIS 用 `nsis-header.bmp`（150×57）与 `nsis-sidebar.bmp`（164×314），WiX 用 `wix-banner.bmp`（493×58）与 `wix-dialog.bmp`（493×312）；尺寸是安装器硬约束，换图必须保持同尺寸同名 BMP
- `wix-dialog.bmp` 是 MSI 欢迎页/完成页的整页背景，WiX 会在它右侧（约 x≥135）直接叠加黑色标题与说明，因此该图必须把品牌图放在左侧约 128px 的深色竖栏内、右侧保持接近纯白的浅底，否则安装向导文字会和 logo 重叠、黑字压在深色上看不清
- `wix-banner.bmp` 是其余各页顶部的横幅背景，WiX 会把该页标题与副标题（黑色，从 x≈30 起）直接画在上面，所以只做浅底 + 底部深蓝细线，不放 logo 和文字
- 构建必须带签名私钥，否则生成不了 updater 产物：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = "$PWD\src-tauri\keys\updater.key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""
pnpm tauri build
```

`TAURI_SIGNING_PRIVATE_KEY` 既可以传密钥内容也可以传密钥路径，路径必须是绝对路径（相对路径会被当成 base64 内容解码而报 `Invalid symbol 45`）。

发布时把 `src-tauri/target/release/bundle/nsis/*-setup.exe`、对应 `.sig` 与清单 `latest.json` 一起放到端点同级目录：

```json
{
  "version": "0.1.1",
  "notes": "发布说明",
  "pub_date": "2026-01-01T00:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<setup.exe.sig 的内容>",
      "url": "https://chat.example.com/desktop/ihub-agents_0.1.1_x64-setup.exe"
    }
  }
}
```

版本号只能升不能降（`tauri.conf.json` 的 `version`）。

## 运行

```bash
npm install
npm run dev          # 仅前端，:5175（浏览器里无标题栏，宿主能力降级）
npm run tauri dev    # 完整桌面应用，需 Rust 工具链
npm run typecheck    # tsc --noEmit
npm test             # node --test（运行时配置/构建产物）+ Vitest（前端逻辑）
npm run build        # 类型检查 + 生产构建到 dist/（相对资源路径，供 Tauri frontendDist 加载）
```

## 运行时地址配置

Gateway / Streamer 地址按以下优先级解析（`src/runtime-config.js`），可只覆盖单个地址：

1. 宿主注入的 `window.__IHUB_CONFIG__`（Tauri 初始化脚本可在前端脚本执行前注入，如 `{ apiBase, streamerBase }`）
2. 构建期环境变量 `VITE_GATEWAY_BASE` / `VITE_STREAMER_BASE`（见 `.env.example`，可放 `.env.local` / `.env.production` 或 `vite build --mode test`）
3. 本机默认 `http://localhost:8101` / `http://localhost:8102`

### 线上地址

线上公网入口为 `https://chat.example.com`，Nginx 同域反代两个后端（见 `docs/线上部署完整手册.md`）：

- `location /api/v1/` → Gateway `:8101`（聊天 / 登录 / 历史会话）
- `location = /api/v1/stream` → Streamer `:8102`（SSE 流式下行）

因此线上部署时 `VITE_GATEWAY_BASE` 与 `VITE_STREAMER_BASE` 取同一个值，由路径区分流量：

```env
VITE_GATEWAY_BASE=https://chat.example.com
VITE_STREAMER_BASE=https://chat.example.com
```

仓库已带 `.env.development` 与 `.env.production`，两者都指向线上：

- `npm run dev` / `npm run tauri dev` 读 `.env.development` → 连线上
- `npm run build` / `npm run tauri build` 读 `.env.production` → 连线上

要临时改连本机，建 `chat-desktop/.env.local`（优先级高于上面两个文件）：

```env
VITE_GATEWAY_BASE=http://localhost:8101
VITE_STREAMER_BASE=http://localhost:8102
```

改完 `.env.*` 必须重启 dev server 或重新构建才会生效（Vite 只在启动时读取 env）。

桌面 WebView 访问线上域名属跨源请求，Gateway 与 Streamer 的 CORS 均为 `Access-Control-Allow-Origin: *`，且 `Access-Control-Allow-Headers` 已包含 `Authorization` 等鉴权头，可直接联调。
