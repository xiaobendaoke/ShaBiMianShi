/**
 * @fileoverview 定义主进程、预加载脚本与渲染层共享的核心数据结构契约，
 * 涵盖知识库文档与分块、向量/关键词检索、模型服务配置、面试会话轮次及语音转写记录。
 */

/** 文档入库与索引流水线的状态机取值。 */
export type DocumentStatus = 'queued' | 'parsing' | 'indexing' | 'ready' | 'keyword_only' | 'failed' | 'cancelled';

/** 知识库集合信息。 */
export interface Library {
  id: string;
  name: string;
  description: string;
  docCount: number;
  createdAt: number;
  updatedAt: number;
}

/** 知识库中的单个文档元数据记录。 */
export interface DocumentRecord {
  id: string;
  fileName: string;
  fileType: 'pdf' | 'docx' | 'md' | 'txt';
  /** 原始文件字节大小。 */
  fileSize: number;
  /** 文件内容的 SHA-256 摘要，用于去重与变更检测。 */
  fileHash: string;
  /** 总页数；非分页格式或尚未解析完成时为 `null`。 */
  pageCount: number | null;
  status: DocumentStatus;
  errorMsg: string | null;
  /** 是否缺少可用文本层而需要 OCR（常见于扫描版 PDF）。 */
  needsOcr: boolean;
  /** 应用数据目录内的持久化存储路径。 */
  storagePath: string;
  createdAt: number;
  updatedAt: number;
  libraryIds: string[];
}

/** 文档切分后的最小检索分块记录。 */
export interface ChunkRecord {
  id: string;
  documentId: string;
  documentVersion: number;
  libraryId: string;
  /** 章节层级路径，例如 `第2章 架构设计 > 2.1 幂等机制`。 */
  sectionPath: string;
  pageStart: number | null;
  pageEnd: number | null;
  /** 分块在所属文档内的顺序索引。 */
  ordinal: number;
  /** 原文文本中的起始字符偏移量（含）。 */
  sourceStart: number;
  /** 原文文本中的结束字符偏移量（不含）。 */
  sourceEnd: number;
  text: string;
  contentHash: string;
  /** 估算的 token 数量，用于控制提示词上下文预算。 */
  tokenEstimate: number;
  createdAt: number;
}

/** 单个分块在特定模型配置下的向量化记录。 */
export interface EmbeddingRecord {
  chunkId: string;
  profileId: string;
  model?: string;
  dimensions: number;
  /** 持久化时为普通数组；内存索引中可能转换为 `Float32Array` 以节省内存。 */
  vector: number[];
  createdAt: number;
}

/** 模型服务承担的能力角色。 */
export type ProviderRole = 'chat' | 'embed' | 'vision' | 'asr';

/** 按能力角色解析后的实际生效模型配置。 */
export interface RoleModelConfig {
  role: ProviderRole;
  name: string;
  baseUrl: string;
  /** 仅标示是否已配置密钥，避免将明文密钥透传到渲染层。 */
  hasKey: boolean;
  model: string;
  /** 单次请求超时时间（毫秒）。 */
  timeoutMs: number;
  /** 对话模型上下文窗口上限（Tokens，仅 `chat` 角色生效，默认 1,000,000）。 */
  contextWindowTokens?: number;
  profileId: string;
}

/** 可复用的 OpenAI 兼容模型服务商配置档。 */
export interface ProviderProfile {
  id: string;
  name: string;
  protocol: 'openai';
  baseUrl: string;
  /** 仅标示是否已配置密钥，避免将明文密钥透传到渲染层。 */
  hasKey: boolean;
  modelChat: string;
  modelEmbed: string;
  modelVision: string;
  modelAsr: string;
  /** 单次请求超时时间（毫秒）。 */
  timeoutMs: number;
  isActive: boolean;
  createdAt: number;
}

