# Desktop 本地 ASR + VAD 方案（chat-desktop）

> 状态：设计稿，尚未实现 · 范围：仅 `chat-desktop` 桌面宿主，chat-web 不变
> 关联：[13-Voice](服务设计/13-Voice.md)、[chat-desktop/README](../chat-desktop/README.md)、[Desktop本地工具一期](Desktop本地工具一期.md)
> 约定：按 AGENTS.md「改架构先改 docs/ 文档，再改代码」，本文是实现前的设计基线

## 1. 目标与范围

**目标**

- 在桌面端本机完成语音转文字：麦克风采集 → Silero VAD 切段 → 本地 ASR 识别 → 文本回填输入框。
- 音频不出本机，不产生服务端模型消耗。
- 用 VAD 端点检测替换现在「固定录 4 秒」的硬截断。

**不做**

- 不做流式上屏的实时字幕（v1 只做「说完一段、识别一段」；partial 上屏见 §14 备选）。
- 不做 TTS 播放时的语音打断（barge-in），留作后续。
- 不改 Gateway / Voice / DialogManager 任何接口；不新增公网入口。
- 不在本地保存会话、消息、审批状态。

## 2. 现状与问题

| 环节 | 现状 | 问题 |
|---|---|---|
| 采集 | WebView `MediaRecorder`，`src/lib/voice.ts:26` `recordAudioOnce` | 固定 `Math.min(maxMs, 4000)` = 4 秒，说慢被截断、说快白录 |
| 端点检测 | 无 | `voice/README.md` 的「尚未实现」已列 VAD 与打断 |
| 识别 | `POST /api/v1/voice/asr`（`src/lib/stream/client.ts:270`）→ Gateway → Voice → SiliconFlow 云端 | 依赖网络、消耗配额、音频出本机 |
| 结果使用 | 只读 `text` 与 `asr_confidence`（`src/components/app/ChatWorkspace.tsx:372`） | 本地识别无 confidence，低置信提示会失效 |

## 3. 模型选型

**结论：v1 用 SenseVoice Small int8（sherpa-onnx 官方导出），即用户指定的那个；Paraformer-zh-small 作为磁盘/内存紧张时的备选。**

| 候选 | 体积 | 语言 | 标点 / ITN | 热词 | 备注 |
|---|---|---|---|---|---|
| **SenseVoice Small int8**（推荐） | `model.int8.onnx` ≈ 239MB + `tokens.txt` ≈ 0.3MB | 中英日韩粤自动判别 | 自带 | 不支持 | 与现网云端 `FunAudioLLM/SenseVoiceSmall` 同源，本地/云端行为一致；sherpa-onnx 官方 Tauri 范例默认用它 |
| Paraformer-zh-small int8 | `model.int8.onnx` ≈ 81.8MB | 中文（含少量英文） | 无标点，需另配标点模型 | 不支持 | 体积小三分之一，代价是再引一个模型 |
| 流式 Zipformer / 流式 Paraformer | ≈ 230MB 起 | 中英 | 视模型 | 部分支持 | 需要 `OnlineRecognizer` + endpoint；只有要做实时 partial 才值得 |

**为什么是 SenseVoice**

- 现网 Voice 用的就是 `FunAudioLLM/SenseVoiceSmall`，本地与云端同源，切换时行为一致、便于对照验收。
- 单文件 + `tokens.txt`，集成最简单；自带标点与数字归一化，不额外引标点模型。
- 非自回归、CPU 友好：社区实测 4 线程 RTF ≈ 0.02–0.03（30 秒音频约 0.3–0.6 秒），足够「说完即出」。

**已知代价与对策**

