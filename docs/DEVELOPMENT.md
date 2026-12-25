# 傻逼面试 — 开发者与系统架构文档

[← 返回用户说明 README.md](../README.md)

本文档面向参与开发、调试、二次定制或排查深层问题的开发者，系统说明本项目的架构分层、核心数据流、IPC/局域网接口契约、持久化模型、测试矩阵与跨平台发版流程。

---

## 目录

1. [技术栈与构建形态](#1-技术栈与构建形态)
2. [系统架构全景](#2-系统架构全景)
3. [完整目录结构](#3-完整目录结构)
4. [核心子系统深度拆解](#4-核心子系统深度拆解)
   - [4.1 实时语音监听与防抖流水线](#41-实时语音监听与防抖流水线)
   - [4.2 多项目 RAG、双语检索与防幻觉记忆](#42-多项目-rag双语检索与防幻觉记忆)
   - [4.3 截屏识题与隐身悬浮窗状态机](#43-截屏识题与隐身悬浮窗状态机)
   - [4.4 手机局域网联动协议与防火墙自动化](#44-手机局域网联动协议与防火墙自动化)
   - [4.5 数据持久化、密钥库与升级热备](#45-数据持久化密钥库与升级热备)
5. [本地开发、Mock 调试与环境变量](#5-本地开发mock-调试与环境变量)
6. [测试矩阵与质量门禁](#6-测试矩阵与质量门禁)
7. [本地打包与 GitHub Actions 双端发版](#7-本地打包与-github-actions-双端发版)
8. [常见二次开发扩展入口](#8-常见二次开发扩展入口)

---

## 1. 技术栈与构建形态

| 层级 | 核心技术 | 说明 |
|---|---|---|
| 桌面容器 | Electron 44 + TypeScript | 主进程（ESM）+ Preload（`contextIsolation: true`, `nodeIntegration: false`, `sandbox: false`） |
| 桌面与手机界面 | React 19 + Vite 8 + Tailwind CSS 4 + `lucide-react` | 单 Vite 配置双 HTML 入口：`index.html`（桌面主窗 + `#/floating` 悬浮窗）与 `mobile.html`（手机局域网 Web SPA） |
| 本地存储与索引 | `better-sqlite3`（WAL 模式）+ 内存 BM25/余弦索引 | 无外部数据库进程；向量按模型空间隔离落盘 BLOB |
| 文档解析 | `pdf-parse` / `mammoth` / 自研 MD & TXT 解析器 | 支持 PDF、DOCX、Markdown、纯文本按章节切块 |
| 原生系统音频 | `native/SystemAudio.swift` / `native/SystemAudio.cs` | macOS ScreenCaptureKit；Windows WASAPI Loopback（系统自带 `csc.exe` 编译） |
| 二维码与局域网 | Node 原生 `node:http` + SSE + `uqr` | 零第三方 Web 框架依赖，内置配对认证与防火墙检测 |

### 运行期一致性门禁（`RuntimeGate`）

每次构建都会在 `vite.config.ts` 中注入统一的 `__INTERVIEW_BUILD_ID__` 并写入 `dist/build-info.json`。界面启动时，`src/renderer/src/components/RuntimeGate.tsx` 会向主进程请求 `app:get-runtime-info` 并与 Preload 暴露的 `getPreloadIdentity()` 校验 `buildId`、`IPC_VERSION (2)` 和 `SCHEMA_VERSION (2)`，防止热更或覆盖安装后旧常驻主进程与新渲染进程错配引发数据损坏。

---

## 2. 系统架构全景

```mermaid
flowchart TB
  subgraph Native["原生与系统能力"]
    MacAudio["native/SystemAudio.swift\n(macOS ScreenCaptureKit)"]
    WinAudio["native/SystemAudio.cs\n(Windows WASAPI Loopback)"]
    OSVault["OS Secure Storage\n(Keychain / Windows DPAPI)"]
    WinFW["Windows Defender Firewall\n(PowerShell 52180-52199)"]
  end

  subgraph Renderers["渲染与移动端入口"]
    MainWin["桌面主窗口\nindex.html (React 19)"]
    FloatWin["独立悬浮窗\nindex.html#/floating"]
    MobileWeb["手机浏览器 SPA\nmobile.html (Dark/Light)"]
  end

  subgraph Preload["安全桥接层"]
    IPCBridge["src/preload/index.ts\ncontextBridge window.api"]
  end

  subgraph MainProc["Electron 主进程 (src/main/index.ts)"]
    WinMgr["WindowManager\n多窗生命周期 + 广播总线"]
    AudioSvc["AudioSessionService\n16kHz VAD + ASR 队列 + 半句合并"]
    CapSvc["CaptureCoordinator & screenCapture\n隐身截屏 + 尺寸/JPEG 压缩"]
    IngestSvc["IngestionQueue\n解析 → 切块 → 建索引"]
    RetSvc["RetrievalService + projectFocus\nBM25 + 向量 RRF + 焦点隔离"]
    MemSvc["sessionMemory + queryCompletion\n+ thinkingRoute"]
    ProvSvc["ProviderService\n流式对话 / 识图 / ASR / Embed"]
    LanSvc["LanSyncServer + lanFirewall\nHTTP REST + SSE 实时广播"]
    MockSvc["MockAiServer\n本机 52140 模拟端点"]
    Vault["KeyVault\nsafeStorage / AES-256-GCM"]
    DB["AppDatabase\nSQLite WAL (app_data.db)"]
  end

  ExtAPI["外部 OpenAI 兼容端点\n(/chat/completions, /audio/transcriptions, /embeddings)"]

  MainWin <--> IPCBridge
  FloatWin <--> IPCBridge
  IPCBridge <--> MainProc

  MobileWeb <-->|"HTTP REST + SSE (52180-52199)"| LanSvc
  LanSvc <--> WinMgr
  LanSvc --> WinFW

  MacAudio & WinAudio -->|"48kHz PCM stdout"| AudioSvc
  AudioSvc --> ProvSvc
  CapSvc --> ProvSvc
  IngestSvc --> DB
  RetSvc <--> DB
  MemSvc --> ProvSvc
  ProvSvc -->|"HTTPS"| ExtAPI
  ProvSvc -.->|"离线调试"| MockSvc
  Vault <--> OSVault
  ProvSvc --> Vault
  WinMgr --> MainWin & FloatWin
```

---

## 3. 完整目录结构

```text
ShaBiMianShi/
├── src/
│   ├── main/                             # Electron 主进程
│   │   ├── index.ts                      # 入口：单实例锁、初始化、全部 IPC Handler、全局热键、问答编排
│   │   ├── types.ts                      # 主进程核心数据契约（Session / Turn / Citation / Memory / Audio 等）
│   │   ├── windows/
│   │   │   ├── windowManager.ts          # 主窗与悬浮窗管理、防录屏保护、穿透、隐身配置持久化与广播总线
│   │   │   └── sendToWindow.ts           # 安全窗口消息发送封装（防已销毁窗口异常）
│   │   ├── db/
│   │   │   └── database.ts               # SQLite WAL 封装、Schema 建表/迁移、版本降级保护
│   │   ├── parsers/                      # 多格式文档解析器
│   │   │   ├── index.ts                  # 解析路由
│   │   │   ├── pdfParser.ts              # pdf-parse 解析 + 扫描版 PDF OCR 检测
│   │   │   ├── docxParser.ts             # mammoth DOCX 文本提取
│   │   │   ├── mdParser.ts               # Markdown 标题层级结构解析
│   │   │   └── txtParser.ts              # 纯文本编码处理与段落切分
│   │   ├── chunker/
│   │   │   └── chunker.ts                # 按章节路径与字符偏移量切分 ChunkRecord
│   │   ├── indexing/
│   │   │   ├── keywordIndex.ts           # Intl.Segmenter 中文分词 + 二元组 + BM25 倒排索引
│   │   │   ├── vectorIndex.ts            # 内存余弦相似度向量索引（按库/文档作用域过滤）
│   │   │   ├── embeddingSpace.ts         # 向量空间唯一标识（profile + model 隔离）
│   │   │   ├── embeddingLifecycle.ts     # 向量索引按当前模型恢复与一致性校验
│   │   │   └── retrievalService.ts       # BM25 + 向量 RRF 混合召回、中英查询扩展与通用题过滤
│   │   ├── services/
│   │   │   ├── providerService.ts        # OpenAI 兼容流式对话、多模态识图、ASR、Embeddings、重试与网络错误诊断
│   │   │   ├── modelResponse.ts          # 兼容流式 SSE 与非流式 JSON 响应统一解析
│   │   │   ├── audioSession.ts           # 16kHz VAD 分段、WAV 编码、并发 ASR 转写、自动提交与追问覆盖
│   │   │   ├── nativeSystemAudio.ts      # 原生音频助手进程管理、48kHz→16kHz 降采样与帧健康监控
│   │   │   ├── captureCoordinator.ts     # 截屏期间自动隐藏/恢复应用窗口协调器
│   │   │   ├── screenCapture.ts          # 跨平台选区/全屏截屏与分辨率/JPEG 自适应压缩
│   │   │   ├── ingestionQueue.ts         # 文档异步解析与索引队列（并发数 2，支持进度推送）
│   │   │   ├── projectFocus.ts           # 简历识别、多项目焦点路由与连续追问上下文继承
│   │   │   ├── queryCompletion.ts        # ASR 同音词预纠偏与基于上文的查询补全
│   │   │   ├── thinkingRoute.ts          # fast / deep / auto 思考难度路由器
│   │   │   ├── sessionMemory.ts          # 事实抽取、用户纠偏优先、历史草稿未核实指标脱敏
│   │   │   ├── lanSyncServer.ts          # 局域网 HTTP + SSE 同步与遥控服务、配对认证、二维码生成
│   │   │   ├── lanFirewall.ts            # Windows Defender 防火墙检测与 UAC 一键放行脚本封装
│   │   │   ├── keyVault.ts               # safeStorage / AES-256-GCM 密钥库、原子写入与跨机锁保护
│   │   │   ├── dataBackup.ts             # 按 buildId 执行 SQLite 在线热备与 vault 备份
│   │   │   └── mockServer.ts             # 本机 52140 离线模拟 OpenAI 接口（零成本演示与自动化测试）
│   │   └── resources/
│   │       └── presetInterviewBank.ts    # 内置大厂高频技术面试真题库 Markdown 文本
│   ├── preload/
│   │   └── index.ts                      # 渲染进程安全暴露的全部 window.api IPC 通道
│   ├── renderer/
│   │   ├── index.html                    # 桌面主窗 & 独立悬浮窗 HTML 入口
│   │   ├── mobile.html                   # 手机局域网端 HTML 入口
│   │   └── src/
│   │       ├── App.tsx                   # 桌面应用主路由与全局状态协调
│   │       ├── index.css                 # 统一浅色设计系统变量（:root）与手机端深色变量（.mobile-dark）
│   │       ├── turnNavigation.ts         # 浏览历史题“停留/跟随最新”状态机
│   │       ├── services/audioCapture.ts  # 渲染进程 WebAudio 麦克风 / 回退系统音采集
│   │       ├── components/               # CopilotView / AudioPanel / FloatingWindowView / KnowledgeBaseView /
│   │       │                             # ModelConfigView / SettingsView / SessionConfigModal / LanSyncModal /
│   │       │                             # SessionHistoryView / MemoryPanel / AnswerContent / RuntimeGate / ui
│   │       └── mobile/                   # 手机端 SPA：MobileApp / FloatingControlSheet / MobileDrawer / api
│   └── shared/                           # 主进程与渲染进程共享的纯逻辑与类型
│       ├── audio.ts                      # SpeechSegmenter（能量阈值 VAD）与 16kHz PCM→WAV 编码器
│       ├── floating.ts                   # 悬浮窗双形态配置校验、6 套隐身预设、仅看代码提取与翻页计算
│       ├── interview.ts                  # 口语/初中英语/四段式代码 Prompt 策略、语言白名单、应答词与续句合并规则
│       ├── lanSync.ts                    # 局域网快照、音频/截屏状态与遥控动作共享类型
│       └── runtime.ts                    # BUILD_ID / IPC_VERSION / SCHEMA_VERSION 一致性判定
├── native/                               # 原生系统声音采集助手源码
│   ├── SystemAudio.swift                 # macOS ScreenCaptureKit 采集器
│   ├── SystemAudio-Info.plist            # macOS 原生助手元数据
│   └── SystemAudio.cs                    # Windows WASAPI Loopback 采集器（含静音保活、设备热切、父进程退出自毁）
├── resources/
│   ├── icon.png / icon.ico               # 应用图标
│   ├── system-audio(.exe)                # 编译产出的系统音频采集二进制
│   └── probes/                           # 模型连通性真实探测夹具（asr.wav / vision.png）
├── scripts/                              # 图标生成、原生音频编译、macOS/Windows 打包、DMG/Portable ZIP 归档脚本
├── test/                                 # 单元测试、回归测试、LAN/隐身/口语/检索专项测试、基准与端到端冒烟
├── docs/                                 # README 配图、开发架构文档、第三方依赖许可
└── .github/workflows/release.yml         # Tag 触发双端（Win x64 Portable + macOS arm64 DMG）自动构建发布
```

---

## 4. 核心子系统深度拆解

### 4.1 实时语音监听与防抖流水线

```mermaid
sequenceDiagram
  participant OS as 原生音频 / 麦克风
  participant NSA as NativeSystemAudio (48k→16k)
  participant AS as AudioSessionService (VAD)
  participant ASR as ProviderService (/audio/transcriptions)
  participant Pipe as queryCompletion + thinkingRoute
  participant LLM as ProviderService (/chat/completions)
  participant UI as 主窗 / 悬浮窗 / 手机 SSE

  OS->>NSA: 连续 48kHz Float32 PCM
  NSA->>AS: 降采样 16kHz 帧 (每 100ms = 1600 samples)
  AS->>AS: SpeechSegmenter 静音断句 (silenceMs=460, maxChunkMs=4000)
  AS->>ASR: 编码 WAV 并发转写
  ASR-->>AS: 返回分段文本 + 延迟指标
  AS->>UI: 广播 audio:transcript
  AS->>AS: 过滤应答词/幻觉 + 半句追问合并 (shouldMergeContinuation)
  AS->>Pipe: 自动提交或 supersede 合并前序问题
  Pipe->>Pipe: 同音词预纠偏 + 思考深度判定 (fast / deep)
  Pipe->>LLM: 流式生成 (附带 RAG 上下文 + 会话记忆)
  LLM-->>UI: 实时推送 chat:token / chat:complete
```

关键工程设计点：
- **Windows 防僵尸进程**：`nativeSystemAudio.ts` 启动 `system-audio.exe` 时传入 `--ppid <electronPid>`，`SystemAudio.cs` 监控父进程存活并在主进程异常崩溃时自动退出释放音频会话。
- **半句追问合并与覆盖（`supersedeQuestion`）**：若面试官停顿超过 460ms 触发首次提交后，紧接着在数秒内补充限定条件或半句尾部，`AudioSessionService` 会调用 `shouldMergeContinuation` 将前后两段拼接并复用同一 `turnId` 覆盖重答，避免一题拆成两轮碎片问答。
- **双音源保护**：`mode === 'both'` 时，只有 `source === 'system'` 的语音片段标记 `eligible = true` 触发自动回答，麦克风片段仅记录到字幕表。

---

### 4.2 多项目 RAG、双语检索与防幻觉记忆

1. **入库与空间隔离**：
   - `IngestionQueue`（并发上限 2）依次完成解析 → 切块 → 写 SQLite → 更新 `KeywordIndex` → 调 `/embeddings` 写入 `embeddings` 表和 `VectorIndex`。
   - `embeddingSpace.ts` 以 `profileId + model` 计算 `spaceKey`，`embeddingLifecycle.ts` 严格确保绝不混用不同维度或不同模型的历史向量；模型变更后只读关键词索引直至用户点击 **重建全库向量**。
2. **混合召回（`RetrievalService`）**：
   - 关键词路：`KeywordIndex` 使用 `Intl.Segmenter('zh-CN')` 分词并补充 2-gram 与技术单字特征计算 BM25。
   - 向量路：`VectorIndex` 按 `libraryIds` 与 `allowedDocumentIds`（单份简历精确范围）过滤并计算余弦相似度。
   - 融合与双语扩展：使用 **RRF（Reciprocal Rank Fusion）** 合并两路排序；当提问含英文关键词时，通过 `EN_ZH_RETRIEVAL_MAP` 自动追加中文检索词（如 `latency/optimize` → `优化 延迟 耗时 性能`），实现英文问、中文简历查。
3. **多项目焦点与事实隔离**：
   - `projectFocus.ts` 区分个人身份/简历类提问、纯通用技术概念题（不注入无关项目噪声）、单项目匹配、跨项目对比与连续追问继承。
   - `sessionMemory.ts` 维护版本化的 `SessionMemory`：用户手动纠偏（`source.type === 'user'`）优先级高于旧文档；回传历史上下文时，`scrubUnverifiedDraftMetrics` 会自动将旧回答草稿中**未在引用原文出现过的量化指标**替换为 `[未核实指标已隐去]`，切断 AI 复读自身历史幻觉数字的链条。

---

### 4.3 截屏识题与隐身悬浮窗状态机

- **防自截与图片压缩**：
  - `CaptureCoordinator` 在截屏前记录全部可见窗口焦点状态并全部 `hide()`，轮询确认全部不可见后再等待 150ms 启动系统截屏，`finally` 中无条件恢复窗口可见性与原焦点。
  - `screenCapture.ts` 中的 `optimizeCapturedImage` 会把长边大于 `1920px` 的高分屏截图等比缩放，并对超过 `300KB` 的 PNG 自动转为高质量 JPEG（86 / 76 质量两档回退），大幅降低多模态 API 上传耗时与失败率。
- **双形态悬浮窗与滚屏同步（`WindowManager` + `shared/floating.ts`）**：
  - 状态结构 `FloatingState` 独立维护 `cardOpacity`（0.25–1.0）与 `ghostOpacity`（0.05–1.0），切入 `ghost` 模式时自动开启鼠标穿透（`setIgnoreMouseEvents(true, { forward: true })`），配置防抖落盘到 `app_settings`（key: `floating_config`、`floating_bounds`）。
  - 悬浮窗内容渲染后向主进程上报 `window:report-floating-scroll`（当前页、总页数、滚动进度），主进程同步广播到手机端；手机端或电脑快捷键发送 `window:scroll-floating`（支持 `page` 整页翻、`ratio` 镜像滚屏、`code` 直达首个 `[data-code-block="true"]`、`top` / `bottom`）。

---

### 4.4 手机局域网联动协议与防火墙自动化

`src/main/services/lanSyncServer.ts` 在本机监听局域网接口，默认从 `52180` 起顺延探测至 `52199`（跳过占用端口），并通过正则自动过滤 VMware / WSL / Docker / Clash / Tailscale 等虚拟网卡，优先选中物理 WLAN 或手机热点地址。

#### 认证与安全机制
- 每次启动或刷新都会生成 6 位随机数字配对码（`pairCode`）及免密扫码 URL（`/?pair=<code>`）。
- 配对校验使用 `crypto.timingSafeEqual`，同一客户端 IP 连续输错 5 次锁定 60 秒。
- 配对成功后下发随机 32 字节 `HttpOnly; SameSite=Lax` Cookie（`sb_lan_sid`），同时在线会话上限 32 个；主进程可通过 `lan:disconnect-all` 或 `lan:regenerate` 立即踢出全部手机并推送 `lan:kicked` 事件。

#### HTTP REST & SSE 接口契约

| 方法与路径 | 鉴权 | 说明 |
|---|---|---|
| `GET /` / `GET /mobile.html` | 公开（带 `?pair=` 自动签发 Cookie 并 302 跳转清理 URL） | 提供手机端 SPA 静态资源（开发模式下自动代理至 Vite Dev Server） |
| `GET /api/auth/status` | 公开 | 查询当前 Cookie 是否已配对及 `allowControl` 状态 |
| `POST /api/auth/pair` | 公开 | 提交 `{ code }` 完成 6 位配对码认证 |
| `POST /api/auth/logout` | Cookie | 注销当前手机会话 |
| `GET /api/snapshot` | Cookie | 拉取全量快照（会话列表、当前轮次、最近 200 条字幕、记忆、音频/截屏状态、悬浮窗状态） |
| `GET /api/events` | Cookie | 建立 SSE 长连接，接收主进程 `FORWARDED_CHANNELS` 实时增量广播与心跳保活 |
| `GET /api/citations/:chunkId/neighbors` | Cookie | 查询指定引用分片的前后邻近原文上下文 |
| `GET /api/images/:id` | Cookie | 读取当前会话截图附件原图用于手机端 Lightbox 预览 |
| `POST /api/actions/session/select` | Cookie + `allowControl` | 切换当前面试会话 |
| `POST /api/actions/session/language` | Cookie + `allowControl` | 切换并双向同步当前会话编程语言 |
| `POST /api/actions/chat/ask` | Cookie + `allowControl` | 远程提交新问题或触发快捷操作（`shorten` / `explain` / `retry` / `deep_retry`） |
| `POST /api/actions/chat/cancel` | Cookie + `allowControl` | 中止当前流式回答 |
| `POST /api/actions/screen/capture` | Cookie + `allowControl` | 触发电脑全屏或选区截屏识题 |
| `POST /api/actions/audio/control` | Cookie + `allowControl` | 遥控收音（`toggle` / `stop` / `self` / `auto` / `immediate`） |
| `POST /api/actions/memory/update` / `reset` | Cookie + `allowControl` | 带乐观锁版本号（`expectedRevision`）更新或重置会话记忆 |
| `POST /api/actions/floating/config` / `reset` / `scroll` | Cookie + `allowControl` | 实时调整电脑悬浮窗隐身样式、恢复默认或远程翻页/镜像滚屏 |

#### Windows 防火墙自动化（`lanFirewall.ts`）
- 无提权静默探测：通过 PowerShell 查询是否存在放行 `ShaBiMianShi-LanSync`（TCP `52180-52199`，`Private + Public`）或当前可执行文件的入站规则。
- 一键放行：仅在规则缺失时由用户点击触发一次 UAC 提权执行 `New-NetFirewallRule`，一次生效后续永久免配。

---

### 4.5 数据持久化、密钥库与升级热备

#### SQLite 核心表（`app_data.db`，WAL 模式，`user_version = 2`）

| 表名 | 职责 |
|---|---|
| `libraries` | 知识库元数据与文档计数 |
| `documents` | 文档哈希（SHA-256）、状态（`ready`/`keyword_only`/`failed` 等）、OCR 标记与本地副本路径 |
| `document_library_links` | 文档与知识库多对多关联表 |
| `chunks` | 文档切块文本、章节路径（`section_path`）、页码与原文字符起止偏移 |
| `embeddings` | 分片向量 `BLOB`、维度、`profile_id` 与 `model` |
| `provider_profiles` | 模型服务配置（Base URL、各角色模型标识、超时毫秒数） |
| `sessions` | 面试会话、`library_ids_json`、策略/风格与 `metadata_json`（目标岗位、JD、单份文档范围、编程语言、思考模式等） |
| `turns` | 问答轮次、状态、流式正文、耗时诊断与 `metadata_json` |
| `answer_citations` | 每轮回答的引用快照、验证标记（`is_verified`）与原文片段 |
| `app_settings` | 全局键值设置（如 `floating_config`、`floating_bounds`、当前选中会话、各角色激活配置等） |

#### 密钥安全存储（`KeyVault` → `vault.enc`）
- 优先调用 Electron `safeStorage` 加密（落盘带 `SS:` 头，底层对应 macOS Keychain / Windows DPAPI）；在无桌面密钥环环境（如纯 Node 单测）自动回退 PBKDF2 + AES-256-GCM。
- 写入使用 `wx`（0600 权限）临时文件 + `fsync` + 原子重命名（Windows 含 `EPERM/EBUSY` 退避重试），并校验磁盘 SHA-256 摘要防止多进程覆写。
- 当跨机器或更换系统账户导致无法解密时进入 `locked` 态并**严格禁止静默覆盖原文件**，由用户主动点击界面“备份并重置密钥库”生成 `.locked.<ts>.bak` 备份后再重置。

#### 自动升级热备（`dataBackup.ts`）
每次按新 `buildId` 启动且存在已有数据时，自动在 `<userData>/repair-backups/<buildId>/` 下使用 `better-sqlite3` 在线热备 API 备份 `app_data.db` 并复制 `vault.enc`，同时写入带 SHA-256 校验和的 `manifest.json`。

---

## 5. 本地开发、Mock 调试与环境变量

### 环境要求
- **Node.js 22+** 与 `npm`
- **macOS**：编译 `native/SystemAudio.swift` 需要安装 Xcode Command Line Tools（`xcode-select --install`）。
- **Windows 10 / 11**：**无需安装 Visual Studio C++ 工具链**（`better-sqlite3` 直接使用预编译 N-API 二进制，`native/SystemAudio.cs` 由脚本调用 Windows 自带 `.NET Framework csc.exe` 自动编译）。

### 常用开发命令

```sh
git clone https://github.com/xiaobendaoke/ShaBiMianShi.git
cd ShaBiMianShi
npm ci

npm run dev          # 生成图标与原生系统音频组件，启动 Vite + Electron 热开发模式
npm run build        # 生成图标/音频组件 + tsc 类型检查 + Vite 全量构建（输出至 dist/）
```

### 离线 Mock Server 调试技巧
在「模型与 API」顶部开启 **离线模拟服务**（`src/main/services/mockServer.ts`，监听 `http://127.0.0.1:52140/v1`），即可在零费用、无外网的情况下完整联调：
- `/v1/chat/completions`（流式 SSE 与识图模拟）
- `/v1/embeddings`（确定性 1536 维向量生成）
- 单元测试中还支持 `setSimulate429(true)`、`setSimulateTimeout(true)`、`setSplitMultibyteUtf8(true)` 验证限流、超时与 UTF-8 多字节跨块分片健壮性。

### 调试与隔离环境变量

| 环境变量 | 作用 |
|---|---|
| `SHABIMIANSHI_TEST_DATA_DIR` | 指定独立隔离的 `userData` 目录，QA 或调试时绝不污染本机真实数据库与密钥库 |
| `SHABIMIANSHI_BUILD_ID` | 构建时手动固定 `BUILD_ID` |
| `SHABIMIANSHI_RESOURCE_DIR` | 覆盖原生资源与探测夹具查找根目录 |
| `SHABIMIANSHI_TEST_LEGACY_AUDIO=1` | 强制禁用原生系统音频助手，用于回归测试 WebAudio 回退路径 |
| `VITE_DEV_SERVER_URL` | 开发模式下由 `vite-plugin-electron` 自动注入，供主窗、悬浮窗与 `LanSyncServer` 代理热更新页面 |

---

## 6. 测试矩阵与质量门禁

项目内置完善的分层自动化测试（无需人工点击即可覆盖核心服务与回归路径）：

| 命令 | 覆盖范围 |
|---|---|
| `npm test` | 核心单元测试与基础链路回归（`test/runAllTests.ts`） |
| `npm run test:lan` | 手机局域网联动认证、防爆破锁、SSE 广播、双向遥控与只读隔离（`test/lanSync.test.ts`） |
| `npm run test:features` | 新特性综合回归（`test/newFeatures.test.ts`） |
| `npm run test:interview` | 面试完整工作流（听题、追问合并、RAG 召回、流式问答）（`test/interviewWorkflow.test.ts`） |
| `npm run test:repair` | 题单停留/跟随导航、窗口生命周期、升级热备与密钥锁安全、生产回归 |
| `npm run test:production` | 生产环境构建与运行期门禁回归（`test/productionRegression.ts`） |
| `npm run test:all` | 全量回归套（核心 + P1/Round2 + 新特性 + Windows/macOS 发布包校验） |
| `npm run bench` | 大规模知识库切块与混合检索性能基准（`test/scaleBenchmark.ts`） |

单独运行某项专项测试（如口语与初中英语策略、隐身悬浮窗、多项目检索）：

```sh
npx tsx test/spokenAnswer.test.tsx
npx tsx test/floatingStealth.test.tsx
npx tsx test/projectRetrieval.test.ts
npx tsx test/captureAndNetworkResilience.test.ts
```

---

## 7. 本地打包与 GitHub Actions 双端发版

### 本地打包与一键启动

> 打包前请先完整退出正在运行的应用实例，避免 Windows 文件锁或旧主进程残留。

```sh
npm run pack         # 自动按当前系统打包：macOS → release/mac-<arch>/傻逼面试.app；Windows → release/win-unpacked/傻逼面试.exe
npm run pack:win     # 显式构建 Windows 解压版
npm run pack:mac     # 显式构建 macOS .app
npm run release:pkg  # 生成发布归档与 SHA256：macOS → DMG；Windows → 免安装 Portable ZIP
```

本地打包完成后，可直接双击根目录启动器拉起最近一次 `pack` 出的应用（源码有变更时会自动给出重建提醒）：
- **Windows**：`启动傻逼面试.bat`
- **macOS**：`启动傻逼面试.command`

### CI/CD 自动双端发版（`.github/workflows/release.yml`）

推送符合 `v*` 格式的 Git Tag（例如 `git tag v1.0.1 && git push origin v1.0.1`）或在 GitHub Actions 手动触发 `workflow_dispatch`，流水线会自动并行执行：
1. **`build-windows`（`windows-latest`）**：安装依赖 → 运行核心验证测试套（口语、隐身、LAN、检索、发布校验、面试工作流）→ `npm run pack:win` → `npm run zip:win` → 校验 `傻逼面试.exe` 与编译好的 `system-audio.exe` → 上传 Portable ZIP 与 `.sha256`。
2. **`build-macos`（`macos-latest`）**：安装依赖与 Electron 运行时 → `npm run pack:mac` → `npm run dmg` → 上传 Apple Silicon DMG 与 `.sha256`。
3. **`publish-release`**：聚合双端产物与校验和，自动创建或更新对应的 GitHub Release。

---

## 8. 常见二次开发扩展入口

| 需求 | 改动入口 |
|---|---|
| **新增支持的编程语言** | 在 `src/shared/interview.ts` 的 `SUPPORTED_PROGRAMMING_LANGUAGES` 添加语言名，桌面端与手机端下拉框及服务端校验会自动同步生效。 |
| **调整口语、初中英语或四段式代码 Prompt** | 修改 `src/shared/interview.ts` 中的 `answerPolicy` 与 `buildRoleAlignmentPrompt`，并用 `npx tsx test/spokenAnswer.test.tsx` 回归验证。 |
| **新增悬浮窗暗色隐身预设** | 在 `src/shared/floating.ts` 的 `FLOATING_PRESETS` 数组追加条目，电脑端「面试配置」与手机端调参面板均自动渲染。 |
| **新增模型服务商快捷预设** | 修改 `src/renderer/src/components/ModelConfigView.tsx` 中的 `ROLE_METADATA[role].presets`。 |
| **新增文档格式解析器** | 在 `src/main/parsers/` 新增解析模块并在 `src/main/parsers/index.ts` 与文件导入过滤列表注册。 |
| **新增 IPC 与手机端同步能力** | 遵循四处同步原则：① `src/main/index.ts` 注册 `ipcMain.handle`；② `src/preload/index.ts` 暴露方法；③ 如需手机联动，在 `src/main/services/lanSyncServer.ts` 增加 `FORWARDED_CHANNELS` 或 `/api/actions/*` 路由；④ 更新 `src/renderer/src/mobile/api.ts`。 |