/** 混合检索（关键词 + 向量）的查询参数。 */
export interface RetrievalQuery {
  query: string;
  /** 限定的知识库 ID 列表；显式传空数组表示检索范围为空，不回退到全库。 */
  libraryIds?: string[];
  topK?: number;
  keywordWeight?: number;
  vectorWeight?: number;
  /** 显式聚焦的文档 ID 列表（如当前追问绑定的具体项目）。 */
  documentIds?: string[];
  /** 允许检索的文档白名单；显式传空数组表示检索范围为空。 */
  allowedDocumentIds?: string[];
  targetRole?: string;
  jobDescription?: string;
  focusSection?: string;
  /** 注入提示词的检索上下文字符预算上限。 */
  maxContextChars?: number;
  intent?: 'project_or_resume' | 'general_tech' | 'chatter';
}

/** 单条混合检索命中分块及各路打分明细。 */
export interface RetrievalResultItem {
  chunkId: string;
  documentId: string;
  fileName: string;
  sectionPath: string;
  pageStart: number | null;
  pageEnd: number | null;
  text: string;
  keywordScore: number;
  keywordRank?: number;
  vectorScore: number;
  vectorRank?: number;
  /** 倒数排名融合（RRF）后的综合排序分。 */
  rrfScore: number;
  caseKey?: string;
}

/** 一次检索请求的结果汇总。 */
export interface RetrievalResult {
  query: string;
  items: RetrievalResultItem[];
  totalCandidates: number;
  latencyMs: number;
  /** 因预算限制或去重策略被裁剪掉的候选说明。 */
  omitted?: string[];
}

/** 回答依据策略：`experience_first` 优先贴合经历，`docs_only` 仅限资料原文。 */
export type AnsweringStrategy = 'experience_first' | 'docs_and_general' | 'docs_only';

/** 回答篇幅与结构风格。 */
export type PromptStyle = 'standard' | 'concise' | 'detailed' | 'algorithm' | 'system_design';

/** 用户可选的思考深度模式；`auto` 由运行时路由决策。 */
export type ThinkingMode = 'auto' | 'fast' | 'deep';

/** 解析后的实际思考模式（不包含 `auto`）。 */
export type ResolvedThinkingMode = Exclude<ThinkingMode, 'auto'>;

/** 思考模式路由结果及其决策来源。 */
export interface ThinkingDecision {
  mode: ResolvedThinkingMode;
  source: 'manual' | 'model' | 'completion' | 'action' | 'fallback';
}

/** 一场面试会话的持久化配置与上下文元数据。 */
export interface SessionRecord {
  id: string;
  title: string;
  libraryIds: string[];
  documentIds?: string[];
  targetRole?: string;
  strategy: AnsweringStrategy;
  promptStyle: PromptStyle;
  thinkingMode?: ThinkingMode;
  language?: string;
  summary?: string;
  /** 用户已确认或补充的个人项目事实摘要。 */
  projectFacts?: string;
  jobDescription?: string;
  createdAt: number;
  updatedAt: number;
}

/** 单轮模型调用的 Token 消耗与前缀缓存/增量复用统计。 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 命中模型服务端前缀缓存（Prompt Cache）的输入 Token 数。 */
  cachedTokens?: number;
  /** 本轮因前文已注入而跳过重传的参考资料分片数量。 */
  savedChunkCount?: number;
  /** 本轮因去重跳过重传而节省的参考资料字符数。 */
  savedChars?: number;
  /** 若本轮前触发了上下文压缩，记录被折叠的历史轮次数。 */
  compactedTurns?: number;
  /** 是否跳过后台 `extractMemory` 冗余调用。 */
  memorySkipped?: boolean;
}

