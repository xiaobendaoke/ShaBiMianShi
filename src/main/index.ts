/** @fileoverview Electron 主进程入口，负责应用生命周期、服务编排、问答流水线与 IPC 接口注册。 */

import {resolveProjectFocus,caseSection,answeredCase,isIdentityOrResumeQuery,isResumeDocument,isQuestionBankFileName,isClearStandaloneTechOrCodeQuestion} from './services/projectFocus';
import {memoryContext,recentContext,verifiedMemoryPatch,isUserCorrection,selectedProject,turnContextDocuments,type MemorySource} from './services/sessionMemory';
import {preCorrectAsrText,shouldRunLlmCompletion} from './services/queryCompletion';
import { explicitThinkingDecision, preferredThinkingMode } from './services/thinkingRoute';
import { extractImageTurnTopic, isNonCodingTargetRole, SUPPORTED_PROGRAMMING_LANGUAGES } from '../shared/interview';
import { BUILD_ID, IPC_VERSION, SCHEMA_VERSION } from '../shared/runtime';
import type { FloatingConfig, FloatingConfigPatch, FloatingScrollAction, FloatingScrollMetrics } from '../shared/floating';
import { backupUserData } from './services/dataBackup';
import electron from 'electron';
const { app, BrowserWindow, ipcMain, dialog, globalShortcut } = electron;
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { AppDatabase } from './db/database';
import { KeyVault } from './services/keyVault';
import { KeywordIndex } from './indexing/keywordIndex';
import { VectorIndex } from './indexing/vectorIndex';
import { embeddingSpaceKey } from './indexing/embeddingSpace';
import { restoreEmbeddingIndex, ensureEmbeddingIndex, indexMatchesProvider } from './indexing/embeddingLifecycle';
import { RetrievalService } from './indexing/retrievalService';
import { ProviderService, providerOrigin, sameProviderOrigin, supportsThinkingMode } from './services/providerService';
import { InterviewAgentManager, normalizeContextWindowTokens } from './services/interviewAgent';
import { IngestionQueue } from './services/ingestionQueue';
import { LanSyncServer } from './services/lanSyncServer';
import { createWindowsFirewallController } from './services/lanFirewall';
import { MockAiServer } from './services/mockServer';
import { WindowManager } from './windows/windowManager';
import { AudioSessionService } from './services/audioSession';
import {NativeSystemAudio} from './services/nativeSystemAudio';
import { CaptureCoordinator } from './services/captureCoordinator';
import type { AnswerOptions, AudioSource, ThinkingDecision } from './types';
import { captureScreen } from './services/screenCapture';
import { PRESET_INTERVIEW_BANK_CONTENT } from './resources/presetInterviewBank';
import {
  Library,
  SessionRecord,
  ProviderProfile,
  ProviderRole,
  RoleModelConfig,
  TurnRecord,
  CitationSnapshot,
  RetrievalQuery
} from './types';

// 应用展示名与用户数据目录统一使用“傻逼面试”，避免启动时再显示旧名称。
app.setName('傻逼面试');
if (process.platform === 'win32') {
  app.setAppUserModelId?.('com.shabimianshi.app');
}
app.setPath('userData', path.join(app.getPath('appData'), '傻逼面试'));

// 允许通过环境变量指定隔离数据目录，便于本地 QA 测试而不污染真实用户数据。
if (process.env.SHABIMIANSHI_TEST_DATA_DIR) {
  fs.mkdirSync(process.env.SHABIMIANSHI_TEST_DATA_DIR, { recursive: true });
  app.setPath('userData', process.env.SHABIMIANSHI_TEST_DATA_DIR);
}

function traceBoot(stage:string){if(process.env.SHABIMIANSHI_RUNTIME_REPORT)fs.writeFileSync(process.env.SHABIMIANSHI_RUNTIME_REPORT+'.startup.json',JSON.stringify({stage,buildId:BUILD_ID,pid:process.pid,at:Date.now()}),{mode:0o600});}
traceBoot('requesting-single-instance');
// 强制单实例锁，避免多进程同时写入数据库和加密配置造成损坏。
const gotTheLock = app.requestSingleInstanceLock();
traceBoot(gotTheLock?'waiting-for-app-ready':'old-instance-running');
if (!gotTheLock) {
  dialog.showErrorBox('旧实例仍在运行','请先完整退出正在运行的傻逼面试实例，再打开新版。为保护配置，本次启动不会初始化数据库。');
  app.quit();
}

const interviewAgent = new InterviewAgentManager();
let db: AppDatabase;
let keyVault: KeyVault;
let keywordIndex: KeywordIndex;
let vectorIndex: VectorIndex;
let retrievalService: RetrievalService;
let providerService: ProviderService;
let ingestionQueue: IngestionQueue;
let storageDir = '';
let mockServer: MockAiServer;
let mockRunningFlag = false;
let windowManager: WindowManager;
let audioSession: AudioSessionService;
let captureCoordinator: CaptureCoordinator;
let lanSyncServer: LanSyncServer;

/** 递归扫描目录导入知识库时默认跳过的大型构建产物、依赖或版本控制目录。 */
const IGNORED_IMPORT_DIRS = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  'dist',
  'release',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  'build',
  'out',
  'coverage',
  '.venv',
  'venv'
]);

/**
 * 安全解析 JSON 配置字符串；为空或格式异常时返回兜底值。
 */
function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || parsed === undefined) return fallback;
    if (Array.isArray(fallback)) {
      return Array.isArray(parsed) ? (parsed as unknown as T) : fallback;
    }
    return parsed as T;
  } catch {
    return fallback;
  }
}

/**
 * 判断服务地址是否为本机回环源（127.0.0.1 / localhost / [::1]），用于放行本地免密推理服务。
 */