- **无热词**：`OfflineSenseVoiceModelConfig` 只有 `model / language / use_itn` 三个字段（[docs.rs](https://docs.rs/sherpa-onnx/2.0.4/sherpa_onnx/struct.OfflineSenseVoiceModelConfig.html)）。ihub 自家术语识别不准时，用 sherpa-onnx 的**同音词替换**兜底：官方范例通过 `OfflineRecognizerConfig.hr.lexicon`（`lexicon.txt`）与 `hr.rule_fsts`（`replace.fst`）做后处理纠偏，不改模型。
- **无 confidence**：本地结果只有 `text / tokens / timestamps`。前端低置信提示改为「本地识别无置信度」或直接去掉，不能伪造数值。
- **许可证**：SenseVoice 权重为 FunASR Model Open Source License Agreement 1.1（多份模型卡一致），sherpa-onnx 代码 Apache-2.0、Silero VAD MIT。**上线前需按模型包内 LICENSE 核实商用与再分发条款**，本方案不代替合规判断。

## 4. 运行时依赖

| 项 | 取值 | 说明 |
|---|---|---|
| `sherpa-onnx` | `2.0.4`（crates.io 官方，k2-fsa 维护） | 默认 `static` 静态链接；`default-features = false, features = ["shared"]` 走动态库 |
| `cpal` | `0.16` | 麦克风采集，Windows 走 WASAPI，无系统额外依赖 |
| 构建行为 | `sherpa-onnx-sys` 的 `build.rs` 在未设 `SHERPA_ONNX_LIB_DIR` 时**联网下载**预编译库 | 内网/CI 必须预置 `SHERPA_ONNX_LIB_DIR`（已有库目录）或 `SHERPA_ONNX_ARCHIVE_DIR`（预下载归档） |
| 模型文件 | 不进 git、不进安装包 | 见 §8 |

参考实现：官方 `tauri-examples/non-streaming-speech-recognition-from-microphone`（cpal → 重采样 → VAD → 离线识别 → 轮询/事件），本方案按需裁剪。

## 5. 架构落点与数据流

**落点：Rust 原生层**，与 `local_tools` 同一模式（原生进程内持有运行态、不持久化、`invoke_handler` 暴露命令、Tauri event 下行）。不采用前端 WASM：WebView2 内单线程、内存与延迟都更差，且模型要走 asset 协议。

```
src-tauri/src/
├── lib.rs                 # 注册命令 + manage(LocalAsrState)
└── local_asr/
    ├── mod.rs             # 状态机、空闲卸载计时、命令入口
    ├── capture.rs         # cpal 输入流 + 单声道混音 + LinearResampler→16kHz
    ├── vad.rs             # Silero VAD 窗口喂入与分段
    ├── recognizer.rs      # OfflineRecognizer 创建 / 解码 / 同音词替换
    └── models.rs          # 模型清单、下载、sha256 校验、删除

src/desktop/voice.ts       # 前端桥接（isDesktopHost() 降级，浏览器下无操作）
```

**管线**

```
cpal 输入流（设备原生采样率 / 多声道 / f32|i16|u16）
  → 单声道 f32 混音
  → LinearResampler → 16 kHz
  → 按 512 样本（32 ms）窗口喂 Silero VAD
  → VAD 闭合产出 SpeechSegment
  → OfflineRecognizer 逐段解码（SenseVoice int8）
  → Tauri event 推前端 → 文本回填输入框 → 用户确认后走 /api/v1/chat
```

**保持不变**：两步式语音——转写只回填输入框，绝不自动发送。

## 6. 加载与卸载策略（核心）

**原则：懒加载 + 空闲卸载。** 启动不加载（省 400MB 常驻、启动更快，用户可能从不用语音）；也不用「每次录音都加载/卸载」（桌面加载约 1 秒，会变成每次点击的固定延迟）。

**状态机**

```
Unloaded ──请求录音/预热──▶ Loading ──成功──▶ Ready ──开始录音──▶ Recording
   ▲                          │                 │                    │
   │                        失败              停止录音              停止录音
   │                          ▼                 ▼                    ▼
   └──Unloading◀──空闲超时/关闭/切账号── Ready(空闲计时) ◀───────────┘
```

**何时加载**

| 触发 | 行为 |
|---|---|
| 用户第一次点麦克风 | 后台线程加载，前端显示「正在加载模型…」，加载完自动开始录音 |
| 设置页点「预加载 / 测试识别」 | 加载但不录音，便于提前验证模型可用 |
| 应用空闲预热 | **默认关闭**；可作为后续可选开关（仅在内存充裕时） |

加载顺序：先 VAD（2.3MB，秒开）再 ASR 识别器；全部就绪后用 0.5–1 秒静音跑一次 warmup 解码，避免首次识别抖动。加载必须不阻塞 UI（独立线程 + 事件通知）。

**何时卸载**

| 触发 | 行为 |
|---|---|
| 停止录音后空闲超过 `idle_timeout`（默认 **5 分钟**，可配 1–30 分钟） | 卸载 ASR 与 VAD，释放约 300–400MB |
| 设置页关闭「本地语音」 | 立即卸载（录音中则等录音结束） |
| 退出登录 / 切换账号或项目 | 立即卸载并停止录音，与 `local_tools` 的失效条件对齐 |
| 应用退出 | 进程退出自然释放；托盘退出路径需显式停采集线程 |
| 录音中收到卸载请求 | 推迟到录音结束后执行，不打断在途识别 |

**竞态与并发**

- 模型由单一 worker 线程独占：录音开始时从 `Arc<Mutex<Option<...>>>` **take** 出识别器与 VAD，结束时放回（官方范例同一模式），避免与卸载并发。
- 加载中用户取消：加载完成后立即进入卸载计时，不开始录音。
- 卸载前必须确认无在途识别；空闲计时以「最后一次识别完成」为起点，不是「停止录音」。
- 单次录音会话上限（建议 60 秒）与单段 `max_speech_duration`（建议 10 秒）双重护栏，防止无限录音与超长分段。

## 7. 接口设计

**Rust 命令**（命名沿用 `local_*` 前缀）

| 命令 | 作用 |
|---|---|
| `local_asr_state` | 返回状态机当前状态、模型是否就绪、错误原因 |
| `local_asr_start` / `local_asr_stop` | 开始 / 停止录音会话（stop 会 flush VAD 尾段） |
| `local_asr_model_status` | 模型清单、已安装版本、校验结果、磁盘占用 |
| `local_asr_model_download` / `local_asr_model_remove` | 下载（断点续传 + sha256）/ 删除 |
| `local_asr_settings` | 读写 VAD 参数、线程数、空闲卸载时长 |

**事件**（沿用 `desktop://` 前缀）：`desktop://asr-state`、`desktop://asr-segment`（一段识别完成）、`desktop://asr-error`。

**前端调用点**

- `src/desktop/voice.ts`：新增桥接，全部走动态 `import('@tauri-apps/api')`，浏览器下 `isDesktopHost()` 为假时无操作。
- `src/components/app/ChatWorkspace.tsx` 的 `handleVoice`：桌面宿主且模型就绪 → 走本地；否则或本地失败 → 回退现有 `recordAudioOnce()` + `client.asr()`（Web 路径完全不变）。

## 8. 模型分发

- **位置**：app data 目录（`app.path().app_data_dir()` 下的 `models/`），与 `local_tools` 的 `desktop-tools.json` 同级思路。**不放安装目录**：避免管理员权限、多用户共享与卸载残留问题。
- **不进 git、不进安装包**（安装包会 +240MB；MSI 安装期下载的利弊见 §14）。
- **下载**：HTTPS、`.part` 临时文件 + 断点续传、完成后 sha256 校验、校验失败删除重下；全部文件校验通过才写 `.complete` 标记。
- **校验值**：以实际下载的模型包为准固定 sha256 与文件大小（社区记录的参考值：`model.int8.onnx` 239,233,841 字节、`tokens.txt` 315,894 字节；实现时必须重新计算并写入清单，不允许只信二手数值）。
- **镜像**：GitHub Releases 在国内可能很慢，按「GitHub → 镜像」顺序回退，镜像必须过同一套 sha256。
- **VAD 版本**：`silero_vad.onnx` 有社区反馈漏检轻声、建议用 `silero_vad_v5.onnx`（≈2.3MB）；实现前实测对比再定。

## 9. 资源占用预算

| 项 | 预算 | 依据 |
|---|---|---|
| 磁盘 | 模型 ≈ 240MB + 运行时库 ≈ 30–35MB | 社区实测 |
| 内存 | 常驻 ≈ 390MB，峰值 ≈ 475MB；空闲卸载后回到 ≈ 100MB 基线 | 社区 Docker 实测（16 核 / 4 线程） |
| 手机参考 | 骁龙 720G、4 线程：峰值 RSS 348MB、加载 3.2 秒 | 社区实测 |
| CPU | 仅识别时占用，4 线程 RTF ≈ 0.02–0.03；VAD 常开但极轻（512 样本 / 32 ms 窗口） | 社区实测 |
| 加载耗时 | 桌面 CPU 1 秒内 | 社区实测 |

以上均为他人实测值，**本机必须自测复核**（§13）。

## 10. 配置项（本地设置）

| 项 | 默认 | 说明 |
|---|---|---|
| `enabled` | 关 | 本地语音总开关 |
| `idle_timeout_ms` | 300000 | 空闲卸载时长 |
| `num_threads` | 2 | 识别线程数（1–16） |
| `vad.threshold` | 0.35 | 官方 Tauri 范例用 0.2、Python 范例用 0.5，需按实测调 |
| `vad.min_silence_duration` | 0.5 | 尾部静音多长算说完 |
| `vad.min_speech_duration` | 0.25 | 最短有效语音 |
| `vad.max_speech_duration` | 10.0 | 单段上限 |
| `input_device` | 系统默认 | 麦克风选择 |

## 11. 与架构红线的关系

| 红线 | 本方案如何遵守 |
|---|---|
| Gateway 是唯一公网业务入口 | 不新增任何服务端接口；本地识别不需要 Gateway 改动 |
| 状态归属唯一 | 本地只持有「本机运行态」（模型、采集线程），不存会话/消息/审批；转写文本仍走输入框 → 用户确认 → `/api/v1/chat` |
| 用量 | 本地识别**不产生服务端模型消耗**，无用量上报 |
| 禁止静默降级 | 本地失败回退云端必须显式提示（toast 说明原因），并可配置为「仅本地」 |
| 桌面能力与 Web 对齐 | 桌面专属能力，`src/desktop/voice.ts` 在浏览器下无操作降级；chat-web 副本不动 |
| 密钥与凭据 | 不涉及；模型下载无凭据 |
| 用户/会话隔离 | 本地能力与具体业务项目无关（2026-12-26 起平台已无项目概念）；切换账号或会话时按 §6 卸载 |

## 12. 错误与降级矩阵

| 场景 | 行为 |
|---|---|
| 模型未安装 | 提示「未安装本地语音模型」并提供下载入口；不静默走云端 |
| 下载失败 / 校验失败 | 删除临时文件、提示可重试；不影响其他功能 |
| 加载失败（模型损坏、内存不足） | 状态机回 `Unloaded`，提示具体原因；用户可选择改走云端 |
| 无麦克风 / 权限被拒 | 明确报错（Windows 隐私设置、macOS 需 `NSMicrophoneUsageDescription`） |
| 识别为空 | 提示「未识别到语音内容」，与现有行为一致 |
| 录音中切换账号 / 关闭开关 | 停止采集、卸载模型、丢弃在途结果并提示 |
| 本地识别不可用但用户仍要用语音 | 显式回退 `recordAudioOnce()` + `client.asr()`，toast 说明已改用云端 |

## 13. 测试与验收

- **Rust 单测**：VAD 分段边界、重采样、状态机转移、空闲卸载计时、加载中取消、录音中卸载推迟、take/放回的并发安全。
- **离线回放测试**（不依赖麦克风）：固定 wav 走完整管线，断言分段数与文本；覆盖长静音、极短语音、超长单段、多段连续。
- **前端 Vitest**：桥接在非 Tauri 宿主下无操作、降级路径、忙碌态与 toast 文案。
- **本机实测指标**（验收门槛，需在目标机器上跑）：加载耗时、首次识别延迟、RTF、峰值内存、空闲卸载后内存、录音期间 CPU 占用。
- **对照验收**：同一批真实语音对比「本地 SenseVoice int8」与「云端 SenseVoiceSmall」，含 ihub 术语命中率，据此决定是否全量切换。

## 14. 风险与未决问题

1. **许可证**：SenseVoice 权重为 FunASR 1.1 许可，商用与再分发条款需合规确认。
2. **构建链**：`sherpa-onnx-sys` 构建期联网；内网 CI 必须预置库目录或归档，并验证 Windows MSVC 与 macOS（universal 需 xcframework）。
3. **下载可达性**：GitHub Releases 慢/被墙，需要镜像与 sha256 双保险。
4. **专有名词**：无热词，依赖同音词替换纠偏；需评估 `lexicon.txt` 维护成本。
5. **无 confidence**：现有低置信提示逻辑要改，不能伪造。
6. **VAD 版本与参数**：`silero_vad.onnx` 与 v5 的差异、阈值与静音时长都需实测调参。
7. **打包策略**：模型不进安装包；MSI 安装期下载的利弊（无进度反馈、失败分支、静默部署变慢）已评估，结论是**不做安装期下载**，采用应用内下载。若产品要求「装完即用」，再评估把模型作为 resource 打进安装包。
8. **partial 上屏（备选）**：SenseVoice RTF 足够低，可每 300–500ms 对未闭合段重解码一次实现「边说边出字」（社区称 simulated streaming）；v1 不做，v1.5 评估。
9. **内存压力**：低内存机器上加载即失败，需要明确提示与可选的「仅 VAD + 云端识别」形态。

## 15. 分阶段实施

| 阶段 | 内容 | 产出 |
|---|---|---|
| 0 | 可行性验证：独立分支，`src-tauri` 最小实现 + 手动放置模型，实测 §13 指标 | 实测数据报告，决定是否继续 |
| 1 | 模型管理：清单、下载、sha256、删除、状态查询 + 设置页入口 | 可在设置页装/删模型 |
| 2 | 录音管线：cpal + VAD + ASR + 事件 + 前端桥接 + 云端降级 | 桌面端可用本地语音 |
| 3 | 生命周期：懒加载、空闲卸载、取消竞态、账号/会话切换失效 | 资源占用可控 |
| 4 | 对照验收与文档：本地 vs 云端对照、补 `chat-desktop/README.md` 与 `docs/服务设计/13-Voice.md` | 可发布 |

## 16. 参考资料

- 官方 Tauri 范例（麦克风 + VAD + 离线识别）：<https://github.com/k2-fsa/sherpa-onnx/blob/master/tauri-examples/non-streaming-speech-recognition-from-microphone/README.md>
- 范例说明页：<https://k2-fsa.github.io/sherpa/onnx/tauri/vad-asr-mic.html>
- 范例 `Cargo.toml`（依赖写法）：<https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/master/tauri-examples/non-streaming-speech-recognition-from-microphone/src-tauri/Cargo.toml>
- `sherpa-onnx` crate：<https://crates.io/crates/sherpa-onnx> · API：<https://docs.rs/sherpa-onnx/2.0.4/sherpa_onnx/>
- `SileroVadModelConfig` 字段：<https://docs.rs/sherpa-onnx/2.0.4/sherpa_onnx/struct.SileroVadModelConfig.html>
- `OfflineSenseVoiceModelConfig` 字段：<https://docs.rs/sherpa-onnx/2.0.4/sherpa_onnx/struct.OfflineSenseVoiceModelConfig.html>
- `sherpa-onnx-sys` 构建环境变量：<https://docs.rs/sherpa-onnx-sys/latest/sherpa_onnx_sys/>
- 模型下载（asr-models 发布页）：<https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models>
- 资源占用参考（社区实测）：<https://github.com/linyupark/agent-svs-asr> · <https://huggingface.co/Maximilian228/Geode-STT-sensevoice/resolve/main/README.md?download=true>