/** 会话中的单轮问答记录，包含检索快照、耗时拆解与引用核验结果。 */
export interface TurnRecord {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  question: string;
  answer: string;
  status: 'queued' | 'streaming' | 'completed' | 'cancelled' | 'error';
  options?: AnswerOptions;
  /** 历史列表中用于概括本轮主题的短标题（常见于截图题）。 */
  topic?: string;
  answerPolicyVersion?: number;
  retrieval?: {documentIds:string[];contextDocumentIds?:string[];name:string;reason:string;anchor:string;caseSection?:string;rewrittenQuestion?:string;searchQuery?:string;intent?:string;omitted:string[];items:{fileName:string;sectionPath:string;chunkId:string;chars:number}[]};
  error?: string;
  /** 本轮各阶段耗时（毫秒）、Token 用量与路由调试信息。 */
  timings?: {startedAt: number; firstTokenMs?: number; totalMs?: number; queuedMs?: number;
    completionMs?: number; retrievalMs?: number; modelRequestedAt?: number; responseMs?: number; firstContentMs?: number; streaming?: boolean; attempts?: number;
    thinking?: ThinkingDecision; routingMs?: number; reasoningEffort?: 'low' | 'high';
    speechToSubmitMs?: number; speechToFirstTokenMs?: number;
    usage?: TokenUsage};
  citations: CitationSnapshot[];
  /** 检测出在参考资料中无依据的数字，用于防幻觉提示。 */
  hallucinatedNumbers?: number[];
  citationWarning?: string;
  createdAt: number;
}

/** 生成回答时冻结的资料引用快照，避免原文档变更后无法追溯。 */
export interface CitationSnapshot {
  id: string;
  /** 面向展示的 1 起始引用序号，例如 `1` 对应 `[资料1]`。 */
  citationIndex: number;
  chunkId: string;
  documentId: string;
  documentVersion?: number;
  fileName: string;
  page: number | null;
  sectionPath: string;
  snippet: string;
  fullText?: string;
  /** 原文档被删除时置为 `true`，但保留快照供历史回看。 */
  sourceDeleted?: boolean;
  /** 该引用是否确实被最终回答正文所采信。 */
  isVerified?: boolean;
}

/** 附带给视觉/多模态模型的图片载荷。 */
export interface ImageAttachment { id: string; base64: string; mimeType: string; width?: number; height?: number; }

/** 单次提问的覆盖参数。 */
export interface AnswerOptions {
  images?: ImageAttachment[];
  /** 是否仅依据图片内容作答，跳过知识库检索。 */
  imageOnly?: boolean;
  language?: string;
  action?: 'answer' | 'shorten' | 'explain' | 'debug' | 'extract';
  deepThinking?: boolean;
  thinkingMode?: ThinkingMode;
  /** 语音提问触发时的端点时间戳，用于计算从停口到首字的端到端延迟。 */
  audioTiming?: {voiceEndedAt: number; submittedAt: number};
  targetRole?: string;
  jobDescription?: string;
}

/** 音频采集来源：系统回环音频或麦克风。 */
export type AudioSource = 'system' | 'microphone';

/** 单条实时语音转写记录。 */
export interface TranscriptRecord {
  id: string; sessionId: string; captureId: string; sequence: number; source: AudioSource;
  text: string; status: 'pending' | 'completed' | 'error'; error?: string;
  createdAt: number; latencyMs?: number;
  queuedMs?: number; completedAt?: number; audioMs?: number;
  /** 命中语气词、幻觉或无意义片段而被过滤时置为 `true`。 */
  ignored?: boolean;
}

/** 会话级记忆中的单条事实或待核实条目。 */
export interface MemoryEntry {
  id:string; project:string; topic?:string; kind:'fact'|'working'|'uncertain'; text:string;
  source:{type:'document'|'user'|'assistant';id:string;quote?:string;documentIds?:string[]};
  /** 是否已由用户显式确认；未确认内容不得当作个人铁证。 */
  confirmed:boolean; updatedAt:number;
}

/** 绑定到单个会话的记忆状态快照。 */
export interface SessionMemory {
  sessionId:string;
  /** 乐观并发控制版本号，每次写入递增。 */
  revision:number;
  currentProject:string;
  /** 用户手动指定过项目焦点时置为 `true`，防止自动切换覆盖。 */
  projectSetByUser?:boolean;
  entries:MemoryEntry[];
  updatedAt:number;
}