function isLoopbackOrigin(endpoint?: string): boolean {
  if (!endpoint || !providerOrigin(endpoint)) return false;
  try {
    const hostname = new URL(endpoint.trim()).hostname.toLowerCase();
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
  } catch {
    return false;
  }
}
let floatingConfigPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingFloatingConfigToPersist: FloatingConfig | null = null;
// 立即刷新防抖挂起的悬浮窗配置写入，确保应用退出前配置不丢失。
function flushFloatingConfigPersistence() {
  if (floatingConfigPersistTimer) {
    clearTimeout(floatingConfigPersistTimer);
    floatingConfigPersistTimer = null;
  }
  if (pendingFloatingConfigToPersist && db) {
    try {
      db.setSetting('floating_config', JSON.stringify(pendingFloatingConfigToPersist));
    } catch (err) {
      console.warn('[Floating] failed to persist config:', err);
    }
    pendingFloatingConfigToPersist = null;
  }
}
const nativeSystemAudio=new NativeSystemAudio();
let nativeCapture:{id:string;owner:number;sessionId:string}|undefined;
const nativeAudioEnabled=()=>(process.platform==='darwin'||process.platform==='win32')&&process.env.SHABIMIANSHI_TEST_LEGACY_AUDIO!=='1';
function resolveNativeAudioExecutable(): string {
  const binary = process.platform === 'win32' ? 'resources/system-audio.exe' : 'resources/system-audio';
  const candidates = [
    path.join(app.getAppPath(), binary),
    ...(process.env.SHABIMIANSHI_RESOURCE_DIR ? [path.join(process.env.SHABIMIANSHI_RESOURCE_DIR, binary)] : []),
    path.join(process.cwd(), binary)
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || candidates[0];
}
const memoryJobs=new Map<string,AbortController>();
const pendingQuestions: {sessionId: string; question: string; libraryIds?: string[]; turnId: string; options: AnswerOptions}[] = [];
function imageProfile() {
  return db.getActiveProfile('chat');
}
// 同一会话内串行消费待答队列；截屏进行中时暂停出队，避免视觉上下文冲突。
function drainQuestions() {
  if (isAppQuitting || captureCoordinator?.busy) return;
  for (let i = 0; i < pendingQuestions.length;) {
    const item = pendingQuestions[i];
    if ([...activeTurns.values()].some(t => t.sessionId === item.sessionId)) { i++; continue; }
    pendingQuestions.splice(i, 1);
    try {
      executeAskQuestion(item.sessionId, item.question, item.libraryIds, item.turnId, item.options);
    } catch (error: any) {
      activeTurns.delete(item.turnId);
      try {
        const turn = db.getTurns(item.sessionId).find(t => t.id === item.turnId);
        if (turn) {
          turn.status = 'error';
          turn.error = error.message;
          db.saveTurn(turn);
        }
      } catch (saveErr) {
        console.error('[Queue] 保存异常轮次失败:', saveErr);
      }
      windowManager.broadcast('chat:error', { turnId: item.turnId, sessionId: item.sessionId, error: error.message });
    }
  }
}
function submitQuestion(sessionId: string, rawQuestion: string, libraryIds?: string[], turnId: string = crypto.randomUUID(), options: AnswerOptions = {}) {
  const session = db.getSessions().find(s => s.id === sessionId);
  if (!session) throw new Error('会话不存在');
  options = {...options, thinkingMode: preferredThinkingMode(options, session.thinkingMode)};
  const question = options.audioTiming ? preCorrectAsrText(rawQuestion) : rawQuestion;
  if (!question?.trim()) throw new Error('问题不能为空');
  if (activeTurns.has(turnId) || pendingQuestions.some(q => q.turnId === turnId) || db.getTurns(sessionId).some(t => t.id === turnId)) throw new Error('问题ID已在使用');
  if (pendingQuestions.filter(q => q.sessionId === sessionId).length >= 20) throw new Error('待答问题过多，请先处理队列');
  const images = options.images || [];
  if (images.length > 8 || images.reduce((n, x) => n + x.base64.length, 0) > 32 * 1024 * 1024 || images.some(x => !['image/png', 'image/jpeg', 'image/webp'].includes(x.mimeType))) throw new Error('图片过多或过大，请分批提交（最多8张）');
  db.saveTurn({id: turnId, sessionId, role: 'assistant', question, answer: '', status: 'queued', citations: [], createdAt: Date.now(), options});
  pendingQuestions.push({sessionId, question, libraryIds, turnId, options});
  windowManager.broadcast('chat:queued', {sessionId, turnId});
  drainQuestions(); return turnId;
}

// 语音续说命中已有轮次时中止旧生成并插队重跑，避免同一提问产生重复回答。
function supersedeQuestion(sessionId: string, fragment: string, continuation: {turnId: string; mergedQuestion: string}, options: AnswerOptions): string {
  const { turnId, mergedQuestion } = continuation;
  const existing = db.getTurns(sessionId).find(t => t.id === turnId);
  if (!existing || existing.status === 'cancelled' || existing.status === 'error') {
    return submitQuestion(sessionId, fragment, undefined, undefined, options);
  }
  options = {...options, thinkingMode: existing.options?.thinkingMode};
  const question = preCorrectAsrText(mergedQuestion);
  const queued = pendingQuestions.find(q => q.turnId === turnId && q.sessionId === sessionId);
  if (queued) {
    queued.question = question;
    queued.options = options;
    db.saveTurn({...existing, question, answer: '', status: 'queued', error: undefined, options});
    windowManager.broadcast('chat:queued', {sessionId, turnId});
    drainQuestions();
    return turnId;
  }
  const active = activeTurns.get(turnId);
  if (active && active.sessionId === sessionId) {
    active.supersede();
  } else if (existing.status === 'completed') {
    // 若该轮次已完结，尝试精准弹出位于历史末尾的该轮次以保留前缀缓存；
    // 若其后已有新轮次，则改为新建轮次追问，防止破坏既有历史顺序与缓存。
    if (!interviewAgent.popTailTurn(sessionId, turnId)) {
      return submitQuestion(sessionId, question, undefined, undefined, options);
    }
  }
  db.saveTurn({...existing, question, answer: '', status: 'queued', citations: [], error: undefined, hallucinatedNumbers: undefined, citationWarning: undefined, options});
  pendingQuestions.unshift({sessionId, question, turnId, options});
  windowManager.broadcast('chat:queued', {sessionId, turnId});
  drainQuestions();
  return turnId;
}

// 按 turnId 维护独立的 AbortController 映射，消除全局状态取消竞态（P1-06）。
const activeTurns = new Map<string, { controller: AbortController; sessionId: string; turn: TurnRecord; cancel: () => void; supersede: () => void }>();

const DEFAULT_ROLE_DEFAULTS: Record<ProviderRole, { name: string; baseUrl: string; model: string }> = {
  chat: {
    name: '文本对话服务 (Chat)',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat'
  },
  embed: {
    name: '向量嵌入服务 (Embedding)',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'BAAI/bge-m3'
  },
  vision: {
    name: '图片理解服务 (Vision)',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o'
  },
  asr: {
    name: '语音转写服务 (ASR)',
    baseUrl: 'https://api.openai.com/v1',
    model: 'whisper-1'
  }
};

function getOrInitRoleConfigs(db: AppDatabase, keyVault: KeyVault): Record<ProviderRole, RoleModelConfig> {
  const roles: ProviderRole[] = ['chat', 'embed', 'vision', 'asr'];
  const result = {} as Record<ProviderRole, RoleModelConfig>;

  for (const role of roles) {
    let profile = db.getActiveProfile(role);
    if (!profile) {
      const dedicatedId = `role_profile_${role}`;
      const existing = db.getProfiles().find(p => p.id === dedicatedId);
      if (existing) {
        profile = existing;
      } else {
        const d = DEFAULT_ROLE_DEFAULTS[role];
        const newProf: ProviderProfile = {
          id: dedicatedId,
          name: d.name,
          protocol: 'openai',
          baseUrl: d.baseUrl,
          hasKey: false,
          modelChat: role === 'chat' ? d.model : 'gpt-4o',
          modelEmbed: role === 'embed' ? d.model : 'BAAI/bge-m3',
          modelVision: role === 'vision' ? d.model : 'gpt-4o',
          modelAsr: role === 'asr' ? d.model : 'whisper-1',
          timeoutMs: 30000,
          isActive: false,
          createdAt: Date.now()
        };
        db.saveProfile(newProf);
        profile = newProf;
      }
      db.setActiveProviderId(role, profile.id);
    }

    const modelName =
      role === 'chat' ? profile.modelChat :
      role === 'embed' ? profile.modelEmbed :
      role === 'vision' ? profile.modelVision :
      profile.modelAsr;

    const savedContextWindow =
      role === 'chat'
        ? normalizeContextWindowTokens(db.getSetting('chat_context_window'))
        : undefined;

    result[role] = {
      role,
      name: profile.name,
      baseUrl: profile.baseUrl,
      hasKey: keyVault.hasKey(profile.id),
      model: modelName || DEFAULT_ROLE_DEFAULTS[role].model,
      timeoutMs: profile.timeoutMs || 30000,
      ...(savedContextWindow !== undefined ? { contextWindowTokens: savedContextWindow } : {}),
      profileId: profile.id
    };
  }

  return result;
}

function saveRoleConfig(
  db: AppDatabase,
  keyVault: KeyVault,
  vectorIndex: VectorIndex,
  payload: { role: ProviderRole; name?: string; baseUrl: string; model: string; key?: string; timeoutMs?: number; contextWindowTokens?: number }
): Record<ProviderRole, RoleModelConfig> {
  const { role, name, baseUrl, model, key, timeoutMs, contextWindowTokens } = payload;
  const roles: ProviderRole[] = ['chat', 'embed', 'vision', 'asr'];
  const dedicatedId = `role_profile_${role}`;

  const currentProfile = db.getActiveProfile(role);
  let isSharedWithOthers = false;
  if (currentProfile) {
    for (const otherRole of roles) {
      if (otherRole !== role && db.getActiveProviderId(otherRole) === currentProfile.id) {
        isSharedWithOthers = true;
        break;
      }
    }
  }

  const targetProfileId = isSharedWithOthers ? dedicatedId : currentProfile?.id ?? dedicatedId;
  const existing = db.getProfiles().find(p => p.id === targetProfileId);
  const endpoint = baseUrl.trim();
  if (!providerOrigin(endpoint)) throw new Error('请填写有效的 HTTP 或 HTTPS 服务地址');
  const trimmedModel = model.trim();
  if (!trimmedModel) throw new Error('请填写有效的模型名称');
  const rawTimeout = timeoutMs ?? existing?.timeoutMs ?? 30000;
  const safeTimeoutMs = Number.isFinite(Number(rawTimeout))
    ? Math.max(5000, Math.min(300000, Math.round(Number(rawTimeout))))
    : 30000;
  const loopback = isLoopbackOrigin(endpoint);
  const changesOrigin = existing && !sameProviderOrigin(existing.baseUrl, endpoint);
  const sameCurrentOrigin = currentProfile && sameProviderOrigin(currentProfile.baseUrl, endpoint);
  if (currentProfile && !sameCurrentOrigin && keyVault.hasKey(currentProfile.id) && !key?.trim() && !loopback) {
    throw new Error('服务地址已变更，请输入新服务的 API Key 后再保存');
  }
  const shouldClearOldKey = Boolean(changesOrigin || (loopback && !key?.trim() && !sameCurrentOrigin));
  const savedKey = !shouldClearOldKey && keyVault.hasKey(targetProfileId);
  const newKey = key?.trim() || (!savedKey && sameCurrentOrigin && currentProfile.id !== targetProfileId
    ? keyVault.getKey(currentProfile.id) : null);
  const updatedProfile: ProviderProfile = {
    id: targetProfileId,
    name: name || existing?.name || DEFAULT_ROLE_DEFAULTS[role].name,
    protocol: 'openai',
    baseUrl: endpoint,
    hasKey: !!newKey || savedKey,
    modelChat: role === 'chat' ? trimmedModel : (existing?.modelChat || 'gpt-4o'),
    modelEmbed: role === 'embed' ? trimmedModel : (existing?.modelEmbed || 'BAAI/bge-m3'),
    modelVision: role === 'vision' ? trimmedModel : (existing?.modelVision || 'gpt-4o'),
    modelAsr: role === 'asr' ? trimmedModel : (existing?.modelAsr || 'whisper-1'),
    timeoutMs: safeTimeoutMs,
    isActive: existing?.isActive ?? false,
    createdAt: existing?.createdAt || Date.now()
  };

  // 变更服务地址前先删除旧凭证，且仅在新地址落库后再写入新密钥，防止密钥泄露到新域名。
  if (shouldClearOldKey) keyVault.deleteKey(targetProfileId);
  db.saveProfile(updatedProfile);
  if (newKey) keyVault.setKey(targetProfileId, newKey);
  db.setActiveProviderId(role, targetProfileId);
  if (role === 'chat' && contextWindowTokens !== undefined) {
    db.setSetting('chat_context_window', String(normalizeContextWindowTokens(contextWindowTokens)));
  }

  if (role === 'embed') {
    restoreEmbeddingIndex(db, vectorIndex, db.getActiveProfile('embed'));
  }

  return getOrInitRoleConfigs(db, keyVault);
}

function syncRoleConfig(
  db: AppDatabase,
  keyVault: KeyVault,
  vectorIndex: VectorIndex,
  sourceRole: ProviderRole
): Record<ProviderRole, RoleModelConfig> {
  const configs = getOrInitRoleConfigs(db, keyVault);
  const source = configs[sourceRole];
  const sourceKey = keyVault.getKey(source.profileId) || '';

  const roles: ProviderRole[] = ['chat', 'embed', 'asr'];
  const endpoint = source.baseUrl.trim();
  const loopback = isLoopbackOrigin(endpoint);
  // 预检所有目标角色，避免循环中途抛错造成配置半更新脏状态。
  if (!providerOrigin(endpoint)) throw new Error('请填写有效的 HTTP 或 HTTPS 服务地址');
  for (const role of roles) {
    if (role === sourceRole) continue;
    const current = configs[role];
    const currentProfile = db.getActiveProfile(role);
    const sameCurrentOrigin = currentProfile && sameProviderOrigin(currentProfile.baseUrl, endpoint);
    if (currentProfile && !sameCurrentOrigin && keyVault.hasKey(currentProfile.id) && !sourceKey && !loopback) {
      throw new Error('源服务未配置 API Key，无法跨域名覆盖已配置密钥的其他服务');
    }
    if (!current.model?.trim()) {
      throw new Error(`目标服务 [${role}] 缺少有效模型名称`);
    }
  }
  for (const role of roles) {
    if (role === sourceRole) continue;
    const current = configs[role];
    saveRoleConfig(db, keyVault, vectorIndex, {
      role,
      baseUrl: source.baseUrl,
      model: current.model,
      key: sourceKey || undefined,
      timeoutMs: source.timeoutMs
    });
  }

  return getOrInitRoleConfigs(db, keyVault);
}

let startupReady = false;
let isAppQuitting = false;
const startedAt = Date.now();
async function bootstrap() {
  traceBoot('backup-start');
  const userDataDir = app.getPath('userData');
  const dbPath = path.join(userDataDir, 'app_data.db');
  storageDir = path.join(userDataDir, 'documents');

  await backupUserData(userDataDir, BUILD_ID);
  traceBoot('backup-complete');
  db = new AppDatabase(dbPath);
  keyVault = new KeyVault(userDataDir);
  traceBoot('vault-loaded');
  keywordIndex = new KeywordIndex();
  vectorIndex = new VectorIndex();
  windowManager = new WindowManager();
  const savedProtection = db.getSetting('content_protection');
  windowManager.setContentProtection(savedProtection !== 'false');
  const parseStoredJson = (key: string): unknown => {
    const raw = db.getSetting(key);
    return safeJsonParse<unknown>(raw, undefined);
  };
  windowManager.initFloatingPersistence?.(
    {
      config: parseStoredJson('floating_config'),
      bounds: parseStoredJson('floating_bounds')
    },
    {
      onConfig: (config) => {
        pendingFloatingConfigToPersist = config;
        if (floatingConfigPersistTimer) clearTimeout(floatingConfigPersistTimer);
        floatingConfigPersistTimer = setTimeout(() => {
          flushFloatingConfigPersistence();
        }, 400);
      },
      onBounds: (bounds) => {
        try {
          db.setSetting('floating_bounds', JSON.stringify(bounds));
        } catch (err) {
          console.warn('[Floating] failed to persist bounds:', err);
        }
      }
    }
  );
  process.env.SHABIMIANSHI_RESOURCE_DIR ||= app.getAppPath();
  captureCoordinator = new CaptureCoordinator(() => BrowserWindow.getAllWindows(), busy => {windowManager.broadcast('screen:busy', busy); if (!busy) setTimeout(drainQuestions, 0);}, stage=>windowManager.broadcast('screen:stage',{stage,at:Date.now()}));
  audioSession = new AudioSessionService((wav, signal) => {
    const profile = db.getActiveProfile('asr');
    if (!profile) throw new Error('请先配置ASR服务');
    const activeId = db.getSetting('active_session_id');
    const activeRole = activeId ? db.getSessions().find(s => s.id === activeId)?.targetRole : undefined;
    return providerService.transcribeAudio(profile, wav, 'audio/wav', signal, activeRole);
  }, (channel, value) => {
    if(channel==='audio:state'&&!value.running&&nativeCapture?.id===value.captureId){nativeSystemAudio.stop();nativeCapture=undefined;}
    windowManager.broadcast(channel, value);
  }, record => db.saveTranscript(record),
  (sessionId, question, audioTiming, continuation) => {
    try {
      return continuation
        ? supersedeQuestion(sessionId, question, continuation, {audioTiming})
        : submitQuestion(sessionId, question, undefined, undefined, {audioTiming});
    } catch(error: any) {
      windowManager.broadcast('audio:error', {sessionId, error: error.message});
      return undefined;
    }
  }, () => captureCoordinator.busy);
  providerService = new ProviderService(keyVault, profileId => db.getProfiles().find(p => p.id === profileId)?.baseUrl);

  ingestionQueue = new IngestionQueue(db, keywordIndex, vectorIndex, storageDir, providerService);

  // 1. 从数据库已有分片恢复关键词索引并建立多知识库映射（P1-01 & P1-03）。
  const allChunks = db.getAllChunks();
  const docLibMap = db.getDocumentLibraryLinks();
  const chunkDocMap = new Map<string, string[]>();
  for (const link of docLibMap) {
    if (!chunkDocMap.has(link.documentId)) chunkDocMap.set(link.documentId, []);
    chunkDocMap.get(link.documentId)!.push(link.libraryId);
  }

  for (const chunk of allChunks) {
    const libs = chunkDocMap.get(chunk.documentId) || [];
    if (libs.length > 0) {
      keywordIndex.addChunk(chunk, libs, db.getDocument(chunk.documentId)?.fileName);
    }
  }

  restoreEmbeddingIndex(db, vectorIndex, db.getActiveProfile('embed'));

  retrievalService = new RetrievalService(keywordIndex, vectorIndex, {
    getDocument: (id) => db.getDocument(id),
    getNeighborChunk: (chunkId, offset) => {
      const neighbors = db.getNeighborChunks(chunkId, Math.max(0, -offset), Math.max(0, offset));
      const target=db.getChunk(chunkId);
      return neighbors.find(n => n.ordinal === (target?.ordinal ?? -1000)+offset && n.documentVersion===target?.documentVersion) || null;
    }
  });

  // 仅在显式设置环境变量 MOCK_SERVER=true 时才启动本地模拟服务（P1-02）。
  mockServer = new MockAiServer(52140);
  mockRunningFlag = false;
  if (process.env.MOCK_SERVER === 'true') {
    try {
      await mockServer.start();
      mockRunningFlag = true;
      console.log('Mock AI server started on http://127.0.0.1:52140/v1');
    } catch (err) {
      mockRunningFlag = false;
      console.warn('Could not start mock server on default port:', err);
    }
  }

  // 确保首次启动时存在默认知识库并自动导入预置真题。
  const existingLibs = db.getLibraries();
  let defaultLibId = 'default_lib';
  if (existingLibs.length === 0) {
    db.saveLibrary({
      id: defaultLibId,
      name: '默认知识库 (精选大厂真题)',
      description: '内置大厂高并发架构、MySQL、Redis、前端与算法精选题库',
      docCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    });
    try {
      importPresetQuestionBank(defaultLibId);
    } catch (err) {
      console.warn('Failed to auto-import preset question bank:', err);
    }
  } else {
    defaultLibId = existingLibs[0].id;
  }

  // 若数据库尚无任何模型配置，仅注册离线模板但不强制激活。
  const existingProfiles = db.getProfiles();
  if (existingProfiles.length === 0) {
    const templateProfile: ProviderProfile = {
      id: 'mock_local',
      name: '本地离线模拟服务 (测试专用)',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:52140/v1',
      hasKey: false,
      modelChat: 'mock-gpt-4o',
      modelEmbed: 'text-embedding-3-small',
      modelVision: 'mock-gpt-4o',
      modelAsr: 'whisper-1',
      timeoutMs: 30000,
      isActive: false, // 生产环境禁止自动激活模拟服务（P1-02）。
      createdAt: Date.now()
    };
    db.saveProfile(templateProfile);
  }

  // 确保首次启动时存在默认面试会话，并同步写入 active_session_id 供手机端扫码直连。
  const existingSessions = db.getSessions();
  if (existingSessions.length === 0) {
    db.saveSession({
      id: 'session_default',
      title: '日常技术面试辅导',
      libraryIds: [defaultLibId],
      strategy: 'docs_and_general',
      promptStyle: 'standard',
      createdAt: Date.now(),
      updatedAt: Date.now()
    });
    if (!db.getSetting('active_session_id')) {
      db.setSetting('active_session_id', 'session_default');
    }
  }

  // 将知识库入库任务进度与统计事件转发给渲染进程；文档落盘完成时失效会话目录缓存。
  ingestionQueue.on('task-progress', (task) => {
    if (task.status === 'ready' || task.status === 'keyword_only') {
      interviewAgent.invalidateAll();
    }
    windowManager.broadcast('kb:ingestion-progress', task);
  });
  ingestionQueue.on('task-updated', (stats) => {
    windowManager.broadcast('kb:ingestion-stats', stats);
  });

  electron.session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const sources = await Promise.race([
        electron.desktopCapturer.getSources({types: ['screen'], thumbnailSize: {width: 0, height: 0}}),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('获取系统音源超时')),20000);})
      ]);
      if (!sources.length) return callback({});
      callback({video: sources[0], audio: 'loopback'});
    } catch { callback({}); } finally {clearTimeout(timer);}
  });
  app.on('web-contents-created', (_event, contents) => {const owner=contents.id;contents.once('destroyed', () => audioSession.stop(owner));});

  // 兼容正式 ESM 主进程构建与回归测试中的 CJS 打包环境。
  const mainDir = import.meta.url
    ? path.dirname(fileURLToPath(import.meta.url))
    : typeof __dirname === 'string'
      ? __dirname
      : app.getAppPath();
  const rendererStaticDir = [
    path.resolve(mainDir, '../renderer'),
    path.join(app.getAppPath(), 'dist/renderer')
  ].find(dir => fs.existsSync(dir)) || path.resolve(mainDir, '../renderer');

  lanSyncServer = new LanSyncServer(
    {
      getSelectedSessionId: () => db.getSetting('active_session_id') || null,
      getSessions: () => db.getSessions(),
      getTurns: (sessionId) => db.getTurns(sessionId),
      getActiveTurn: (sessionId) => activeTurnSnapshot(sessionId),
      getTranscripts: (sessionId) => db.getTranscripts(sessionId),
      getMemory: (sessionId) => db.getMemory(sessionId),
      getAudioState: () => audioSession.getState(),
      getChunkNeighbors: (chunkId, before, after) => db.getNeighborChunks(chunkId, before ?? 1, after ?? 1),
      isScreenBusy: () => captureCoordinator.busy,
      selectSession: (sessionId) => selectSessionInternal(sessionId),
      updateSessionLanguage: (sessionId, language) => updateSessionLanguageInternal(sessionId, language),
      submitQuestion: (sessionId, question, options) => {
        const session = db.getSessions().find(s => s.id === sessionId);
        return submitQuestion(sessionId, question, session?.libraryIds, undefined, options);
      },
      cancelGeneration: (turnId, sessionId) => cancelGenerationInternal(turnId, sessionId),
      captureAndAsk: (mode, sessionId) => {
        const sid = sessionId || db.getSetting('active_session_id') || undefined;
        const session = sid ? db.getSessions().find(s => s.id === sid) : undefined;
        return handleCaptureAndAsk(mode, sid, session?.libraryIds);
      },
      updateMemory: (sessionId, payload) => updateMemoryInternal(sessionId, payload),
      resetMemory: (sessionId, expectedRevision) => resetMemoryInternal(sessionId, expectedRevision),
      controlAudio: (action, value) => {
        const selectedId = db.getSetting('active_session_id');
        if (!selectedId) {
          return { ok: false, message: '请先选择一个面试会话' };
        }
        const current = audioSession.getState();
        if (action === 'toggle') {
          if (current?.running) {
            const nextPaused = value !== undefined ? value : !current.paused;
            audioSession.controlActive({ paused: nextPaused });
            return { ok: true, message: nextPaused ? '已暂停收音' : '已继续收音' };
          }
          const mainWin = windowManager.getMainWindow();
          if (!mainWin || mainWin.isDestroyed()) {
            return { ok: false, message: '请先打开电脑端主窗口以开启收音' };
          }
          windowManager.broadcast('interview:command', 'listen');
          return { ok: true, message: '已向电脑端发送开启收音指令' };
        }
        if (action === 'stop') {
          if (!current?.running) return { ok: true, message: '收音已处于关闭状态' };
          audioSession.stop();
          return { ok: true, message: '已停止收音' };
        }
        if (!current?.running) {
          return { ok: false, message: '当前未开启语音监听，请先点“收音”' };
        }
        if (action === 'self') {
          const next = value !== undefined ? value : !current.selfSpeaking;
          audioSession.controlActive({ selfSpeaking: next });
          return { ok: true, message: next ? '已切换为“我正在说”' : '已退出“我正在说”' };
        }
        if (action === 'auto') {
          const next = value !== undefined ? value : !current.auto;
          audioSession.controlActive({ auto: next });
          return { ok: true, message: next ? '已开启自动回答' : '已切换为手动触发回答' };
        }
        if (action === 'immediate') {
          audioSession.immediateActive();
          return { ok: true, message: '已触发立即回答' };
        }
        return { ok: false, message: '未知音频操作' };
      },
      getFloatingState: () => windowManager.getFloatingState(),
      updateFloatingConfig: (patch) => windowManager.updateFloatingConfig(patch),
      resetFloatingConfig: () => windowManager.resetFloatingConfig(),
      scrollFloating: (action) => windowManager.scrollFloatingWindow(action),
      onStatusChanged: (status) => {
        windowManager.broadcast('lan:status', status);
      }
    },
    {
      port: 52180,
      staticDir: rendererStaticDir,
      devServerUrl: process.env.VITE_DEV_SERVER_URL || '',
      firewall: createWindowsFirewallController(process.execPath),
      autoEnsureFirewall: process.platform === 'win32'
    }
  );
  windowManager.onBroadcast((channel, args) => {
    lanSyncServer.handleBroadcast(channel, args);
  });

  registerIpc();

  startupReady = true;
  traceBoot('ready');
  if(process.env.SHABIMIANSHI_RUNTIME_REPORT)fs.writeFileSync(process.env.SHABIMIANSHI_RUNTIME_REPORT,JSON.stringify({buildId:BUILD_ID,ipcVersion:IPC_VERSION,pid:process.pid,startedAt,appPath:app.getAppPath(),dataDirectory:userDataDir,schemaVersion:db.getSchemaVersion(),keyHealth:keyVault.getHealth()}),{mode:0o600});
  windowManager.createMainWindow();

  // 注册全局快捷键。
  try {
    const registerShortcut = (key: string, handler: () => void) => {
      if (!globalShortcut.register(key, handler)) {
        const failed = safeJsonParse<string[]>(db.getSetting('shortcut_failures', '[]'), []);
        db.setSetting('shortcut_failures', JSON.stringify([...new Set([...failed, key])]));
      }
    };
    db.setSetting('shortcut_failures', '[]');
    registerShortcut('CommandOrControl+Shift+Space', () => {
      windowManager.toggleFloatingWindow();
    });
    registerShortcut('CommandOrControl+Shift+P', () => {
      windowManager.toggleClickThrough();
    });
    registerShortcut('CommandOrControl+Shift+S', () => {
      void handleCaptureAndAsk('fullscreen').catch(reportCaptureError);
    });
    registerShortcut('CommandOrControl+Alt+X', () => {
      void handleCaptureAndAsk('interactive').catch(reportCaptureError);
    });
    registerShortcut('CommandOrControl+Shift+G', () => windowManager.broadcast('interview:command', 'listen'));
    registerShortcut('CommandOrControl+Shift+Return', () => windowManager.broadcast('interview:command', 'immediate'));
    registerShortcut('CommandOrControl+Shift+M', () => windowManager.broadcast('interview:command', 'self'));
    registerShortcut('CommandOrControl+Alt+Left', () => windowManager.broadcast('interview:command', 'previous'));
    registerShortcut('CommandOrControl+Alt+Right', () => windowManager.broadcast('interview:command', 'next'));
    registerShortcut('CommandOrControl+Up', () => windowManager.broadcast('interview:command', 'scroll-up'));
    registerShortcut('CommandOrControl+Down', () => windowManager.broadcast('interview:command', 'scroll-down'));

  } catch (err) {
    console.warn('Failed to register global shortcuts:', err);
  }
}

function importPresetQuestionBank(targetLibId?: string): { success: boolean; message: string; docCount: number } {
  const libs = db.getLibraries();
  const libId = targetLibId || libs[0]?.id || 'default_lib';
  const presetsDir = path.join(app.getPath('userData'), 'presets');
  fs.mkdirSync(presetsDir, { recursive: true });
  const presetFile = path.join(presetsDir, '大厂高频技术面试真题与核心考点.md');
  fs.writeFileSync(presetFile, PRESET_INTERVIEW_BANK_CONTENT, 'utf-8');
  ingestionQueue.addFiles([presetFile], libId);
  return { success: true, message: '预置真题库已加入导入队列', docCount: 1 };
}

function executeAskQuestion(
  sessionId: string,
  question: string,
  libraryIds?: string[],
  clientTurnId?: string,
  options: AnswerOptions = {}
): string {
  const session = db.getSessions().find(s => s.id === sessionId);
  if (!session) throw new Error('会话不存在');
  if (typeof question !== 'string' || !question.trim()) throw new Error('问题不能为空');
  const chatProfile = options.images?.length ? imageProfile() : db.getActiveProfile('chat');
  if (!chatProfile) throw new Error('请先配置 Chat 模型服务');
  const embedProfile = db.getActiveProfile('embed');
  const turnId = clientTurnId?.trim() || `turn_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  if (activeTurns.has(turnId)) throw new Error('问题 ID 已在使用');
  const controller = new AbortController();
  const turn: TurnRecord = { id: turnId, sessionId, role: 'assistant', question,
    answer: '', status: 'streaming', citations: [], createdAt: db.getTurns(sessionId).find(t=>t.id===turnId)?.createdAt || Date.now(), options, answerPolicyVersion:2, timings: {startedAt: Date.now()} };
  if(options.audioTiming)turn.timings!.speechToSubmitMs=options.audioTiming.submittedAt-options.audioTiming.voiceEndedAt;
  turn.timings!.queuedMs = turn.timings!.startedAt - turn.createdAt;
  let settled = false;
  const finishError = (error: Error) => {
    if (settled) return;
    settled = true;
    turn.status = controller.signal.aborted ? 'cancelled' : 'error';
    turn.error = error.message;
    turn.timings!.totalMs = Date.now() - turn.timings!.startedAt;
    try {
      if (!isAppQuitting) db.saveTurn(turn);
    } catch (e) {
      console.error('[Chat] 保存失败轮次记录异常:', e);
    } finally {
      activeTurns.delete(turnId);
      if (!isAppQuitting) setTimeout(drainQuestions, 0);
    }
    if (!isAppQuitting) windowManager.broadcast('chat:error', { turnId, sessionId, error: error.message, status: turn.status, timings: turn.timings });
  };
  activeTurns.set(turnId, {
    controller,
    sessionId,
    turn,
    cancel: () => {
      audioSession.forgetAutoSubmit(sessionId, turnId);
      controller.abort(); finishError(new Error('用户取消了生成'));
    },
    supersede: () => {
      if (settled) return;
      settled = true;
      controller.abort();
      activeTurns.delete(turnId);
      memoryJobs.get(sessionId)?.abort();
    }
  });

  const selectedLibraries = libraryIds ?? session.libraryIds;
  const allowedDocumentIds = session.documentIds !== undefined ? session.documentIds : undefined;
  const allowedDocSet = allowedDocumentIds !== undefined ? new Set(allowedDocumentIds) : undefined;
  const getScopedDocuments = () => new Set(db.getDocumentLibraryLinks()
    .filter(link => selectedLibraries.includes(link.libraryId) && (!allowedDocSet || allowedDocSet.has(link.documentId)))
    .map(link => link.documentId));
  let scopedDocumentIds: Set<string>;
  const documentInScope = (id: string) => scopedDocumentIds.has(id);
  const completedInScope = () => db.getTurns(sessionId)
    .filter(t => t.id !== turnId && t.status === 'completed' && turnContextDocuments(t).every(documentInScope))
    // 旧版本回答未记录文档来源，过滤掉其正文避免无溯源的文档记忆污染当前问答。
    .map(t => t.retrieval?.contextDocumentIds ? t : { ...t, answer: '' });
  let completedBefore: TurnRecord[];
  let projects: ReturnType<typeof retrievalService.projects>;
  let previousFocusTurn: TurnRecord | undefined;
  let previousFocus: ReturnType<typeof resolveProjectFocus> | undefined;
  let focus: ReturnType<typeof resolveProjectFocus>;

  try {
    db.saveTurn(turn);
    if (!db.getSetting('active_session_id')) db.setSetting('active_session_id', sessionId);
    windowManager.broadcast('chat:start', { turnId, sessionId, question, createdAt: turn.createdAt, turn });
    windowManager.broadcast('chat:reset', { turnId, sessionId });
    scopedDocumentIds = getScopedDocuments();
    completedBefore = completedInScope();
    projects = retrievalService.projects(selectedLibraries, allowedDocumentIds);
    for (let i = completedBefore.length - 1; i >= Math.max(0, completedBefore.length - 4); i--) {
      const candidate = completedBefore[i];
      let candidateFocus = candidate.retrieval?.documentIds?.length
        ? candidate.retrieval
        : resolveProjectFocus(candidate.question, projects);
      if (!candidateFocus.documentIds.length && candidate.citations?.length && candidate.retrieval?.intent !== 'general_tech') {
        const projCiteCounts = new Map<string, number>();
        for (const c of candidate.citations) {
          const p = projects.find(pr => pr.id === c.documentId && !isResumeDocument(pr) && !isQuestionBankFileName(pr.fileName));
          if (p) projCiteCounts.set(p.id, (projCiteCounts.get(p.id) || 0) + 1);
        }
        const sortedProj = [...projCiteCounts.entries()].sort((a, b) => b[1] - a[1]);
        const totalProjCites = sortedProj.reduce((s, [, n]) => s + n, 0);
        if (sortedProj.length === 1 || (sortedProj.length > 1 && sortedProj[0][1] / totalProjCites >= 0.75)) {
          const dom = projects.find(pr => pr.id === sortedProj[0][0])!;
          candidateFocus = { documentIds: [dom.id], name: dom.fileName.replace(/\.[^.]+$/, ''), reason: '上一轮检索命中项目', anchor: candidate.question };
        }
      }
      if (candidateFocus.documentIds.length > 0) {
        previousFocusTurn = candidate;
        previousFocus = candidateFocus;
        break;
      }
    }
    focus = resolveProjectFocus(question, projects, previousFocus);
  } catch (initError) {
    finishError(initError instanceof Error ? initError : new Error(String(initError)));
    return turnId;
  }

  // 先同步返回 turnId 以确认受理，再在后台执行可取消的补全、检索与流式生成。
  void (async () => {
    try {
      let effectiveQuestion = question;
      let searchQuery = focus.reason === '连续追问继承上一题项目'
        ? `${focus.anchor}\n本次追问：${question}`
        : question;
      let intent: 'project_or_resume' | 'general_tech' | 'chatter' =
        !isIdentityOrResumeQuery(question) && isClearStandaloneTechOrCodeQuestion(question)
          ? 'general_tech'
          : 'project_or_resume';
      const completionDocuments = new Set<string>();
      const chatHasAuth = keyVault.hasKey(chatProfile.id) || isLoopbackOrigin(chatProfile.baseUrl);
      const useCompletion = shouldRunLlmCompletion({
        question,
        options,
        hasLibraries: selectedLibraries.length > 0,
        historyCount: completedBefore.length,
        focusReason: focus.reason
      }) && chatHasAuth;
      const canSetThinking = supportsThinkingMode(chatProfile);
      let thinking = canSetThinking ? explicitThinkingDecision(preferredThinkingMode(options, session.thinkingMode), options, question, focus.reason) : undefined;
      const classifyThinking = canSetThinking && !thinking;
      let routing: Promise<ThinkingDecision | undefined> | undefined;
      if (classifyThinking && !useCompletion) {
        const routeStart = Date.now();
        routing = providerService.classifyThinking(chatProfile, question, completedBefore.slice(-2).map(t => ({
          question: t.question.slice(0, 260),
          answerSummary: t.answer.slice(0, 220)
        })), controller.signal).then((mode): ThinkingDecision | undefined => mode ? {mode, source:'model'} : undefined)
          .catch(() => undefined)
          .finally(() => {turn.timings!.routingMs = Date.now() - routeStart;});
      }

      ensureEmbeddingIndex(db, vectorIndex, embedProfile);
      const embedHasAuth = !!(embedProfile && (keyVault.hasKey(embedProfile.id) || isLoopbackOrigin(embedProfile.baseUrl)));
      const canEmbed = !!(embedProfile && selectedLibraries.length && !options.images?.length &&
        vectorIndex.size && indexMatchesProvider(vectorIndex, embedProfile) && embedHasAuth);
      let optimisticEmbedQuery: string | undefined;
      let optimisticEmbedController: AbortController | undefined;
      let optimisticEmbedPromise: Promise<number[] | undefined> | undefined;

      if (useCompletion) {
        const compStart = Date.now();
        if (options.audioTiming && canEmbed) {
          optimisticEmbedQuery = `${previousFocus?.name && !previousFocus.name.includes(' / ') ? previousFocus.name + ' ' : ''}${question}`.trim();
          optimisticEmbedController = new AbortController();
          const prefetchDeadline = AbortSignal.timeout(Math.min(embedProfile!.timeoutMs || 30000, 3000));
          optimisticEmbedPromise = providerService.generateEmbeddings(embedProfile!, [optimisticEmbedQuery], undefined,
            AbortSignal.any([controller.signal, optimisticEmbedController.signal, prefetchDeadline])).then(v => v[0]).catch(() => undefined);
        }
        try {
          const docCatalog = projects.map(p => {
            const docRec = db.getDocument(p.id);
            const kind: 'md' | 'pdf' | 'other' = docRec?.fileType === 'md' || /\.md$/i.test(p.fileName)
              ? 'md'
              : docRec?.fileType === 'pdf' || /\.pdf$/i.test(p.fileName)
                ? 'pdf'
                : 'other';
            return { id: p.id, fileName: p.fileName, kind, title: p.headings?.[0] };
          });
          const comp = await providerService.completeQuery(chatProfile, {
            question,
            fromAudio: !!options.audioTiming,
            classifyThinking,
            targetRole: session.targetRole,
            jobDescription: session.jobDescription,
            activeProject: previousFocus?.name && !previousFocus.name.includes(' / ') ? previousFocus.name : undefined,
            documents: docCatalog,
            recentTurns: completedBefore.slice(-4).map(t => ({
              question: t.question,
              answerSummary: t.answer.slice(0, 220),
              project: t.retrieval?.name && !t.retrieval.name.includes(' / ') ? t.retrieval.name : undefined
            }))
          }, controller.signal);
          turn.timings!.completionMs = Date.now() - compStart;
          if (classifyThinking && comp.thinkingMode) thinking = {mode:comp.thinkingMode, source:'completion'};
          const rewritten = comp.rewrittenQuestion || question;
          const effectiveIdentity = isIdentityOrResumeQuery(question) || isIdentityOrResumeQuery(rewritten);
          intent = effectiveIdentity ? 'project_or_resume' : comp.intent;
          for (const docId of comp.targetDocIds) completionDocuments.add(docId);
          if (options.audioTiming) {
            effectiveQuestion = rewritten;
          }
          const focusProbeQuestion = options.audioTiming ? effectiveQuestion : rewritten;
          searchQuery = options.audioTiming ? comp.searchQuery || effectiveQuestion : `${question}\n${comp.searchQuery}`;
          if (focusProbeQuestion !== question && !effectiveIdentity) {
            const explicitFromRewrite = resolveProjectFocus(focusProbeQuestion, projects, previousFocus);
            if (explicitFromRewrite.reason === '本题项目标识匹配' || explicitFromRewrite.reason === '跨项目问题，分别使用各项目资料') {
              focus = explicitFromRewrite;
            }
          }
          const lockedExplicit = focus.reason === '本题项目标识匹配' || focus.reason === '跨项目问题，分别使用各项目资料';
          if (intent === 'general_tech' || intent === 'chatter') {
            if (!lockedExplicit) {
              focus = { documentIds: [], name: '', reason: intent === 'chatter' ? '日常寒暄试音，跳过检索' : '通用技术概念题，开放核对', anchor: effectiveQuestion };
            }
          } else if (effectiveIdentity && !lockedExplicit) {
            focus = { documentIds: [], name: '', reason: '个人身份与简历背景提问，优先检索简历', anchor: effectiveQuestion };
          } else if (comp.targetDocIds.length > 0 && !lockedExplicit) {
            const targetDocs = projects.filter(p => comp.targetDocIds.includes(p.id));
            if (targetDocs.length > 0) {
              const needsResumeAttribution = /公司|实习|哪家|哪段|单位|实验室/.test(focusProbeQuestion);
              const mdOnly = targetDocs.filter(d => /\.md$/i.test(d.fileName));
              const baseChosen = mdOnly.length > 0 ? mdOnly : targetDocs;
              const chosen = needsResumeAttribution
                ? [...new Map([...baseChosen, ...projects.filter(isResumeDocument)].map(d => [d.id, d])).values()]
                : baseChosen;
              focus = {
                documentIds: chosen.map(d => d.id),
                name: baseChosen.map(d => d.fileName.replace(/\.[^.]+$/, '')).join(' / '),
                reason: '上下文补全定位目标文档',
                anchor: effectiveQuestion
              };
            }
          } else if (!focus.documentIds.length) {
            const refocused = resolveProjectFocus(focusProbeQuestion, projects, previousFocus);
            if (refocused.documentIds.length > 0) focus = refocused;
          }
        } catch (err) {
          if (controller.signal.aborted) throw err;
          turn.timings!.completionMs = Date.now() - compStart;
        }
      }
      if (controller.signal.aborted || settled) return;

      const continuing = focus.reason === '连续追问继承上一题项目' || focus.reason === '上下文补全定位目标文档';
      // 仅排除明确指向个人项目/履历的归属词，避免“你讲一下 TCP 三次握手”等口语八股被误判为个人经历题。
      const hasPersonalAttributionCue =
        /(?:你的|你们的|你自己|你负责|你做过|你做的|你参与|我负责|我做过|我参与|我的项目|我们的项目|简历|项目|实习|\b(?:your\s+(?:project|projects|resume|cv|internship|role|company)|yourself|resume|project|projects|internship)\b)/i.test(
          effectiveQuestion
        );
      const isPureGeneralQuestion =
        session.strategy !== 'docs_only' &&
        (intent === 'general_tech' || focus.reason === '通用概念题，不继承项目范围') &&
        focus.documentIds.length === 0 &&
        !hasPersonalAttributionCue;
      // 通用技术八股题与个人项目/简历严格隔离：
      // 若库中存在非空真题/八股类文档则仅在题库文档内轻量检索；否则直接跳过 RAG，绝不误召回个人项目文档。
      const presetBankDocs = isPureGeneralQuestion
        ? projects.filter(p => isQuestionBankFileName(p.fileName))
        : [];
      const pureGeneralTech = isPureGeneralQuestion && presetBankDocs.length === 0;
      const effectiveAllowedDocIds =
        isPureGeneralQuestion && presetBankDocs.length > 0
          ? presetBankDocs.map(p => p.id)
          : allowedDocumentIds;
      const shouldRetrieve =
        selectedLibraries.length > 0 &&
        (effectiveAllowedDocIds === undefined || effectiveAllowedDocIds.length > 0) &&
        !options.images?.length &&
        intent !== 'chatter' &&
        !pureGeneralTech;
      const targetLibraries = shouldRetrieve ? selectedLibraries : [];

      let qVec: number[] | undefined;
      if (embedProfile && targetLibraries.length && vectorIndex.size &&
        indexMatchesProvider(vectorIndex, embedProfile) && embedHasAuth) {
        try {
          const normalizedSearch = searchQuery.trim();
          const canReusePrefetch = Boolean(
            optimisticEmbedPromise &&
              optimisticEmbedQuery &&
              (normalizedSearch === optimisticEmbedQuery ||
                (effectiveQuestion === question &&
                  normalizedSearch === question.trim() &&
                  focus.name === (previousFocus?.name || '')))
          );
          if (!canReusePrefetch) {
            optimisticEmbedController?.abort();
          }
          const candidateVec = canReusePrefetch ? await optimisticEmbedPromise : undefined;
          const vectors = candidateVec
            ? [candidateVec]
            : await providerService.generateEmbeddings(embedProfile, [searchQuery], undefined,
                AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(embedProfile.timeoutMs || 30000, 3000))]));
          const current = db.getActiveProfile('embed');
          if (current && embeddingSpaceKey(current) === embeddingSpaceKey(embedProfile) &&
            indexMatchesProvider(vectorIndex, embedProfile) && vectors[0]?.length === vectorIndex.getProfile()?.dimensions) {
            qVec = vectors[0];
          }
        } catch (error) {
          if (controller.signal.aborted) throw error;
          // 向量检索失败时有意降级为关键词检索，绝不混用其他向量空间。
        }
      } else {
        optimisticEmbedController?.abort();
      }
      if (controller.signal.aborted || settled) return;
      const retrieval = await retrievalService.retrieve({query:searchQuery,libraryIds:targetLibraries,topK:isPureGeneralQuestion?3:8,documentIds:focus.documentIds,
        allowedDocumentIds:effectiveAllowedDocIds,targetRole:session.targetRole,jobDescription:session.jobDescription,intent,
        focusSection:continuing&&!/换个|另一个|其他/.test(effectiveQuestion)?previousFocusTurn?.retrieval?.caseSection:undefined},qVec);
      turn.retrieval={...focus,rewrittenQuestion:effectiveQuestion!==question?effectiveQuestion:undefined,searchQuery,intent,caseSection:retrieval.items.map(i=>caseSection(i.sectionPath)).find(Boolean),omitted:retrieval.omitted||[],items:retrieval.items.map(i=>({chunkId:i.chunkId,fileName:i.fileName,sectionPath:i.sectionPath,chars:i.text.length}))};
      if (controller.signal.aborted || settled) return;
      const candidates: CitationSnapshot[] = retrieval.items.map((item, idx) => ({
        id: `cite_${turnId}_${idx + 1}`, citationIndex: idx + 1, chunkId: item.chunkId,
        documentId: item.documentId, documentVersion: db.getChunk(item.chunkId)?.documentVersion ?? 1,
        fileName: item.fileName, page: item.pageStart, sectionPath: item.sectionPath,
        snippet: item.text.slice(0, 300), fullText: item.text, isVerified: false
      }));
      turn.citations = candidates;
      db.saveTurn(turn);
      scopedDocumentIds = getScopedDocuments();
      const completed = completedInScope();
      let memory=db.getMemory(sessionId);
      // 已删除或重导入的分片不可继续作为项目事实来源。
      memory={...memory,entries:memory.entries.filter(e=>e.source.type!=='document'||!!db.getChunk(e.source.id))};
      const scopedEntries = memory.entries.filter(entry => {
        const source = entry.source;
        if (source.type === 'document') {
          const ch = keywordIndex.getChunk(source.id);
          return keywordIndex.inScope(source.id, selectedLibraries) && (!!ch && documentInScope(ch.documentId));
        }
        if (source.type === 'assistant') return source.documentIds?.every(documentInScope) ?? false;
        return true;
      });
      const projectInScope = memory.projectSetByUser || scopedEntries.some(entry => entry.project === memory.currentProject) ||
        projects.some(doc => documentInScope(doc.id) && doc.fileName.replace(/\.[^.]+$/, '') === memory.currentProject);
      const scopedMemory = {...memory, entries: scopedEntries, currentProject: projectInScope ? memory.currentProject : ''};
      const singleFocusName = focus.documentIds.length === 1 ? focus.name : '';
      const project = singleFocusName || (intent === 'general_tech' ? '' : selectedProject(scopedMemory, effectiveQuestion));
      // 用户手动锁定项目焦点后，遇到未显式切换到另一具体项目文档的通用技术提问时保留原焦点不清空。
      const keepUserLockedProject = Boolean(memory.projectSetByUser && !singleFocusName);
      if (!keepUserLockedProject && (project || intent === 'general_tech') && project !== memory.currentProject && !project.includes(' / ')) {
        memory = db.updateMemory({ ...memory, currentProject: project, projectSetByUser: false }, memory.revision);
        windowManager.broadcast('memory:changed', memory);
      }
      scopedMemory.currentProject = project;
      if(isUserCorrection(question)) {
        const entry={id:crypto.randomUUID(),project:project||'未归类',kind:'fact' as const,text:question,source:{type:'user' as const,id:turnId,quote:question},confirmed:true,updatedAt:Date.now()};
        memory=db.updateMemory({...memory,entries:[...memory.entries,entry]},memory.revision);
        scopedEntries.push(entry);
        windowManager.broadcast('memory:changed',memory);
      }
      const memoryRevision=memory.revision;
      const recentChronological = completed.slice(-3);
      const scopedTurns = focus.documentIds.length
        ? completed.filter(t => t.retrieval?.documentIds.some(id => focus.documentIds.includes(id)) || t.citations.some(c => focus.documentIds.includes(c.documentId)))
        : completed;
      const mergedTurnMap = new Map<string, TurnRecord>();
      for (const t of [...scopedTurns.slice(-3), ...recentChronological]) mergedTurnMap.set(t.id, t);
      const contextTurns = [...mergedTurnMap.values()].sort((a, b) => a.createdAt - b.createdAt).slice(-4);
      const contextDocumentIds = [...new Set([
        ...focus.documentIds,
        ...completionDocuments,
        ...candidates.map(c => c.documentId),
        ...contextTurns.flatMap(turnContextDocuments),
        ...scopedEntries.flatMap(({source}) => {
          if (source.type === 'document') {
            const chunk = keywordIndex.getChunk(source.id);
            return chunk ? [chunk.documentId] : [];
          }
          return source.documentIds ?? [];
        })
      ])];
      turn.retrieval!.contextDocumentIds = contextDocumentIds;
      const chatContextWindowTokens = normalizeContextWindowTokens(db.getSetting('chat_context_window'));
      const agentPrompt = options.action !== 'extract'
        ? interviewAgent.buildTurnPrompt({
            session,
            question: effectiveQuestion,
            rawQuestion: question,
            style: session.promptStyle,
            options,
            focusReason: focus.reason,
            focusDocumentIds: focus.documentIds,
            singleFocusName: singleFocusName || undefined,
            documents: projects.map(p => ({ id: p.id, fileName: p.fileName, title: p.headings?.[0] })),
            scopedDocumentIds,
            completedTurns: completed,
            scopedMemory,
            contextWindowTokens: chatContextWindowTokens,
            persistDocsInHistory: !isPureGeneralQuestion,
            chunks: retrieval.items.map((item, idx) => ({
              chunkId: item.chunkId,
              documentId: item.documentId,
              citationIndex: idx + 1,
              fileName: item.fileName,
              sectionPath: item.sectionPath,
              text: item.text
            }))
          })
        : undefined;
      if (agentPrompt && (agentPrompt.savedChunkCount > 0 || agentPrompt.compactedTurns > 0)) {
        turn.timings!.usage = {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          ...(agentPrompt.savedChunkCount > 0 ? { savedChunkCount: agentPrompt.savedChunkCount, savedChars: agentPrompt.savedChars } : {}),
          ...(agentPrompt.compactedTurns > 0 ? { compactedTurns: agentPrompt.compactedTurns } : {})
        };
      }
      const rewriteNote = effectiveQuestion !== question ? `\n面试官语音原句：${question}\n上下文补全后语义：${effectiveQuestion}` : '';
      const roleLine = `\n本场目标岗位：${session.targetRole?.trim() || '未指定'}\n职位描述(JD)：${session.jobDescription?.trim() || '未提供'}`;
      const history=[{role:'system',content:`检索范围判断：${focus.reason}。若只给了平台名且存在多个不同项目，请先用一句话澄清具体项目；跨项目比较时分别说明，禁止拼成一个人的同一次实施。${rewriteNote}\n`+memoryContext(scopedMemory,effectiveQuestion,focus.documentIds,singleFocusName||undefined)+`\n用户填写的项目事实：${session.projectFacts||'未提供'}${roleLine}\n近期问答（回答草稿用于保持上下文连贯，具体参数严格以参考资料为准）：${JSON.stringify(recentContext(contextTurns,true))}`}];
      turn.timings!.retrievalMs=Date.now()-turn.timings!.startedAt;
      if (routing) thinking = await routing;
      if (controller.signal.aborted || settled) return;
      if (canSetThinking) turn.timings!.thinking = thinking ?? {mode:'fast', source:'fallback'};
      const decision = turn.timings!.thinking;
      const reasoningEffort = decision?.mode === 'deep' ? (decision.source === 'manual' ? 'high' : 'low') : undefined;
      turn.timings!.reasoningEffort = reasoningEffort;
      turn.timings!.modelRequestedAt=Date.now();
      windowManager.broadcast('chat:progress',{turnId,sessionId,timings:turn.timings});
      await providerService.streamChat(chatProfile, effectiveQuestion, retrieval.items.map((item, idx) => ({
        citationIndex: idx + 1, text: item.text, fileName: item.fileName, sectionPath: item.sectionPath
      })), session.strategy, history, {
        onResponse: value=>{if(settled||controller.signal.aborted)return;Object.assign(turn.timings!,value);windowManager.broadcast('chat:progress',{turnId,sessionId,timings:turn.timings});},
        onFirstContent: elapsedMs => {
          if (settled || controller.signal.aborted) return;
          turn.timings!.firstContentMs = elapsedMs;
          windowManager.broadcast('chat:progress', {turnId, sessionId, timings: turn.timings});
        },
        onUsage: usage => {
          if (controller.signal.aborted) return;
          turn.timings!.usage = { ...(turn.timings!.usage || {}), ...usage };
          windowManager.broadcast('chat:progress', {turnId, sessionId, timings: turn.timings});
        },
        onReset: () => {
          if (settled || controller.signal.aborted) return;
          turn.answer = '';
          turn.timings!.firstTokenMs = undefined;
          turn.timings!.firstContentMs = undefined;
          windowManager.broadcast('chat:reset', {turnId, sessionId});
        },
        onToken: token => {
          if (settled || controller.signal.aborted) return;
          if (turn.timings!.firstTokenMs === undefined) turn.timings!.firstTokenMs = Date.now() - turn.timings!.startedAt;
          if(options.audioTiming&&turn.timings!.speechToFirstTokenMs===undefined)turn.timings!.speechToFirstTokenMs=Date.now()-options.audioTiming.voiceEndedAt;
          turn.answer += token;
          windowManager.broadcast('chat:token', { turnId, sessionId, token, timings:turn.timings });
        },
        onError: finishError,
        onComplete: answer => {
          if (settled || controller.signal.aborted) return;
          settled = true;
          turn.answer = answer; turn.status = 'completed';
          if(turn.retrieval)turn.retrieval.caseSection=answeredCase(answer,retrieval.items)||turn.retrieval.caseSection; turn.timings!.totalMs = Date.now() - turn.timings!.startedAt;
          if(options.images?.length) turn.topic = extractImageTurnTopic(answer, question);
          const checked = ProviderService.verifyCitations(answer, candidates);
          turn.citations = candidates.map(c => checked.verifiedCitations.find(v => v.id === c.id) || c);
          turn.hallucinatedNumbers = checked.hallucinatedNumbers;
          if (checked.hallucinatedNumbers.length) turn.citationWarning =
            `检测到不存在的资料编号：${checked.hallucinatedNumbers.map(n => `[资料${n}]`).join('、')}；这些引用没有对应证据。`;
          if (agentPrompt) {
            const confirmedMemoryCorpus = scopedEntries
              .filter(e => e.confirmed)
              .map(e => e.text)
              .join(' ');
            interviewAgent.commitTurn({
              sessionId,
              turn,
              question: effectiveQuestion,
              answer,
              payload: agentPrompt,
              contextDocumentIds,
              extraVerifiedCorpus: `${session.projectFacts || ''} ${confirmedMemoryCorpus}`
            });
            // 双水位后台异步预压缩：当上下文达到 70% 软水位时在后台静默生成高保真语义摘要，完全不阻塞前台问答。
            if (!isAppQuitting && chatHasAuth) {
              interviewAgent.scheduleBackgroundCompaction({
                sessionId,
                contextWindowTokens: chatContextWindowTokens,
                summarizer: (prevSummary, turnsToFold, bgSignal) =>
                  providerService.summarizeCompactionHistory(chatProfile, prevSummary, turnsToFold, bgSignal)
              });
            }
          }
          // 跳过通用题库/八股文文档的记忆抽取，避免把公共知识当个人档案事实重复消耗 Token。
          const rawSources: MemorySource[] = retrieval.items
            .filter(item => !isQuestionBankFileName(item.fileName))
            .map(item => ({ id: item.chunkId, type: 'document', text: item.text.slice(0, 5000) }));
          if (session.projectFacts?.trim()) rawSources.push({ id: 'user-project-facts', type: 'user', text: session.projectFacts });
          const userCorrected = isUserCorrection(question);
          // 纠偏原文已在流式前同步落库，仅在存在未抽取的新文档分片时才附带触发 extractMemory，避免同一纠偏重复写 2～3 份。
          const hasDocSources = rawSources.some(s => s.type === 'document');
          if (userCorrected && hasDocSources) rawSources.push({ id: 'user-correction', type: 'user', text: question });
          const memoryPlan = interviewAgent.planMemoryExtraction({
            sessionId,
            intent,
            options,
            isCorrection: userCorrected && hasDocSources,
            sources: rawSources
          });
          if (!memoryPlan.shouldRun && options.action !== 'extract') {
            turn.timings!.usage = {
              promptTokens: 0,
              completionTokens: 0,
              totalTokens: 0,
              ...(turn.timings!.usage || {}),
              memorySkipped: true
            };
          }
          try {
            if (!isAppQuitting) db.saveTurn(turn);
          } catch (e) {
            console.error('[Chat] 保存完成轮次记录异常:', e);
          } finally {
            activeTurns.delete(turnId);
            if (!isAppQuitting) setTimeout(drainQuestions, 0);
          }
          windowManager.broadcast('chat:complete', { turnId, sessionId, turn });
          if (memoryPlan.shouldRun && !isAppQuitting) {
            const job = new AbortController();
            memoryJobs.get(sessionId)?.abort();
            memoryJobs.set(sessionId, job);
            void providerService.extractMemory(chatProfile, { question, answer, sources: memoryPlan.sources, currentProject: scopedMemory.currentProject }, job.signal).then(result => {
              if (job.signal.aborted || isAppQuitting) return;
              const latestMemory = db.getMemory(sessionId);
              if (latestMemory.revision < memoryRevision) return;
              const next = verifiedMemoryPatch(latestMemory, result, memoryPlan.sources.filter(source => source.type !== 'document' || keywordIndex.inScope(source.id, selectedLibraries)), question, contextDocumentIds);
              const updated = db.updateMemory(next, latestMemory.revision);
              memoryPlan.markExtracted();
              windowManager.broadcast('memory:changed', updated);
            }).catch(() => { /* 记忆抽取失败不影响已确认记忆，也不阻塞回答完成。 */ }).finally(() => { if (memoryJobs.get(sessionId) === job) memoryJobs.delete(sessionId); });
          }

        }
      }, session.promptStyle, controller.signal, {
        ...options,
        language: options.language || session.language || 'C17',
        targetRole: options.targetRole ?? session.targetRole,
        jobDescription: options.jobDescription ?? session.jobDescription,
        deepThinking: decision?.mode === 'deep',
        reasoningEffort,
        agentPrompt
      });
    } catch (error) {
      finishError(error instanceof Error ? error : new Error(String(error)));
    }
  })();
  return turnId;
}

function reportCaptureError(error: any) { windowManager.broadcast('screen:error', {error: error.message}); }
async function handleCaptureAndAsk(mode: 'interactive' | 'fullscreen' = 'interactive', targetSessionId?: string, targetLibraryIds?: string[]) {
  const activeBefore = db.getSetting('active_session_id') || '';
  const sessionId = targetSessionId || activeBefore || db.getSessions()[0]?.id;
  if (!sessionId) throw new Error('请先创建会话');
  const captureRes = await captureCoordinator.run(() => captureScreen(mode));
  if (!captureRes) {
    windowManager.broadcast('screen:stage', { stage: 'cancelled', sessionId, at: Date.now() });
    return null;
  }
  windowManager.broadcast('screen:stage', {
    stage: 'captured',
    sessionId,
    width: captureRes.width,
    height: captureRes.height,
    at: Date.now()
  });
  const activeSession = db.getSessions().find(s => s.id === sessionId);
  if (!activeSession) throw new Error('会话不存在，请重新截图');
  if (!targetSessionId && activeBefore && (db.getSetting('active_session_id') || '') !== activeBefore) {
    throw new Error('会话已切换，请重新截图');
  }
  if ((db.getSetting('active_session_id') || '') !== sessionId) {
    selectSessionInternal(sessionId);
  }
  const image = { ...captureRes, id: crypto.randomUUID() };
  windowManager.broadcast('screen:preview', { sessionId, image });
  const preferredLang = (activeSession.language || 'C17').trim() || 'C17';
  const targetRole = activeSession?.targetRole?.trim();
  const isNonTechRole = isNonCodingTargetRole(targetRole);
  // 非研发岗位默认截屏提示不夹带“编程代码题 / 完整可运行代码”等触发词，防止误触发纯算法模板。
  const question = isNonTechRole
    ? `请结合本场目标岗位（${targetRole}）直接解答截图中的题目：先一句话概括题目要点，再给出明确结论与核心依据；仅当图中明确要求编写程序时才使用 ${preferredLang} 语言输出实现。`
    : `请解答截图中的题目；若是编程代码题，请严格使用 ${preferredLang} 语言（忽略截图右侧在线刷题平台默认显示的模板语言），按「题目理解 → 解题思路 → 完整可运行 ${preferredLang} 代码 → 复杂度与追问注意点」四段式作答。`;
  return {question, turnId: submitQuestion(sessionId, question, targetLibraryIds, undefined, {images:[image], imageOnly:true, language: preferredLang})};
}

function activeTurnSnapshot(sessionId?: string) {
  const id = sessionId || db.getSetting('active_session_id') || db.getSessions()[0]?.id;
  if (!id) return null;
  const running = [...activeTurns.values()].filter(t => t.sessionId === id).at(-1);
  return running?.turn || db.getTurns(id).at(-1) || null;
}

function selectSessionInternal(sessionId: string) {
  if (!db.getSessions().some(s => s.id === sessionId)) throw new Error('会话不存在');
  audioSession.stopOtherSession(sessionId);
  db.setSetting('active_session_id', sessionId);
  windowManager.broadcast('chat:session', { sessionId, turn: activeTurnSnapshot(sessionId) });
}

function updateSessionLanguageInternal(sessionId: string, language: string): SessionRecord {
  const normalized = language.trim();
  if (!(SUPPORTED_PROGRAMMING_LANGUAGES as readonly string[]).includes(normalized)) {
    throw new Error(`不支持的编程语言：${normalized}`);
  }
  const existing = db.getSessions().find(s => s.id === sessionId);
  if (!existing) throw new Error('会话不存在');
  const updated: SessionRecord = { ...existing, language: normalized, updatedAt: Date.now() };
  db.saveSession(updated);
  windowManager.broadcast('chat:session-updated', updated);
  return updated;
}

function cancelGenerationInternal(turnId?: string, sessionId?: string) {
  if (turnId) audioSession.forgetAutoSubmit(sessionId, turnId);
  for (let i = pendingQuestions.length - 1; i >= 0; i--) {
    const item = pendingQuestions[i];
    if ((!turnId || item.turnId === turnId) && (!sessionId || item.sessionId === sessionId)) {
      audioSession.forgetAutoSubmit(item.sessionId, item.turnId);
      pendingQuestions.splice(i, 1);
      const turn = db.getTurns(item.sessionId).find(t => t.id === item.turnId);
      if (turn) {
        turn.status = 'cancelled';
        db.saveTurn(turn);
        windowManager.broadcast('chat:error', { turnId: item.turnId, sessionId: item.sessionId, error: '用户取消了生成', status: 'cancelled' });
      }
    }
  }
  if (turnId) {
    const active = activeTurns.get(turnId);
    if (active && (!sessionId || active.sessionId === sessionId)) active.cancel();
    return;
  }
  for (const active of [...activeTurns.values()]) {
    if (!sessionId || active.sessionId === sessionId) active.cancel();
  }
}

function updateMemoryInternal(
  sessionId: string,
  payload: { expectedRevision: number; currentProject: string; text?: string; removeId?: string }
) {
  memoryJobs.get(sessionId)?.abort();
  const current = db.getMemory(sessionId);
  const entries = current.entries.filter(e => e.id !== payload.removeId);
  if (payload.text?.trim()) {
    entries.push({
      id: crypto.randomUUID(),
      project: payload.currentProject || '未归类',
      kind: 'fact',
      text: payload.text.trim().slice(0, 6000),
      source: { type: 'user', id: 'manual-correction', quote: payload.text.trim().slice(0, 6000) },
      confirmed: true,
      updatedAt: Date.now()
    });
  }
  const currentProject = payload.currentProject.trim().slice(0, 120);
  const projectSetByUser =
    currentProject !== '' && (!payload.removeId || (current.projectSetByUser && currentProject === current.currentProject));
  const next = db.updateMemory({ ...current, currentProject, projectSetByUser, entries }, payload.expectedRevision);
  windowManager.broadcast('memory:changed', next);
  return next;
}

function resetMemoryInternal(sessionId: string, expectedRevision: number) {
  memoryJobs.get(sessionId)?.abort();
  interviewAgent.invalidateSession(sessionId);
  const current = db.getMemory(sessionId);
  const next = db.updateMemory({ ...current, currentProject: '', projectSetByUser: false, entries: [] }, expectedRevision);
  windowManager.broadcast('memory:changed', next);
  return next;
}

function registerIpc() {
  // 应用信息与窗口控制
  ipcMain.handle('app:get-runtime-info', () => ({buildId:BUILD_ID,ipcVersion:IPC_VERSION,startedAt,pid:process.pid,dataDirectory:app.getPath('userData'),schemaVersion:db.getSchemaVersion(),ready:startupReady,capabilities:['capture-v2','audio-v2','memory-v2'],keyHealth:keyVault.getHealth()}));
  ipcMain.handle('app:get-version', () => app.getVersion());
  ipcMain.handle('window:toggle-floating', () => windowManager.toggleFloatingWindow());
  ipcMain.handle('window:set-opacity', (_, val: number) => windowManager.setOpacity(val));
  ipcMain.handle('window:get-floating-state', () => windowManager.getFloatingState());
  ipcMain.handle('window:update-floating-config', (_, patch: FloatingConfigPatch) => windowManager.updateFloatingConfig(patch));
  ipcMain.handle('window:reset-floating-config', () => windowManager.resetFloatingConfig());
  ipcMain.handle('window:scroll-floating', (_, action: FloatingScrollAction) => windowManager.scrollFloatingWindow(action));
  ipcMain.on('window:report-floating-scroll', (_, metrics: FloatingScrollMetrics) => windowManager.reportFloatingScroll(metrics));
  ipcMain.handle('window:set-content-protection', (_, val: boolean) => {
    const enabled = Boolean(val);
    db.setSetting('content_protection', String(enabled));
    windowManager.setContentProtection(enabled);
  });
  ipcMain.handle('window:get-content-protection', () => windowManager.getContentProtection?.() ?? true);
  ipcMain.handle('api:reset-locked-vault', () => {
    const res = keyVault.resetLockedVault();
    return { ok: true, backupPath: res.backupPath };
  });
  ipcMain.handle('window:toggle-click-through', () => windowManager.toggleClickThrough());
  ipcMain.handle('window:set-click-through', (_, val: boolean) => windowManager.setClickThrough(val));
  ipcMain.handle('window:get-click-through', () => windowManager.getIsClickThrough());

  // 截屏与视觉提问
  ipcMain.handle('screen:capture', async (_, mode?: 'interactive' | 'fullscreen') => {
    return captureCoordinator.run(() => captureScreen(mode || 'interactive'));
  });
  ipcMain.handle('screen:capture-and-ask', async (_, payload?: { mode?: 'interactive' | 'fullscreen'; sessionId?: string; libraryIds?: string[] }) => {
    return handleCaptureAndAsk(payload?.mode || 'interactive', payload?.sessionId, payload?.libraryIds);
  });

  ipcMain.handle('memory:get',(_,sessionId:string)=>db.getMemory(sessionId));
  ipcMain.handle('memory:update',(_,sessionId:string,payload:{expectedRevision:number;currentProject:string;text?:string;removeId?:string})=>updateMemoryInternal(sessionId,payload));
  ipcMain.handle('memory:reset',(_,sessionId:string,expectedRevision:number)=>resetMemoryInternal(sessionId,expectedRevision));

  // 局域网移动端同步与远程控制
  ipcMain.handle('lan:get-status', () => lanSyncServer.getStatus());
  ipcMain.handle('lan:start', () => lanSyncServer.start());
  ipcMain.handle('lan:stop', () => lanSyncServer.stop());
  ipcMain.handle('lan:set-allow-control', (_, allow: boolean) => lanSyncServer.setAllowControl(Boolean(allow)));
  ipcMain.handle('lan:set-address', (_, address: string) => lanSyncServer.setSelectedAddress(String(address || '')));
  ipcMain.handle('lan:regenerate', () => lanSyncServer.regenerateCredentials());
  ipcMain.handle('lan:disconnect-all', () => lanSyncServer.disconnectAll());
  ipcMain.handle('lan:check-firewall', () => lanSyncServer.refreshFirewallStatus());
  ipcMain.handle('lan:ensure-firewall', () => lanSyncServer.ensureFirewall());
  // 兼容旧版渲染进程；截图提问统一走多模态 Chat 模型。
  ipcMain.handle('interview:get-sharing', () => true);
  ipcMain.handle('interview:set-sharing', () => undefined);
  ipcMain.handle('interview:shortcuts', () => safeJsonParse<string[]>(db.getSetting('shortcut_failures', '[]'), []));
  ipcMain.handle('chat:clear-attachments', (_, sessionId: string) => {
    if ([...activeTurns.values()].some(t => t.sessionId === sessionId) || pendingQuestions.some(t => t.sessionId === sessionId)) throw new Error('请先停止本会话所有回答后清理截图');
    db.clearAttachments(sessionId);
  });
  ipcMain.handle('audio:start', (event, {sessionId, mode, auto}: {sessionId: string; mode: string; auto: boolean}) => {
    if (!['system', 'microphone', 'both'].includes(mode) || !db.getSessions().some(s => s.id === sessionId)) throw new Error('无效的会话或音源');
    return audioSession.start(sessionId, event.sender.id, mode, auto);
  });
  ipcMain.handle('audio:start-system',async(event,{sessionId,captureId}:{sessionId:string;captureId:string})=>{
    if(!nativeAudioEnabled())return {native:false};
    if(!audioSession.owns(event.sender.id,captureId,sessionId))throw Error('监听已结束，请重新开始');
    const executable = resolveNativeAudioExecutable();
    // Windows 下若尚未构建原生辅助程序，则平滑回退到 WebAudio 回环采集。
    if(process.platform==='win32'&&!fs.existsSync(executable))return {native:false};
    const current={id:captureId,owner:event.sender.id,sessionId};nativeCapture=current;
    try {
      await nativeSystemAudio.start(executable,samples=>{
        if(nativeCapture===current)audioSession.frame(current.owner,current.id,'system',samples);
      },health=>{
        if(nativeCapture===current)windowManager.broadcast('audio:health',{sessionId,captureId,source:'system',...health});
      },message=>{
        if(nativeCapture!==current)return;
        windowManager.broadcast('audio:error',{sessionId,captureId,error:message});audioSession.stop(current.owner);
      });
      return {native:true};
    } catch(error) {
      if(nativeCapture===current){windowManager.broadcast('audio:error',{sessionId,captureId,error:error instanceof Error?error.message:'系统声音连接失败'});nativeCapture=undefined;audioSession.stop(current.owner);}throw error;
    }
  });
  ipcMain.on('audio:frame', (event, p: {captureId: string; source: AudioSource; samples: Float32Array}) => audioSession.frame(event.sender.id, p.captureId, p.source, p.samples));
  ipcMain.handle('audio:stop', (event, captureId?: string) => audioSession.stop(event.sender.id, captureId));
  ipcMain.handle('audio:control', (event, changes) => audioSession.control(event.sender.id, changes));
  ipcMain.handle('audio:immediate', event => audioSession.immediate(event.sender.id));
  ipcMain.handle('audio:retry', (event, id: string) => audioSession.retry(event.sender.id, id));
  ipcMain.handle('audio:history', (_, sessionId: string) => db.getTranscripts(sessionId));
  ipcMain.handle('audio:open-permissions',(_,source:string)=>{
    if(process.platform==='darwin')return electron.shell.openExternal(source==='microphone'?'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone':'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    if(process.platform==='win32')return electron.shell.openExternal(source==='microphone'?'ms-settings:privacy-microphone':'ms-settings:sound');
  });
  // 音频 ASR 转写
  ipcMain.handle('api:transcribe-audio', async (_, payload: { audioData: ArrayBuffer | number[]; mimeType?: string }) => {
    try {
      const asrProfile = db.getActiveProfile('asr') || db.getActiveProfile('chat');
      if (!asrProfile) {
        return { ok: false, error: '请先在“模型与 API”中配置 ASR 语音模型或 Chat 服务' };
      }
      const buffer = Buffer.isBuffer(payload?.audioData)
        ? payload.audioData
        : Buffer.from((payload?.audioData as any) || []);
      const text = await providerService.transcribeAudio(asrProfile, buffer, payload?.mimeType || 'audio/webm');
      return { ok: true, text };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  // 预置题库导入
  ipcMain.handle('kb:import-preset-bank', (_, libraryId?: string) => {
    return importPresetQuestionBank(libraryId);
  });

  // 知识库管理
  ipcMain.handle('kb:get-libraries', () => db.getLibraries());
  ipcMain.handle('kb:save-library', (_, lib: Library) => db.saveLibrary(lib));
  ipcMain.handle('kb:delete-library', (_, id: string) => {
    (ingestionQueue as any).cancelLibraryTasks?.(id);
    const affectedSessionIds = new Set(
      db
        .getSessions()
        .filter(s => s.libraryIds?.includes(id) || (s.documentIds && s.documentIds.length > 0))
        .map(s => s.id)
    );
    const orphanManagedPaths: string[] = [];
    for (const doc of db.getDocuments(id)) {
      if (doc.libraryIds.length === 1 && doc.libraryIds[0] === id) {
        const copyName = `${doc.id}_${doc.fileName}`;
        if (path.basename(copyName) === copyName && storageDir) {
          orphanManagedPaths.push(path.join(storageDir, copyName));
        }
      }
    }
    keywordIndex.removeLibrary(id);
    vectorIndex.removeLibrary(id);
    db.deleteLibrary(id);
    interviewAgent.invalidateAll();
    for (const managedPath of orphanManagedPaths) {
      try {
        fs.rmSync(managedPath, { force: true });
      } catch {
        // 物理托管副本清理失败不阻塞数据库与内存索引一致性。
      }
    }
    for (const session of db.getSessions()) {
      if (affectedSessionIds.has(session.id)) {
        windowManager.broadcast('chat:session-updated', session);
      }
    }
  });

  // 文档管理
  ipcMain.handle('kb:get-documents', (_, libId?: string) => {
    const provider = db.getActiveProfile('embed');
    ensureEmbeddingIndex(db, vectorIndex, provider);
    const profile = vectorIndex.getProfile();
    const indexed = new Set(profile?.spaceKey ? db.getAllEmbeddings({ spaceKey: profile.spaceKey,
      dimensions: profile.dimensions }).map(e => e.chunkId) : []);
    return db.getDocuments(libId).map(doc => {
      if (doc.status === 'failed' || doc.needsOcr) return doc;
      const chunks = db.getChunksByDocument(doc.id);
      return chunks.length && chunks.every(c => indexed.has(c.id)) ? { ...doc, status: 'ready', errorMsg: null }
        : { ...doc, status: 'keyword_only', errorMsg: '当前嵌入配置的索引尚未就绪；请重建向量，当前仅使用关键词检索' };
    });
  });
  ipcMain.handle('kb:delete-document', (_, id: string, libraryId?: string) => {
    const affectedSessionIds = new Set(
      db
        .getSessions()
        .filter(s => s.documentIds?.includes(id))
        .map(s => s.id)
    );
    (ingestionQueue as any).deleteDocument(id, libraryId);
    interviewAgent.invalidateAll();
    for (const session of db.getSessions()) {
      if (affectedSessionIds.has(session.id)) {
        windowManager.broadcast('chat:session-updated', session);
      }
    }
  });

  // 全文查看与分片邻域展开（P1-05）
  ipcMain.handle('kb:get-chunk-neighbors', (_, { chunkId, before, after }: { chunkId: string; before?: number; after?: number }) => {
    return db.getNeighborChunks(chunkId, before ?? 1, after ?? 1);
  });
  ipcMain.handle('kb:get-document-text', (_, docId: string) => {
    return db.getDocumentText(docId);
  });
  ipcMain.handle('kb:rebuild-embeddings', async (_, docId?: string) => {
    return ingestionQueue.rebuildEmbeddings(docId);
  });

  // 通过系统对话框批量导入文件
  ipcMain.handle('kb:import-files', async (_, libraryId: string) => {
    const win = windowManager.getMainWindow();
    if (!win) return;
    const res = await dialog.showOpenDialog(win, {
      title: '批量选择文档导入',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '文档文件', extensions: ['pdf', 'docx', 'md', 'markdown', 'txt'] }
      ]
    });
    if (!res.canceled && res.filePaths.length > 0) {
      ingestionQueue.addFiles(res.filePaths, libraryId);
    }
  });

  // 通过系统对话框递归导入文件夹
  ipcMain.handle('kb:import-folder', async (_, libraryId: string) => {
    const win = windowManager.getMainWindow();
    if (!win) return;
    const res = await dialog.showOpenDialog(win, {
      title: '选择文件夹递归导入',
      properties: ['openDirectory']
    });
    if (!res.canceled && res.filePaths.length > 0) {
      const folderPath = res.filePaths[0];
      const validFiles: string[] = [];
      const scanDir = async (dir: string): Promise<void> => {
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          // 跳过无访问权限或已失效的子目录，确保其余文档继续导入。
          return;
        }
        for (const e of entries) {
          if (e.isSymbolicLink()) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (IGNORED_IMPORT_DIRS.has(e.name)) continue;
            await scanDir(full);
          } else if (e.isFile()) {
            const ext = path.extname(e.name).toLowerCase();
            if (['.pdf', '.docx', '.md', '.markdown', '.txt'].includes(ext)) {
              validFiles.push(full);
            }
          }
        }
      };
      await scanDir(folderPath);
      if (validFiles.length > 0) {
        ingestionQueue.addFiles(validFiles, libraryId);
      }
    }
  });

  ipcMain.handle('kb:get-ingestion-stats', () => ingestionQueue.getStats());

  // 检索测试（P1-01 & P1-03）
  ipcMain.handle('kb:test-retrieval', async (_, req: RetrievalQuery) => {
    let qVec: number[] | undefined;
    const activeEmbedProfile = db.getActiveProfile('embed');
    ensureEmbeddingIndex(db, vectorIndex, activeEmbedProfile);
    // 仅当向量索引非空、空间一致且当前嵌入配置具备鉴权（或属于本地回环免密服务）时，才调用向量化接口。
    if (
      activeEmbedProfile &&
      indexMatchesProvider(vectorIndex, activeEmbedProfile) &&
      vectorIndex.size > 0 &&
      (keyVault.hasKey(activeEmbedProfile.id) || isLoopbackOrigin(activeEmbedProfile.baseUrl))
    ) {
      try {
        const vecs = await providerService.generateEmbeddings(activeEmbedProfile, [req.query]);
        if (indexMatchesProvider(vectorIndex, activeEmbedProfile) && db.getActiveProfile('embed') &&
          embeddingSpaceKey(db.getActiveProfile('embed')!) === embeddingSpaceKey(activeEmbedProfile) &&
          vecs[0]?.length === vectorIndex.getProfile()?.dimensions) qVec = vecs[0];
      } catch (err) {
        console.warn('Embedding generation skipped for test query:', err);
      }
    }
    return retrievalService.retrieve(req, qVec);
  });

  // 会话管理
  ipcMain.handle('chat:get-sessions', () => db.getSessions());
  ipcMain.handle('chat:get-selected-session', () => db.getSetting('active_session_id') || null);
  ipcMain.handle('chat:save-session', (_, s: SessionRecord) => {
    if (!s.id || !s.title?.trim()) throw Error('请填写会话名称');
    const saved = {...s,title:s.title.trim().slice(0,100)};
    db.saveSession(saved);
    interviewAgent.invalidateSession(saved.id);
    windowManager.broadcast('chat:session-updated', saved);
  });
  ipcMain.handle('chat:delete-session', (_, id: string) => {
    memoryJobs.get(id)?.abort();memoryJobs.delete(id);audioSession.stopSession(id);
    interviewAgent.invalidateSession(id);
    for (let i=pendingQuestions.length-1;i>=0;i--) if(pendingQuestions[i].sessionId===id) pendingQuestions.splice(i,1);
    for (const t of [...activeTurns.values()]) if (t.sessionId === id) t.cancel();
    db.deleteSession(id);
    if (db.getSetting('active_session_id') === id) {
      const next = db.getSessions()[0]?.id || '';
      db.setSetting('active_session_id', next);
      windowManager.broadcast('chat:session', { sessionId: next, turn: next ? activeTurnSnapshot(next) : null });
    }
  });
  ipcMain.handle('chat:get-turns', (_, sessionId: string) => db.getTurns(sessionId));

  ipcMain.handle('chat:get-active-turn', () => activeTurnSnapshot());
  ipcMain.handle('chat:select-session', (_, sessionId: string) => selectSessionInternal(sessionId));

  // 提问与流式生成（P1-01、P1-02、P1-03、P1-05、P1-06）
  ipcMain.handle('chat:ask-question', (_, { sessionId, question, libraryIds, turnId: clientTurnId, options }: {
    sessionId: string; question: string; libraryIds?: string[]; turnId?: string; options?: AnswerOptions;
  }) => {
    return submitQuestion(sessionId, question, libraryIds, clientTurnId, options);
  });

  // 取消流式生成（P1-06）
  ipcMain.handle('chat:cancel', (_, { turnId, sessionId }: { turnId?: string; sessionId?: string } = {}) => {
    cancelGenerationInternal(turnId, sessionId);
  });

  // 模型服务商与角色绑定（P1-02 & P2-01）
  ipcMain.handle('api:get-profiles', () => {
    const profiles = db.getProfiles();
    return profiles.map(p => ({
      ...p,
      hasKey: keyVault.hasKey(p.id)
    }));
  });

  ipcMain.handle('api:get-active-roles', () => {
    return {
      chat: db.getActiveProviderId('chat'),
      embed: db.getActiveProviderId('embed'),
      vision: db.getActiveProviderId('vision'),
      asr: db.getActiveProviderId('asr')
    };
  });

  ipcMain.handle('api:set-active-role', (_, { role, profileId }: { role: ProviderRole; profileId: string }) => {
    db.setActiveProviderId(role, profileId);
    if (role === 'embed') restoreEmbeddingIndex(db, vectorIndex, db.getActiveProfile('embed'));
  });

  ipcMain.handle('api:save-profile', (_, profile: ProviderProfile) => {
    if (!providerOrigin(profile.baseUrl)) throw new Error('请填写有效的 HTTP 或 HTTPS 服务地址');
    const existing = db.getProfiles().find(p => p.id === profile.id);
    if (existing && !sameProviderOrigin(existing.baseUrl, profile.baseUrl)) keyVault.deleteKey(profile.id);
    db.saveProfile(profile);
    ensureEmbeddingIndex(db, vectorIndex, db.getActiveProfile('embed'));
  });

  ipcMain.handle('api:delete-profile', (_, id: string) => {
    keyVault.deleteKey(id);
    db.deleteProfile(id);
    restoreEmbeddingIndex(db, vectorIndex, db.getActiveProfile('embed'));
  });

  ipcMain.handle('api:set-key', (_, { profileId, key }: { profileId: string; key: string }) => {
    if (!db.getProfiles().some(p => p.id === profileId)) throw new Error('请先保存 API 服务地址');
    keyVault.setKey(profileId, key);
  });

  ipcMain.handle('api:get-role-configs', () => {
    return getOrInitRoleConfigs(db, keyVault);
  });

  ipcMain.handle('api:save-role-config', (_, payload: {
    role: ProviderRole;
    name?: string;
    baseUrl: string;
    model: string;
    key?: string;
    timeoutMs?: number;
    contextWindowTokens?: number;
  }) => {
    return saveRoleConfig(db, keyVault, vectorIndex, payload);
  });

  ipcMain.handle('api:sync-role-config', (_, { sourceRole }: { sourceRole: ProviderRole }) => {
    return syncRoleConfig(db, keyVault, vectorIndex, sourceRole);
  });

  ipcMain.handle('api:test-role', async (_, payload: {
    role: ProviderRole;
    baseUrl: string;
    model: string;
    key?: string;
    timeoutMs?: number;
  }) => {
    const { role, baseUrl, model, key, timeoutMs } = payload;
    if (!providerOrigin(baseUrl)) return { ok: false, message: '请填写有效的 HTTP 或 HTTPS 服务地址', latencyMs: 0 };
    const loopback = isLoopbackOrigin(baseUrl);
    const currentProfile = db.getActiveProfile(role) || (role === 'vision' ? db.getActiveProfile('chat') : null);
    const sameOrigin = currentProfile && sameProviderOrigin(currentProfile.baseUrl, baseUrl);
    const newKey = key?.trim();
    if (currentProfile && !sameOrigin && !newKey && !loopback) {
      return { ok: false, message: '服务地址已变更，请输入新服务的 API Key', latencyMs: 0 };
    }
    const effectiveKey = newKey || (sameOrigin ? keyVault.getKey(currentProfile.id) : null);

    const dummyProfile: ProviderProfile = {
      id: loopback && !effectiveKey ? `test_loopback_${role}` : (sameOrigin ? currentProfile.id : `test_${role}`),
      name: `测试 ${role}`,
      protocol: 'openai',
      baseUrl: baseUrl.trim(),
      hasKey: !!effectiveKey,
      modelChat: role === 'chat' ? model.trim() : 'gpt-4o',
      modelEmbed: role === 'embed' ? model.trim() : 'BAAI/bge-m3',
      modelVision: role === 'vision' ? model.trim() : 'gpt-4o',
      modelAsr: role === 'asr' ? model.trim() : 'whisper-1',
      timeoutMs: timeoutMs || 15000,
      isActive: false,
      createdAt: Date.now()
    };

    const res = await providerService.testConnection(dummyProfile, effectiveKey ?? '', role);
    return { ok: res.success, message: res.message, latencyMs: res.latencyMs };
  });

  ipcMain.handle('api:test-provider', async (_, args: { profileId: string; overrideKey?: string; role?: ProviderRole } | string) => {
    const pId = typeof args === 'string' ? args : args.profileId;
    const key = typeof args === 'object' ? args.overrideKey : undefined;
    const role = typeof args === 'object' ? args.role : undefined;

    const profile = db.getProfiles().find(p => p.id === pId);
    if (!profile) return { ok: false, message: '配置不存在' };

    const testRes = await providerService.testConnection(profile, key, role);
    return { ok: testRes.success, message: testRes.message, latencyMs: testRes.latencyMs };
  });

  ipcMain.handle('api:mock-status', () => Boolean((mockServer as any)?.isRunning?.() ?? mockRunningFlag));

  ipcMain.handle('api:toggle-mock', async (_, enable: boolean) => {
    if (enable) {
      try {
        await mockServer.start();
        mockRunningFlag = true;
        return true;
      } catch {
        mockRunningFlag = false;
        return false;
      }
    } else {
      try {
        await mockServer.stop();
      } finally {
        mockRunningFlag = false;
      }
      return false;
    }
  });
}

if (gotTheLock) {
  app.whenReady().then(bootstrap).catch(error => {dialog.showErrorBox('启动失败，原配置已保留',String(error.message));app.quit();});
  app.on('second-instance', () => {
    const w = windowManager?.getMainWindow() || (startupReady ? windowManager?.createMainWindow() : null);
    if (w) {
      if (typeof w.isMinimized === 'function' && w.isMinimized()) w.restore();
      w.show?.();
      w.focus?.();
    }
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (gotTheLock && startupReady && !windowManager?.getMainWindow()) {
    windowManager.createMainWindow();
  }
});

app.on('will-quit', () => {
  isAppQuitting = true;
  (ingestionQueue as any)?.stop?.();
  interviewAgent?.invalidateAll();
  for (const job of memoryJobs.values()) job.abort();
  audioSession?.stop();
  nativeSystemAudio?.stop();
  for (const active of [...activeTurns.values()]) active.cancel();
  globalShortcut.unregisterAll();
  if (lanSyncServer) {
    void Promise.resolve(lanSyncServer.stop()).catch(() => {});
  }
  if (mockServer) {
    mockRunningFlag = false;
    void Promise.resolve(mockServer.stop()).catch(() => {});
  }
  flushFloatingConfigPersistence();
  windowManager?.flushBoundsPersistence?.();
  if (db) {
    db.close();
  }
});
