/** @fileoverview 内嵌于 Electron 主进程的局域网 HTTP + SSE 同步与远程遥控服务。 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderSVG } from 'uqr';
import type {
  AnswerOptions,
  ChunkRecord,
  ImageAttachment,
  SessionMemory,
  SessionRecord,
  ThinkingMode,
  TranscriptRecord,
  TurnRecord
} from '../types';
import type {
  LanAudioState,
  LanFirewallStatus,
  LanImageRef,
  LanInterfaceOption,
  LanQuickAction,
  LanScreenPreview,
  LanScreenStage,
  LanSessionSummary,
  LanSnapshot,
  LanSyncStatus,
  LanTurnRecord
} from '../../shared/lanSync';
import type {
  FloatingConfigPatch,
  FloatingScrollAction,
  FloatingState
} from '../../shared/floating';
import { isValidHexColor, sanitizeScrollAction } from '../../shared/floating';
import type { LanFirewallController } from './lanFirewall';
import { SUPPORTED_PROGRAMMING_LANGUAGES } from '../../shared/interview';

/** 局域网同步服务与主进程核心状态/控制能力之间的桥接接口。 */
export interface LanSyncBridge {
  getSelectedSessionId: () => string | null;
  getSessions: () => SessionRecord[];
  getTurns: (sessionId: string) => TurnRecord[];
  getActiveTurn: (sessionId?: string) => TurnRecord | null;
  getTranscripts: (sessionId: string) => TranscriptRecord[];
  getMemory: (sessionId: string) => SessionMemory;
  getAudioState: () => LanAudioState | null;
  getChunkNeighbors: (chunkId: string, before?: number, after?: number) => ChunkRecord[];
  isScreenBusy: () => boolean;
  selectSession: (sessionId: string) => void;
  updateSessionLanguage?: (sessionId: string, language: string) => SessionRecord;
  submitQuestion: (sessionId: string, question: string, options?: AnswerOptions) => string;
  cancelGeneration: (turnId?: string, sessionId?: string) => void;
  captureAndAsk: (mode: 'interactive' | 'fullscreen', sessionId?: string) => Promise<{ question: string; turnId: string } | null>;
  updateMemory: (
    sessionId: string,
    payload: { expectedRevision: number; currentProject: string; text?: string; removeId?: string }
  ) => SessionMemory;
  resetMemory: (sessionId: string, expectedRevision: number) => SessionMemory;
  controlAudio: (action: 'toggle' | 'stop' | 'self' | 'auto' | 'immediate', value?: boolean) => { ok: boolean; message?: string };
  getFloatingState?: () => FloatingState;
  updateFloatingConfig?: (patch: FloatingConfigPatch) => FloatingState;
  resetFloatingConfig?: () => FloatingState;
  scrollFloating?: (action: FloatingScrollAction) => boolean;
  onStatusChanged?: (status: LanSyncStatus) => void;
}

/** 局域网同步服务的启动与运行时配置项。 */
export interface LanSyncServerOptions {
  port?: number;
  maxPortOffset?: number;
  staticDir?: string;
  devServerUrl?: string;
  tokenFlushMs?: number;
  heartbeatMs?: number;
  allowControl?: boolean;
  firewall?: LanFirewallController;
  autoEnsureFirewall?: boolean;
}

const COOKIE_NAME = 'sb_lan_sid';
const MAX_BODY_BYTES = 256 * 1024;
const BODY_TIMEOUT_MS = 10_000;
const PAIR_MAX_ATTEMPTS = 5;
const PAIR_LOCK_MS = 60_000;
const PAIR_GLOBAL_MAX_ATTEMPTS = 20;
const PAIR_GLOBAL_LOCK_MS = 30_000;
const MAX_SESSIONS = 32;
const MAX_SSE_CLIENTS = 32;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const MAX_TRANSCRIPTS_IN_SNAPSHOT = 200;
const LAN_INTERFACES_CACHE_TTL_MS = 3_000;

const HTML_CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";

let cachedLanInterfaces: { expiresAt: number; list: LanInterfaceOption[] } | null = null;

const FORWARDED_CHANNELS = new Set([
  'chat:session',
  'chat:session-updated',
  'chat:queued',
  'chat:start',
  'chat:token',
  'chat:progress',
  'chat:reset',
  'chat:complete',
  'chat:error',
  'audio:state',
  'audio:transcript',
  'audio:error',
  'screen:busy',
  'screen:stage',
  'screen:preview',
  'screen:error',
  'memory:changed',
  'window:floating-state'
]);

const VIRTUAL_IFACE_PATTERN =
  /vmware|vmnet|virtualbox|vbox|wsl|hyper-v|vethernet|docker|podman|tailscale|zerotier|wireguard|clash|mihomo|sing-box|utun|tun\d*|tap\d*|loopback|bridge|meta|hamachi|radmin|nordlynx/i;

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json; charset=utf-8'
};

function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  // 使用恒定时间比较校验令牌与配对码，降低时序侧信道风险。
  return crypto.timingSafeEqual(bufA, bufB);
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseCookies(header?: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = safeDecodeURIComponent(val);
  }
  return result;
}

/**
 * 从 HTTP Host 请求头中提取不含端口号的小写主机名；格式非法或缺失时返回 null。
 */
function extractHostnameFromHostHeader(hostHeader?: string): string | null {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx < 0) return null;
    const rest = raw.slice(closeIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return raw.slice(0, closeIdx + 1);
  }
  const firstColon = raw.indexOf(':');
  const lastColon = raw.lastIndexOf(':');
  if (firstColon !== -1 && firstColon !== lastColon) {
    return raw === '::1' ? '::1' : null;
  }
  if (firstColon !== -1) {
    const portPart = raw.slice(firstColon + 1);
    if (!/^\d+$/.test(portPart)) return null;
    return raw.slice(0, firstColon);
  }
  return raw;
}

function isLinkLocal(address: string): boolean {
  return address.startsWith('169.254.');
}

function addressRank(address: string, virtual: boolean): number {
  let score = virtual ? 100 : 0;
  if (address.startsWith('192.168.')) score += 1;
  else if (address.startsWith('10.')) score += 2;
  else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(address)) score += 3;
  else score += 10;
  return score;
}

/**
 * 枚举本机可用于局域网同步的 IPv4 网卡地址，并按物理网卡与常用内网网段排序标记首选项。
 * 结果带 3 秒短时缓存，避免高频状态查询与 Host 校验反复枚举系统网卡。
 * @returns 已排序的候选网卡列表。
 */
export function listLanInterfaces(): LanInterfaceOption[] {
  const now = Date.now();
  if (cachedLanInterfaces && cachedLanInterfaces.expiresAt > now) {
    return cachedLanInterfaces.list.map(item => ({ ...item }));
  }

  const raw = os.networkInterfaces();
  const list: LanInterfaceOption[] = [];
  const seen = new Set<string>();

  for (const [name, entries] of Object.entries(raw)) {
    if (!entries) continue;
    for (const entry of entries) {
      const isV4 = entry.family === 'IPv4' || (entry.family as unknown) === 4;
      if (!isV4 || entry.internal || isLinkLocal(entry.address) || seen.has(entry.address)) continue;
      seen.add(entry.address);
      const virtual = VIRTUAL_IFACE_PATTERN.test(name);
      list.push({ name, address: entry.address, virtual, preferred: false });
    }
  }

  list.sort((a, b) => addressRank(a.address, a.virtual) - addressRank(b.address, b.virtual) || a.name.localeCompare(b.name));
  if (list.length > 0) {
    list[0].preferred = true;
  }
  cachedLanInterfaces = {
    expiresAt: now + LAN_INTERFACES_CACHE_TTL_MS,
    list: list.map(item => ({ ...item }))
  };
  return list;
}

function toSessionSummary(s: SessionRecord): LanSessionSummary {
  return {
    id: s.id,
    title: s.title,
    targetRole: s.targetRole,
    strategy: s.strategy,
    promptStyle: s.promptStyle,
    thinkingMode: s.thinkingMode,
    language: s.language,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt
  };
}

function toTurnImageUrl(sessionId: string, turnId: string, imageId: string): string {
  return `/api/turns/${encodeURIComponent(sessionId)}/${encodeURIComponent(turnId)}/images/${encodeURIComponent(imageId)}`;
}

function toPreviewImageUrl(sessionId: string, imageId: string): string {
  return `/api/preview/${encodeURIComponent(sessionId)}/${encodeURIComponent(imageId)}`;
}

function sanitizeTurn(turn: TurnRecord): LanTurnRecord {
  const images: LanImageRef[] | undefined = turn.options?.images?.map(img => ({
    id: img.id,
    mimeType: img.mimeType,
    width: img.width,
    height: img.height,
    url: toTurnImageUrl(turn.sessionId, turn.id, img.id)
  }));

  const options = turn.options
    ? {
        ...turn.options,
        images
      }
    : undefined;

  // 剔除大体积原文并改写图片为受鉴权代理 URL，减少 SSE 负载且避免内联原图泄露。
  const citations = (turn.citations || []).map(({ fullText: _omitted, ...rest }) => rest);

  return {
    ...turn,
    options,
    citations
  };
}

/**
 * 内嵌于 Electron 主进程的局域网 HTTP + SSE 同步服务。
 * 在本地 Wi-Fi 或个人热点下向手机浏览器实时同步面试状态，并按开关接收双向远程遥控操作。
 */
export class LanSyncServer {
  private server: http.Server | null = null;
  private enabled = false;
  private basePort: number;
  private maxPortOffset: number;
  private activePort = 0;
  private staticDir: string;
  private devServerUrl: string;
  private tokenFlushMs: number;
  private heartbeatMs: number;
  private allowControl: boolean;
  private firewall?: LanFirewallController;
  private autoEnsureFirewall: boolean;
  private autoFirewallAttempted = false;
  private firewallStatus: LanFirewallStatus;
  private firewallInFlight: Promise<{ ok: boolean; cancelled?: boolean; status: LanSyncStatus; error?: string }> | null = null;
  private startInFlight: Promise<LanSyncStatus> | null = null;
  private selectedAddress = '';
  private token = '';
  private pairCode = '';
  private startedAt: number | null = null;
  private lastError?: string;

  private authorizedSessions = new Set<string>();
  private sseClients = new Map<http.ServerResponse, { sid?: string }>();
  private pairAttempts = new Map<string, { count: number; lockedUntil: number }>();
  private globalPairFailures = 0;
  private globalPairLockedUntil = 0;

  private screenBusy = false;
  private screenStage: LanScreenStage | null = null;
  private screenPreviewRaw: { sessionId: string; image: ImageAttachment } | null = null;
  private tokenBuffer = new Map<string, { turnId: string; sessionId: string; token: string; timings?: TurnRecord['timings'] }>();
  private tokenFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private qrSvgCache: { pairUrl: string; svg: string } | null = null;

  constructor(private bridge: LanSyncBridge, options: LanSyncServerOptions = {}) {
    this.basePort = options.port ?? 52180;
    this.maxPortOffset = options.maxPortOffset ?? 19;
    this.staticDir = options.staticDir ?? '';
    this.devServerUrl = options.devServerUrl ?? '';
    this.tokenFlushMs = options.tokenFlushMs ?? 40;
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.allowControl = options.allowControl ?? true;
    this.firewall = options.firewall;
    this.autoEnsureFirewall = options.autoEnsureFirewall ?? Boolean(options.firewall);
    this.firewallStatus = options.firewall
      ? {
          platform: process.platform === 'win32' ? 'win32' : 'other',
          state: process.platform === 'win32' ? 'unknown' : 'not_needed',
          message: process.platform === 'win32' ? '等待检测 Windows 防火墙状态' : '当前系统无需配置 Windows 防火墙',
          checkedAt: null
        }
      : {
          platform: 'other',
          state: 'not_needed',
          message: '当前系统无需配置 Windows 防火墙',
          checkedAt: null
        };
    this.screenBusy = bridge.isScreenBusy();
  }

  public async start(): Promise<LanSyncStatus> {
    if (this.enabled && this.server) {
      return this.getStatus();
    }
    // 复用并发启动任务，防止多次点击启动时泄露游离监听句柄或重复创建定时器。
    if (this.startInFlight) {
      return this.startInFlight;
    }

    const task = this.startInternal();
    this.startInFlight = task;
    try {
      return await task;
    } finally {
      if (this.startInFlight === task) {
        this.startInFlight = null;
      }
    }
  }

  private async startInternal(): Promise<LanSyncStatus> {
    if (this.enabled && this.server) {
      return this.getStatus();
    }

    this.lastError = undefined;
    this.token = crypto.randomBytes(18).toString('base64url');
    this.pairCode = crypto.randomInt(100000, 1000000).toString();
    this.authorizedSessions.clear();
    this.pairAttempts.clear();
    this.globalPairFailures = 0;
    this.globalPairLockedUntil = 0;

    const interfaces = listLanInterfaces();
    if (!this.selectedAddress || !interfaces.some(i => i.address === this.selectedAddress)) {
      this.selectedAddress = interfaces[0]?.address || '127.0.0.1';
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch(err => {
        console.error('[LanSyncServer] 请求处理未预期异常:', err);
        if (!res.headersSent) {
          this.sendJson(res, 500, { error: '服务内部错误' });
        } else {
          res.destroy();
        }
      });
    });

    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;

    let boundPort = 0;
    let lastBindError: Error | null = null;
    for (let offset = 0; offset <= this.maxPortOffset; offset++) {
      const candidate = this.basePort === 0 ? 0 : this.basePort + offset;
      try {
        boundPort = await this.listenOnPort(server, candidate);
        lastBindError = null;
        break;
      } catch (err: any) {
        lastBindError = err;
        if (err?.code !== 'EADDRINUSE' || this.basePort === 0) break;
      }
    }

    if (lastBindError) {
      this.lastError = lastBindError.message;
      throw lastBindError;
    }

    // 端口绑定成功后注册常驻错误监听器，避免运行期底层套接字错误导致主进程未捕获崩溃。
    server.on('error', (err: Error) => {
      this.lastError = err.message;
    });

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    this.server = server;
    this.activePort = boundPort;
    this.enabled = true;
    this.startedAt = Date.now();
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), this.heartbeatMs);

    const status = this.getStatus();
    this.emitStatus(status);
    if (this.firewall) {
      void this.autoCheckAndEnsureFirewall();
    }
    return status;
  }

  public async refreshFirewallStatus(): Promise<LanSyncStatus> {
    if (!this.firewall) return this.getStatus();
    this.firewallStatus = await this.firewall.inspect();
    const status = this.getStatus();
    this.emitStatus(status);
    return status;
  }

  public async ensureFirewall(): Promise<{ ok: boolean; cancelled?: boolean; status: LanSyncStatus; error?: string }> {
    if (!this.firewall) {
      return { ok: true, status: this.getStatus() };
    }
    // 复用进行中的提权任务，避免并发触发多次系统 UAC 授权弹窗。
    if (this.firewallInFlight) {
      return this.firewallInFlight;
    }

    const task = (async () => {
      const res = await this.firewall!.ensure();
      this.firewallStatus = res.status;
      const status = this.getStatus();
      this.emitStatus(status);
      return { ok: res.ok, cancelled: res.cancelled, status, error: res.error };
    })();

    this.firewallInFlight = task;
    try {
      return await task;
    } finally {
      if (this.firewallInFlight === task) {
        this.firewallInFlight = null;
      }
    }
  }

  private async autoCheckAndEnsureFirewall(): Promise<void> {
    if (!this.firewall) return;
    try {
      this.firewallStatus = await this.firewall.inspect();
      this.emitStatus();
      if (!this.enabled || !this.autoEnsureFirewall || this.autoFirewallAttempted) return;
      if (this.firewallStatus.state === 'blocked') {
        this.autoFirewallAttempted = true;
        await this.ensureFirewall();
      }
    } catch {
      // 防火墙检测异常不应阻塞局域网同步服务启动。
    }
  }

  public async stop(): Promise<LanSyncStatus> {
    if (this.startInFlight) {
      try {
        await this.startInFlight;
      } catch {
        // 并发启动失败时继续执行清理逻辑。
      }
    }

    if (this.tokenFlushTimer) {
      clearTimeout(this.tokenFlushTimer);
      this.tokenFlushTimer = null;
    }
    this.tokenBuffer.clear();

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const client of [...this.sseClients.keys()]) {
      try {
        client.end();
      } catch {
        // 停服时忽略已提前关闭的 SSE 连接异常。
      }
    }
    this.sseClients.clear();
    this.authorizedSessions.clear();
    this.pairAttempts.clear();
    this.globalPairFailures = 0;
    this.globalPairLockedUntil = 0;

    const server = this.server;
    this.server = null;
    this.enabled = false;
    this.activePort = 0;
    this.startedAt = null;
    this.token = '';
    this.pairCode = '';
    this.qrSvgCache = null;

    if (server) {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }

    const status = this.getStatus();
    this.emitStatus(status);
    return status;
  }

  public setAllowControl(allow: boolean): LanSyncStatus {
    this.allowControl = Boolean(allow);
    if (this.enabled) {
      this.sendSseEvent('lan:config', { allowControl: this.allowControl });
    }
    const status = this.getStatus();
    this.emitStatus(status);
    return status;
  }

  public setSelectedAddress(address: string): LanSyncStatus {
    const interfaces = listLanInterfaces();
    if (interfaces.some(i => i.address === address) || address === '127.0.0.1') {
      this.selectedAddress = address;
    }
    const status = this.getStatus();
    this.emitStatus(status);
    return status;
  }

  public regenerateCredentials(): LanSyncStatus {
    if (!this.enabled) return this.getStatus();
    this.token = crypto.randomBytes(18).toString('base64url');
    this.pairCode = crypto.randomInt(100000, 1000000).toString();
    this.disconnectAllInternal();
    const status = this.getStatus();
    this.emitStatus(status);
    return status;
  }

  public disconnectAll(): LanSyncStatus {
    this.disconnectAllInternal();
    const status = this.getStatus();
    this.emitStatus(status);
    return status;
  }

  public getStatus(): LanSyncStatus {
    const interfaces = listLanInterfaces();
    let selected = this.selectedAddress;
    if (!selected || (selected !== '127.0.0.1' && !interfaces.some(i => i.address === selected))) {
      selected = interfaces[0]?.address || '127.0.0.1';
      this.selectedAddress = selected;
    }

    const url = this.enabled && this.activePort ? `http://${selected}:${this.activePort}` : '';
    const pairUrl = url && this.token ? `${url}/?t=${encodeURIComponent(this.token)}` : '';
    let qrSvg = '';
    if (pairUrl) {
      if (this.qrSvgCache && this.qrSvgCache.pairUrl === pairUrl) {
        qrSvg = this.qrSvgCache.svg;
      } else {
        qrSvg = renderSVG(pairUrl, {
          ecc: 'M',
          border: 2,
          pixelSize: 6,
          whiteColor: '#ffffff',
          blackColor: '#1d1d1f'
        });
        this.qrSvgCache = { pairUrl, svg: qrSvg };
      }
    } else {
      this.qrSvgCache = null;
    }

    return {
      enabled: this.enabled,
      port: this.activePort,
      selectedAddress: selected,
      interfaces,
      url,
      pairUrl,
      pairCode: this.enabled ? this.pairCode : '',
      allowControl: this.allowControl,
      connectedClients: this.sseClients.size,
      qrSvg,
      startedAt: this.startedAt,
      firewall: this.firewallStatus,
      error: this.lastError
    };
  }

  /**
   * 接收 `WindowManager.broadcast()` 发出的全部广播事件。
   * 始终维护内存中的截图预览、阶段与忙碌状态；在服务开启且存在客户端时，将白名单事件推送至 SSE。
   * @param channel 广播通道名称。
   * @param args 广播载荷参数列表。
   */
  public handleBroadcast(channel: string, args: any[]): void {
    if (!FORWARDED_CHANNELS.has(channel)) return;
    const payload = args[0];

    if (channel === 'screen:busy') {
      this.screenBusy = Boolean(payload);
    } else if (channel === 'screen:stage' && payload && typeof payload === 'object') {
      this.screenStage = payload as LanScreenStage;
    } else if (channel === 'screen:preview' && payload?.sessionId && payload?.image) {
      this.screenPreviewRaw = { sessionId: payload.sessionId, image: payload.image };
    } else if (channel === 'chat:session' && payload?.sessionId) {
      if (this.screenPreviewRaw && this.screenPreviewRaw.sessionId !== payload.sessionId) {
        this.screenPreviewRaw = null;
      }
    }

    if (!this.enabled || this.sseClients.size === 0) return;

    if (channel === 'chat:token' && payload && typeof payload.token === 'string') {
      this.enqueueToken(payload);
      return;
    }

    // 在生命周期边界事件前强制冲刷积压的 token 增量，避免客户端渲染顺序错位。
    if (
      channel === 'chat:start' ||
      channel === 'chat:reset' ||
      channel === 'chat:complete' ||
      channel === 'chat:error' ||
      channel === 'chat:session'
    ) {
      this.flushTokenBuffer();
    }

    if (channel === 'chat:complete' && payload?.turn) {
      this.sendSseEvent(channel, { ...payload, turn: sanitizeTurn(payload.turn) });
      return;
    }

    if (channel === 'chat:start' && payload?.turn) {
      this.sendSseEvent(channel, { ...payload, turn: sanitizeTurn(payload.turn) });
      return;
    }

    if (channel === 'chat:session') {
      this.sendSseEvent(channel, {
        sessionId: payload?.sessionId || null,
        turn: payload?.turn ? sanitizeTurn(payload.turn) : null,
        sessions: this.bridge.getSessions().map(toSessionSummary)
      });
      return;
    }

    if (channel === 'chat:session-updated' && payload?.id) {
      this.sendSseEvent(channel, {
        session: toSessionSummary(payload as SessionRecord),
        sessions: this.bridge.getSessions().map(toSessionSummary)
      });
      return;
    }

    if (channel === 'screen:preview' && payload?.sessionId && payload?.image) {
      const preview: LanScreenPreview = {
        sessionId: payload.sessionId,
        image: {
          id: payload.image.id,
          mimeType: payload.image.mimeType,
          width: payload.image.width,
          height: payload.image.height,
          url: toPreviewImageUrl(payload.sessionId, payload.image.id)
        }
      };
      this.sendSseEvent(channel, preview);
      return;
    }

    this.sendSseEvent(channel, payload ?? null);
  }

  public getSnapshot(): LanSnapshot {
    const sessions = this.bridge.getSessions();
    const selectedId = this.bridge.getSelectedSessionId();
    const validSelectedId = selectedId && sessions.some(s => s.id === selectedId) ? selectedId : null;

    let turns: TurnRecord[] = validSelectedId ? this.bridge.getTurns(validSelectedId) : [];
    const activeTurn = validSelectedId ? this.bridge.getActiveTurn(validSelectedId) : null;
    if (activeTurn && activeTurn.sessionId === validSelectedId) {
      const idx = turns.findIndex(t => t.id === activeTurn.id);
      if (idx >= 0) {
        turns = [...turns.slice(0, idx), activeTurn, ...turns.slice(idx + 1)];
      } else {
        turns = [...turns, activeTurn];
      }
    }

    const transcripts = validSelectedId
      ? this.bridge.getTranscripts(validSelectedId).slice(-MAX_TRANSCRIPTS_IN_SNAPSHOT)
      : [];
    const memory = validSelectedId ? this.bridge.getMemory(validSelectedId) : null;
    const rawAudio = this.bridge.getAudioState();
    const audioState = rawAudio && (!validSelectedId || rawAudio.sessionId === validSelectedId) ? rawAudio : null;

    const screenPreview: LanScreenPreview | null =
      this.screenPreviewRaw && validSelectedId && this.screenPreviewRaw.sessionId === validSelectedId
        ? {
            sessionId: this.screenPreviewRaw.sessionId,
            image: {
              id: this.screenPreviewRaw.image.id,
              mimeType: this.screenPreviewRaw.image.mimeType,
              width: this.screenPreviewRaw.image.width,
              height: this.screenPreviewRaw.image.height,
              url: toPreviewImageUrl(this.screenPreviewRaw.sessionId, this.screenPreviewRaw.image.id)
            }
          }
        : null;

    return {
      serverTime: Date.now(),
      allowControl: this.allowControl,
      selectedSessionId: validSelectedId,
      sessions: sessions.map(toSessionSummary),
      turns: turns.map(sanitizeTurn),
      activeTurnId: activeTurn?.status === 'streaming' ? activeTurn.id : null,
      transcripts,
      audioState,
      memory,
      screenBusy: this.bridge.isScreenBusy() || this.screenBusy,
      screenStage: this.screenStage,
      screenPreview,
      floating: this.bridge.getFloatingState?.()
    };
  }

  private listenOnPort(server: http.Server, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('无法获取监听端口'));
          return;
        }
        resolve(addr.port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '0.0.0.0');
    });
  }

  private disconnectAllInternal() {
    this.authorizedSessions.clear();
    this.pairAttempts.clear();
    this.globalPairFailures = 0;
    this.globalPairLockedUntil = 0;
    for (const client of [...this.sseClients.keys()]) {
      try {
        client.write(`event: lan:kicked\ndata: ${JSON.stringify({ reason: '电脑端已重置连接或断开设备' })}\n\n`);
        client.end();
      } catch {
        // 忽略向已关闭客户端写入踢出通知时的异常。
      }
    }
    this.sseClients.clear();
  }

  /**
   * 主动断开绑定到指定会话 Cookie 标识的所有活跃 SSE 长连接。
   */
  private revokeSessionSseClients(sid: string, reason = '当前连接会话已注销或过期') {
    let removed = false;
    for (const [client, meta] of [...this.sseClients.entries()]) {
      if (meta.sid === sid) {
        this.sseClients.delete(client);
        removed = true;
        try {
          client.write(`event: lan:kicked\ndata: ${JSON.stringify({ reason })}\n\n`);
          client.end();
        } catch {
          try {
            client.destroy();
          } catch {}
        }
      }
    }
    if (removed) this.emitStatus();
  }

  private enqueueToken(payload: { turnId: string; sessionId: string; token: string; timings?: TurnRecord['timings'] }) {
    const key = `${payload.sessionId}:${payload.turnId}`;
    const existing = this.tokenBuffer.get(key);
    if (existing) {
      existing.token += payload.token;
      if (payload.timings) existing.timings = payload.timings;
    } else {
      this.tokenBuffer.set(key, {
        turnId: payload.turnId,
        sessionId: payload.sessionId,
        token: payload.token,
        timings: payload.timings
      });
    }

    if (!this.tokenFlushTimer) {
      this.tokenFlushTimer = setTimeout(() => {
        this.tokenFlushTimer = null;
        this.flushTokenBuffer();
      }, this.tokenFlushMs);
    }
  }

  private flushTokenBuffer() {
    if (this.tokenFlushTimer) {
      clearTimeout(this.tokenFlushTimer);
      this.tokenFlushTimer = null;
    }
    if (this.tokenBuffer.size === 0) return;
    const entries = [...this.tokenBuffer.values()];
    this.tokenBuffer.clear();
    for (const item of entries) {
      this.sendSseEvent('chat:token', item);
    }
  }

  private writeSse(frame: string) {
    if (this.sseClients.size === 0) return;
    let removed = false;
    for (const client of [...this.sseClients.keys()]) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        removed = true;
        continue;
      }
      // 主动移除并销毁发送缓冲积压超过 1 MiB 的慢连接，防止弱网客户端耗尽主进程内存。
      if (client.writableLength > MAX_SSE_BUFFER_BYTES) {
        this.sseClients.delete(client);
        removed = true;
        try {
          client.destroy();
        } catch {}
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
        removed = true;
        try {
          client.destroy();
        } catch {}
      }
    }
    if (removed) this.emitStatus();
  }

  private sendSseEvent(event: string, data: unknown) {
    if (this.sseClients.size === 0) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    this.writeSse(frame);
  }

  private sendHeartbeat() {
    this.writeSse(': ping\n\n');
  }

  private emitStatus(status?: LanSyncStatus) {
    try {
      this.bridge.onStatusChanged?.(status ?? this.getStatus());
    } catch {
      // 状态监听器异常不应中断服务端主循环。
    }
  }

  private issueSessionCookie(): string {
    const sid = crypto.randomBytes(24).toString('base64url');
    if (this.authorizedSessions.size >= MAX_SESSIONS) {
      const oldest = this.authorizedSessions.values().next().value;
      if (oldest) {
        this.authorizedSessions.delete(oldest);
        this.revokeSessionSseClients(oldest, '配对设备数达到上限，最旧会话已被淘汰');
      }
    }
    this.authorizedSessions.add(sid);
    return `${COOKIE_NAME}=${encodeURIComponent(sid)}; HttpOnly; SameSite=Lax; Path=/`;
  }

  /** 提取并校验请求中已签发的有效会话 Cookie 标识；未命中时返回 null。 */
  private getAuthenticatedSessionId(req: http.IncomingMessage): string | null {
    if (!this.enabled || !this.token) return null;
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[COOKIE_NAME];
    return sid && this.authorizedSessions.has(sid) ? sid : null;
  }

  /**
   * 校验 API 请求是否已通过鉴权。
   * 静态令牌仅允许在入口页扫码重定向或 `/api/auth/pair` 兑换会话 Cookie，API 阶段不再放行 `?t=` 查询参数。
   */
  private isAuthenticated(req: http.IncomingMessage): boolean {
    if (!this.enabled || !this.token) return false;
    if (this.getAuthenticatedSessionId(req)) return true;

    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (bearer && safeEqual(bearer, this.token)) return true;
    }

    return false;
  }

  private clientIp(req: http.IncomingMessage): string {
    return req.socket.remoteAddress || 'unknown';
  }

  private sendJson(res: http.ServerResponse, statusCode: number, data: unknown, extraHeaders: Record<string, string> = {}) {
    const body = JSON.stringify(data);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    });
    res.end(body);
  }

  private readJsonBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (contentType.split(';')[0].trim() !== 'application/json') {
        reject(Object.assign(new Error('仅接受 application/json 请求'), { statusCode: 415 }));
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        req.destroy();
        reject(Object.assign(new Error('请求体读取超时'), { statusCode: 408 }));
      }, BODY_TIMEOUT_MS);

      const cleanup = () => clearTimeout(timer);

      req.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        // 限制请求体上限并及时销毁连接，防止异常大包耗尽主进程内存。
        if (total > MAX_BODY_BYTES) {
          settled = true;
          cleanup();
          req.destroy();
          reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        const raw = Buffer.concat(chunks).toString('utf-8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(Object.assign(new Error('无效的 JSON 请求体'), { statusCode: 400 }));
        }
      });

      req.on('error', err => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });

      // 客户端在传输完整请求体前异常断开时，立即清理超时定时器并结束 Promise，避免句柄泄漏。
      req.on('close', () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(Object.assign(new Error('客户端连接提前关闭'), { statusCode: 499 }));
      });
    });
  }

  private isAllowedRequestHost(hostHeader?: string): boolean {
    const hostname = extractHostnameFromHostHeader(hostHeader);
    if (!hostname) return false;
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') {
      return true;
    }
    return listLanInterfaces().some(iface => iface.address.toLowerCase() === hostname);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 校验 Host 请求头仅允许本机回环或局域网网卡 IPv4，阻断 DNS Rebinding 攻击。
    if (!this.isAllowedRequestHost(req.headers.host)) {
      this.sendJson(res, 403, { error: '非法 Host 请求头' });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    // 写操作存在 Origin 头时强制同源校验，阻断跨站请求伪造；无 Origin 头时放行以兼容非浏览器客户端。
    if (method !== 'GET' && method !== 'HEAD' && req.headers.origin !== undefined) {
      let sameOrigin = false;
      try {
        const originHost = new URL(String(req.headers.origin)).host.toLowerCase();
        sameOrigin = Boolean(originHost) && originHost === String(req.headers.host || '').trim().toLowerCase();
      } catch {
        sameOrigin = false;
      }
      if (!sameOrigin) {
        this.sendJson(res, 403, { error: '跨源请求被拒绝' });
        return;
      }
    }

    const rawReqUrl = req.url || '/';
    const queryIndex = rawReqUrl.indexOf('?');
    const rawPathname = queryIndex >= 0 ? rawReqUrl.slice(0, queryIndex) : rawReqUrl;
    const rawSearch = queryIndex >= 0 ? rawReqUrl.slice(queryIndex) : '';
    // 保留原始路径而不直接交给 new URL 解析，防止 `//.env` 等多斜杠路径被当作协议相对 URL 吞掉首段并绕过安全检查。
    const pathname = rawPathname || '/';
    const url = new URL(`/${rawSearch}`, `http://${req.headers.host || 'localhost'}`);

    // 扫码自动配对：将 URL 中的令牌兑换为 HttpOnly 会话 Cookie 后重定向，避免令牌停留在地址栏或历史记录中。
    if (method === 'GET' && (pathname === '/' || pathname === '/mobile.html')) {
      const queryToken = url.searchParams.get('t');
      if (queryToken && safeEqual(queryToken, this.token)) {
        const cookie = this.issueSessionCookie();
        res.writeHead(302, {
          Location: '/',
          'Set-Cookie': cookie,
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
    }

    if (pathname.startsWith('/api/')) {
      await this.handleApi(req, res, method, url, pathname);
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      this.sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    await this.serveFrontend(req, res, pathname);
  }

  private async handleApi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    _url: URL,
    pathname: string
  ): Promise<void> {
    if (pathname === '/api/auth/status' && method === 'GET') {
      const authenticated = this.isAuthenticated(req);
      this.sendJson(res, 200, {
        authenticated,
        allowControl: this.allowControl
      });
      return;
    }

    if (pathname === '/api/auth/pair' && method === 'POST') {
      const ip = this.clientIp(req);
      const now = Date.now();
      if (this.globalPairLockedUntil > now) {
        const retrySec = Math.ceil((this.globalPairLockedUntil - now) / 1000);
        this.sendJson(res, 429, { error: `配对码全局尝试次数过多，请 ${retrySec} 秒后重试` });
        return;
      }
      const attempt = this.pairAttempts.get(ip);
      // 按来源 IP 限制连续错误尝试次数，防止局域网内暴力猜测六位配对码。
      if (attempt && attempt.lockedUntil > now) {
        const retrySec = Math.ceil((attempt.lockedUntil - now) / 1000);
        this.sendJson(res, 429, { error: `配对码尝试次数过多，请 ${retrySec} 秒后重试` });
        return;
      }

      let body: any;
      try {
        body = await this.readJsonBody(req);
      } catch (err: any) {
        this.sendJson(res, err?.statusCode || 400, { error: err?.message || '请求无效' });
        return;
      }

      // 异步读取请求体后二次核验最新锁定状态与计数，封死并发请求绕过限流窗口。
      const latestNow = Date.now();
      if (this.globalPairLockedUntil > latestNow) {
        const retrySec = Math.ceil((this.globalPairLockedUntil - latestNow) / 1000);
        this.sendJson(res, 429, { error: `配对码全局尝试次数过多，请 ${retrySec} 秒后重试` });
        return;
      }
      const latestAttempt = this.pairAttempts.get(ip);
      if (latestAttempt && latestAttempt.lockedUntil > latestNow) {
        const retrySec = Math.ceil((latestAttempt.lockedUntil - latestNow) / 1000);
        this.sendJson(res, 429, { error: `配对码尝试次数过多，请 ${retrySec} 秒后重试` });
        return;
      }

      const code = String(body?.code ?? '').replace(/\s+/g, '');
      const token = String(body?.token ?? '').trim();
      const ok = (code && safeEqual(code, this.pairCode)) || (token && safeEqual(token, this.token));
      if (!ok) {
        const nextCount = (latestAttempt?.count ?? 0) + 1;
        if (this.pairAttempts.size >= 256 && !this.pairAttempts.has(ip)) {
          const oldestKey = this.pairAttempts.keys().next().value;
          if (oldestKey) this.pairAttempts.delete(oldestKey);
        }
        const lockedUntil = nextCount >= PAIR_MAX_ATTEMPTS ? latestNow + PAIR_LOCK_MS : 0;
        this.pairAttempts.set(ip, { count: nextCount >= PAIR_MAX_ATTEMPTS ? 0 : nextCount, lockedUntil });

        this.globalPairFailures += 1;
        let globalLocked = false;
        if (this.globalPairFailures >= PAIR_GLOBAL_MAX_ATTEMPTS) {
          this.globalPairFailures = 0;
          this.globalPairLockedUntil = latestNow + PAIR_GLOBAL_LOCK_MS;
          globalLocked = true;
        }

        const msg = lockedUntil
          ? '配对码错误次数过多，已锁定 60 秒'
          : globalLocked
            ? '配对码全局错误次数过多，已锁定 30 秒'
            : `配对码不正确（还可尝试 ${PAIR_MAX_ATTEMPTS - nextCount} 次）`;
        this.sendJson(res, lockedUntil || globalLocked ? 429 : 401, { error: msg });
        return;
      }

      this.pairAttempts.delete(ip);
      this.globalPairFailures = 0;
      this.globalPairLockedUntil = 0;
      const cookie = this.issueSessionCookie();
      this.sendJson(res, 200, { ok: true, allowControl: this.allowControl }, { 'Set-Cookie': cookie });
      return;
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      const cookies = parseCookies(req.headers.cookie);
      const sid = cookies[COOKIE_NAME];
      if (sid) {
        this.authorizedSessions.delete(sid);
        this.revokeSessionSseClients(sid, '当前设备已注销连接');
      }
      this.sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
      return;
    }

    if (!this.isAuthenticated(req)) {
      this.sendJson(res, 401, { error: '未配对或连接已失效，请重新扫码或输入配对码' });
      return;
    }

    if (pathname === '/api/snapshot' && method === 'GET') {
      this.sendJson(res, 200, this.getSnapshot());
      return;
    }

    if (pathname === '/api/events' && method === 'GET') {
      // SSE 长连接必须绑定已签发会话 Cookie，确保连接完整纳入会话上限淘汰、单设备注销与踢出控制。
      const sid = this.getAuthenticatedSessionId(req);
      if (!sid) {
        this.sendJson(res, 401, { error: '实时同步连接需要先完成配对并携带有效会话凭证' });
        return;
      }
      while (this.sseClients.size >= MAX_SSE_CLIENTS) {
        const oldestClient = this.sseClients.keys().next().value;
        if (!oldestClient) break;
        this.sseClients.delete(oldestClient);
        try {
          oldestClient.write(`event: lan:kicked\ndata: ${JSON.stringify({ reason: '同时在线连接数已达上限，最旧连接已断开' })}\n\n`);
          oldestClient.end();
        } catch {
          try {
            oldestClient.destroy();
          } catch {}
        }
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff'
      });
      res.flushHeaders?.();
      this.sseClients.set(res, { sid });
      this.emitStatus();
      res.write(`event: connected\ndata: ${JSON.stringify({ serverTime: Date.now(), allowControl: this.allowControl })}\n\n`);

      req.on('close', () => {
        if (this.sseClients.delete(res)) {
          this.emitStatus();
        }
      });
      return;
    }

    const citationMatch = pathname.match(/^\/api\/citations\/([^/]+)\/neighbors$/);
    if (citationMatch && method === 'GET') {
      let chunkId: string;
      try {
        chunkId = decodeURIComponent(citationMatch[1]);
      } catch {
        this.sendJson(res, 400, { error: '非法的路径参数编码' });
        return;
      }
      // 无论是否开启远程控制，均校验目标分片必须来自当前会话或允许访问的会话引用，阻断任意 chunkId 枚举越权。
      const sessions = this.bridge.getSessions();
      const selectedSid = this.bridge.getSelectedSessionId();
      const allowedSessions = this.allowControl
        ? sessions
        : sessions.filter(s => s.id === selectedSid);
      const allowedSessionIds = allowedSessions.map(s => s.id);
      if (!this.allowControl && selectedSid && !allowedSessionIds.includes(selectedSid)) {
        allowedSessionIds.push(selectedSid);
      }

      let matchedDocId: string | null = null;
      const allowedLibraryIds = new Set<string>();
      for (const s of allowedSessions) {
        for (const libId of s.libraryIds || []) allowedLibraryIds.add(libId);
      }

      for (const sid of allowedSessionIds) {
        const turns = this.bridge.getTurns(sid);
        const active = this.bridge.getActiveTurn(sid);
        const visibleTurns = active && !turns.some(t => t.id === active.id) ? [...turns, active] : turns;
        for (const turn of visibleTurns) {
          const hit = (turn.citations || []).find(c => c.chunkId === chunkId);
          if (hit) {
            matchedDocId = hit.documentId;
            break;
          }
        }
        if (matchedDocId !== null) break;
      }

      if (matchedDocId === null) {
        this.sendJson(res, 403, {
          error: this.allowControl
            ? '仅允许查看当前允许访问会话中已引用的资料片段'
            : '只读模式下仅允许查看当前会话已引用的资料片段'
        });
        return;
      }

      const rawChunks = this.bridge.getChunkNeighbors(chunkId, 1, 1);
      const chunks = rawChunks.filter(chunk => {
        if (matchedDocId && chunk.documentId === matchedDocId) return true;
        if (allowedLibraryIds.size > 0 && chunk.libraryId && allowedLibraryIds.has(chunk.libraryId)) return true;
        return !chunk.documentId && !chunk.libraryId;
      });
      this.sendJson(res, 200, { chunks });
      return;
    }

    const turnImgMatch = pathname.match(/^\/api\/turns\/([^/]+)\/([^/]+)\/images\/([^/]+)$/);
    if (turnImgMatch && method === 'GET') {
      let sessionId: string;
      let turnId: string;
      let imageId: string;
      try {
        sessionId = decodeURIComponent(turnImgMatch[1]);
        turnId = decodeURIComponent(turnImgMatch[2]);
        imageId = decodeURIComponent(turnImgMatch[3]);
      } catch {
        this.sendJson(res, 400, { error: '非法的路径参数编码' });
        return;
      }
      if (!this.allowControl && sessionId !== this.bridge.getSelectedSessionId()) {
        this.sendJson(res, 403, { error: '只读模式下仅允许查看当前选中会话的图片' });
        return;
      }
      const turn = this.bridge.getTurns(sessionId).find(t => t.id === turnId) || this.bridge.getActiveTurn(sessionId);
      const image = turn?.id === turnId ? turn.options?.images?.find(img => img.id === imageId) : undefined;
      if (!image) {
        this.sendJson(res, 404, { error: '图片不存在或已清理' });
        return;
      }
      this.sendImage(res, image);
      return;
    }

    const previewImgMatch = pathname.match(/^\/api\/preview\/([^/]+)\/([^/]+)$/);
    if (previewImgMatch && method === 'GET') {
      let sessionId: string;
      let imageId: string;
      try {
        sessionId = decodeURIComponent(previewImgMatch[1]);
        imageId = decodeURIComponent(previewImgMatch[2]);
      } catch {
        this.sendJson(res, 400, { error: '非法的路径参数编码' });
        return;
      }
      if (!this.allowControl && sessionId !== this.bridge.getSelectedSessionId()) {
        this.sendJson(res, 403, { error: '只读模式下仅允许查看当前选中会话的预览图' });
        return;
      }
      if (this.screenPreviewRaw?.sessionId === sessionId && this.screenPreviewRaw.image.id === imageId) {
        this.sendImage(res, this.screenPreviewRaw.image);
        return;
      }
      this.sendJson(res, 404, { error: '预览图已过期' });
      return;
    }

    if (pathname.startsWith('/api/actions/') && method === 'POST') {
      // 远程写操作强制要求已签发的会话 Cookie，确保操作可按会话吊销。
      if (!this.getAuthenticatedSessionId(req)) {
        this.sendJson(res, 401, { error: '写操作需要先完成配对并携带有效会话凭证' });
        return;
      }
      if (!this.allowControl) {
        this.sendJson(res, 403, { error: '电脑端当前处于只读观看模式，未开启手机远程遥控' });
        return;
      }

      let body: any;
      try {
        body = await this.readJsonBody(req);
      } catch (err: any) {
        this.sendJson(res, err?.statusCode || 400, { error: err?.message || '请求体无效' });
        return;
      }

      try {
        await this.handleControlAction(pathname, body, res);
      } catch (err: any) {
        this.sendJson(res, err?.statusCode || 400, { error: err instanceof Error ? err.message : '执行失败' });
      }
      return;
    }

    this.sendJson(res, 404, { error: '接口不存在' });
  }

  private async handleControlAction(pathname: string, body: any, res: http.ServerResponse): Promise<void> {
    const resolveSessionId = (): string => {
      const requested = typeof body?.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;
      const id = requested || this.bridge.getSelectedSessionId();
      if (!id) throw Object.assign(new Error('请先在电脑或手机端选择一个面试会话'), { statusCode: 400 });
      return id;
    };

    if (pathname === '/api/actions/session/select') {
      const sessionId = String(body?.sessionId || '').trim();
      if (!sessionId) throw Object.assign(new Error('缺少 sessionId'), { statusCode: 400 });
      this.bridge.selectSession(sessionId);
      this.sendJson(res, 200, { ok: true, snapshot: this.getSnapshot() });
      return;
    }

    if (pathname === '/api/actions/session/language') {
      const sessionId = resolveSessionId();
      const language = String(body?.language || '').trim();
      if (!(SUPPORTED_PROGRAMMING_LANGUAGES as readonly string[]).includes(language)) {
        throw Object.assign(new Error(`不支持的编程语言：${language || '(空)'}`), { statusCode: 400 });
      }
      if (!this.bridge.updateSessionLanguage) {
        throw Object.assign(new Error('当前版本暂不支持远程切换编程语言'), { statusCode: 501 });
      }
      const updated = this.bridge.updateSessionLanguage(sessionId, language);
      this.sendJson(res, 200, { ok: true, session: toSessionSummary(updated) });
      return;
    }

    if (pathname === '/api/actions/chat/ask') {
      const sessionId = resolveSessionId();
      const quickAction = body?.quickAction as LanQuickAction | undefined;
      const rawThinking = body?.thinkingMode as ThinkingMode | undefined;
      const thinkingMode: ThinkingMode | undefined =
        rawThinking && ['auto', 'fast', 'deep'].includes(rawThinking) ? rawThinking : undefined;

      if (quickAction) {
        const targetTurnId = String(body?.targetTurnId || '').trim();
        const turns = this.bridge.getTurns(sessionId);
        const target = turns.find(t => t.id === targetTurnId) || turns.at(-1);
        if (!target) throw Object.assign(new Error('当前没有可操作的回答'), { statusCode: 400 });

        const currentSession = this.bridge.getSessions().find(s => s.id === sessionId);
        const preferredLang = (currentSession?.language || 'C17').trim() || 'C17';
        let prompt = target.question;
        const options: AnswerOptions = {
          ...(target.options || {}),
          language: preferredLang,
          audioTiming: undefined
        };

        if (quickAction === 'shorten' || quickAction === 'explain') {
          if (target.status !== 'completed' || !target.answer?.trim()) {
            this.sendJson(res, 409, { error: '当前回答尚未生成完成' });
            return;
          }
          // 压缩与展开仅基于已完成文本，显式剥离原图附件避免重复上传多 MB 截图。
          options.images = undefined;
          options.imageOnly = undefined;
          if (quickAction === 'shorten') {
            prompt = `请将下面的回答压缩成一句话。问题：${target.question}。回答：${target.answer}`;
            options.action = 'shorten';
          } else {
            prompt = `请展开解释这道题。问题：${target.question}。已有回答：${target.answer}`;
            options.action = 'explain';
          }
        } else if (quickAction === 'deep_retry') {
          options.thinkingMode = 'deep';
          const hasImages = Array.isArray(target.options?.images) && target.options.images.length > 0;
          if (target.options?.imageOnly && hasImages) {
            options.imageOnly = true;
            prompt = `请解答截图中的题目；若是编程代码题，请严格使用 ${preferredLang} 语言（忽略截图右侧在线刷题平台默认显示的模板语言），按「题目理解 → 解题思路 → 完整可运行 ${preferredLang} 代码 → 复杂度与追问注意点」四段式作答。`;
          } else {
            options.imageOnly = undefined;
            if (!hasImages) options.images = undefined;
          }
        } else if (quickAction === 'retry') {
          options.thinkingMode = thinkingMode;
          const hasImages = Array.isArray(target.options?.images) && target.options.images.length > 0;
          if (target.options?.imageOnly && hasImages) {
            options.imageOnly = true;
            prompt = `请解答截图中的题目；若是编程代码题，请严格使用 ${preferredLang} 语言（忽略截图右侧在线刷题平台默认显示的模板语言），按「题目理解 → 解题思路 → 完整可运行 ${preferredLang} 代码 → 复杂度与追问注意点」四段式作答。`;
          } else {
            options.imageOnly = undefined;
            if (!hasImages) options.images = undefined;
          }
        } else {
          throw Object.assign(new Error('不支持的快捷操作'), { statusCode: 400 });
        }

        const turnId = this.bridge.submitQuestion(sessionId, prompt, options);
        this.sendJson(res, 200, { ok: true, turnId });
        return;
      }

      const question = String(body?.question ?? '').trim();
      if (!question) throw Object.assign(new Error('问题不能为空'), { statusCode: 400 });
      if (question.length > 8000) throw Object.assign(new Error('问题内容过长（最多 8000 字）'), { statusCode: 400 });

      const turnId = this.bridge.submitQuestion(sessionId, question, thinkingMode ? { thinkingMode } : {});
      this.sendJson(res, 200, { ok: true, turnId });
      return;
    }

    if (pathname === '/api/actions/chat/cancel') {
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : this.bridge.getSelectedSessionId() || undefined;
      const turnId = typeof body?.turnId === 'string' && body.turnId.trim() ? body.turnId.trim() : undefined;
      this.bridge.cancelGeneration(turnId, sessionId);
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/api/actions/screen/capture') {
      const sessionId = resolveSessionId();
      const mode: 'interactive' | 'fullscreen' = body?.mode === 'interactive' ? 'interactive' : 'fullscreen';
      const result = await this.bridge.captureAndAsk(mode, sessionId);
      this.sendJson(res, 200, { ok: true, cancelled: !result, result });
      return;
    }

    if (pathname === '/api/actions/audio/control') {
      const action = body?.action;
      if (!['toggle', 'stop', 'self', 'auto', 'immediate'].includes(action)) {
        throw Object.assign(new Error('不支持的音频控制动作'), { statusCode: 400 });
      }
      const value = typeof body?.value === 'boolean' ? body.value : undefined;
      const result = this.bridge.controlAudio(action, value);
      if (!result.ok) {
        this.sendJson(res, 409, { error: result.message || '当前无法执行音频操作' });
        return;
      }
      this.sendJson(res, 200, { ok: true, message: result.message, audioState: this.bridge.getAudioState() });
      return;
    }

    if (pathname === '/api/actions/memory/update') {
      const sessionId = resolveSessionId();
      const expectedRevision = Number(body?.expectedRevision);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
        throw Object.assign(new Error('缺少有效的 expectedRevision'), { statusCode: 400 });
      }
      const currentProject = String(body?.currentProject ?? '');
      const text = typeof body?.text === 'string' ? body.text : undefined;
      const removeId = typeof body?.removeId === 'string' && body.removeId.trim() ? body.removeId.trim() : undefined;
      const memory = this.bridge.updateMemory(sessionId, { expectedRevision, currentProject, text, removeId });
      this.sendJson(res, 200, { ok: true, memory });
      return;
    }

    if (pathname === '/api/actions/memory/reset') {
      const sessionId = resolveSessionId();
      const expectedRevision = Number(body?.expectedRevision);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
        throw Object.assign(new Error('缺少有效的 expectedRevision'), { statusCode: 400 });
      }
      const memory = this.bridge.resetMemory(sessionId, expectedRevision);
      this.sendJson(res, 200, { ok: true, memory });
      return;
    }

    if (pathname === '/api/actions/floating/config') {
      if (!this.bridge.updateFloatingConfig) {
        throw Object.assign(new Error('当前版本暂不支持远程调节悬浮窗'), { statusCode: 501 });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw Object.assign(new Error('无效的悬浮窗配置参数'), { statusCode: 400 });
      }
      if (body.mode !== undefined && body.mode !== 'card' && body.mode !== 'ghost') {
        throw Object.assign(new Error('不支持的悬浮窗模式'), { statusCode: 400 });
      }
      if (body.textColor !== undefined && !isValidHexColor(body.textColor)) {
        throw Object.assign(new Error('颜色格式必须为 #RRGGBB'), { statusCode: 400 });
      }
      const floating = this.bridge.updateFloatingConfig(body as FloatingConfigPatch);
      this.sendJson(res, 200, { ok: true, floating });
      return;
    }

    if (pathname === '/api/actions/floating/reset') {
      if (!this.bridge.resetFloatingConfig) {
        throw Object.assign(new Error('当前版本暂不支持重置悬浮窗'), { statusCode: 501 });
      }
      const floating = this.bridge.resetFloatingConfig();
      this.sendJson(res, 200, { ok: true, floating });
      return;
    }

    if (pathname === '/api/actions/floating/scroll') {
      if (!this.bridge.scrollFloating) {
        throw Object.assign(new Error('当前版本暂不支持远程滚动悬浮窗'), { statusCode: 501 });
      }
      const action = sanitizeScrollAction(body);
      if (!action) {
        throw Object.assign(new Error('无效的悬浮窗滚动指令'), { statusCode: 400 });
      }
      this.bridge.scrollFloating(action);
      this.sendJson(res, 200, { ok: true });
      return;
    }

    this.sendJson(res, 404, { error: '遥控接口不存在' });
  }

  private sendImage(res: http.ServerResponse, image: ImageAttachment) {
    const allowedMime = ['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType) ? image.mimeType : 'application/octet-stream';
    const buffer = Buffer.from(image.base64, 'base64');
    res.writeHead(200, {
      'Content-Type': allowedMime,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(buffer);
  }

  private async serveFrontend(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    if (this.devServerUrl) {
      await this.proxyToDevServer(req, res, pathname === '/' ? '/mobile.html' : pathname);
      return;
    }

    if (!this.staticDir) {
      this.sendJson(res, 503, { error: '手机端静态资源未配置' });
      return;
    }

    let decodedPathname: string;
    try {
      decodedPathname = decodeURIComponent(pathname);
    } catch {
      this.sendJson(res, 400, { error: '非法的请求路径编码' });
      return;
    }
    if (decodedPathname.includes('\0')) {
      this.sendJson(res, 400, { error: '非法的请求路径' });
      return;
    }

    const root = path.resolve(this.staticDir);
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      this.sendJson(res, 503, { error: '手机端静态资源目录不可用' });
      return;
    }

    const relativeTarget = decodedPathname === '/' ? 'mobile.html' : decodedPathname.replace(/^[\\/]+/, '');
    const resolved = path.resolve(root, relativeTarget);
    const rel = path.relative(root, resolved);
    // 拦截目录穿越请求，确保只能读取静态根目录内的构建产物。
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      this.sendJson(res, 403, { error: '禁止访问该路径' });
      return;
    }

    let filePath = resolved;
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      // 仅对无扩展名的页面导航回退至 SPA 入口，避免缺失静态资源被误返 HTML。
      if (!path.extname(relativeTarget)) {
        filePath = path.join(root, 'mobile.html');
      } else {
        this.sendJson(res, 404, { error: '资源不存在' });
        return;
      }
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_BY_EXT[ext];
    if (!contentType || !fs.existsSync(filePath)) {
      this.sendJson(res, 404, { error: '资源不存在' });
      return;
    }

    // 通过真实路径校验阻断静态目录内部符号链接逃逸到宿主敏感文件。
    let realFilePath: string;
    try {
      realFilePath = fs.realpathSync(filePath);
    } catch {
      this.sendJson(res, 404, { error: '资源不存在' });
      return;
    }
    const realRel = path.relative(realRoot, realFilePath);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      this.sendJson(res, 403, { error: '禁止访问该路径' });
      return;
    }

    const content = fs.readFileSync(realFilePath);
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Length': String(content.length),
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff'
    };
    if (ext === '.html') {
      headers['X-Frame-Options'] = 'DENY';
      headers['Content-Security-Policy'] = HTML_CONTENT_SECURITY_POLICY;
    }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : content);
  }

  private proxyToDevServer(req: http.IncomingMessage, res: http.ServerResponse, targetPath: string): Promise<void> {
    return new Promise(resolve => {
      let decodedTarget = targetPath;
      try {
        decodedTarget = decodeURIComponent(targetPath);
      } catch {
        this.sendJson(res, 400, { error: '非法的请求路径编码' });
        resolve();
        return;
      }
      if (decodedTarget.includes('\0')) {
        this.sendJson(res, 400, { error: '非法的请求路径' });
        resolve();
        return;
      }

      const slashUnified = decodedTarget.replace(/\\/g, '/');
      const rawSegments = slashUnified.split('/');
      const prefixed = slashUnified.startsWith('/') ? slashUnified : `/${slashUnified}`;
      const normalizedPath = path.posix.normalize(prefixed);
      const lowerNormalized = normalizedPath.toLowerCase();
      const normalizedSegments = lowerNormalized.split('/').filter(Boolean);

      // 使用归一化路径彻底阻断目录穿越、任意路径段 .env/.git 敏感文件及 Vite /@fs 磁盘读取。
      const hasTraversal = rawSegments.includes('..') || normalizedSegments.includes('..') || lowerNormalized.includes('..');
      const hasSensitiveSegment = normalizedSegments.some(seg => seg.startsWith('.env') || seg.startsWith('.git'));
      const hasFsPrefix =
        lowerNormalized === '/@fs' || lowerNormalized.startsWith('/@fs/') || lowerNormalized.includes('/@fs/');

      const isAllowedDevAsset =
        lowerNormalized === '/mobile.html' ||
        lowerNormalized === '/@react-refresh' ||
        lowerNormalized === '/favicon.ico' ||
        lowerNormalized === '/src/index.css' ||
        lowerNormalized.startsWith('/src/renderer/') ||
        lowerNormalized.startsWith('/src/mobile/') ||
        lowerNormalized.startsWith('/src/components/') ||
        lowerNormalized.startsWith('/src/services/') ||
        lowerNormalized.startsWith('/node_modules/.vite/') ||
        lowerNormalized.startsWith('/@vite/') ||
        lowerNormalized.startsWith('/@id/') ||
        lowerNormalized.startsWith('/assets/');

      const rawReqUrl = req.url || '/';
      const queryIndex = rawReqUrl.indexOf('?');
      const rawSearch = queryIndex >= 0 ? rawReqUrl.slice(queryIndex) : '';
      const searchParams = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
      const hasRawQuery = [...searchParams.keys()].some(key => key.toLowerCase() === 'raw');
      const isRendererSourcePath =
        lowerNormalized.startsWith('/src/renderer/') ||
        lowerNormalized.startsWith('/src/mobile/') ||
        lowerNormalized.startsWith('/src/components/') ||
        lowerNormalized.startsWith('/src/services/');

      if (hasTraversal || hasSensitiveSegment || hasFsPrefix || !isAllowedDevAsset || (hasRawQuery && !isRendererSourcePath)) {
        this.sendJson(res, 403, { error: '禁止访问敏感开发路径' });
        resolve();
        return;
      }

      const upstreamBase = new URL(this.devServerUrl);
      const upstreamPath = normalizedPath + (lowerNormalized === '/mobile.html' ? '' : rawSearch);

      const proxyReq = http.request(
        {
          hostname: upstreamBase.hostname,
          port: upstreamBase.port || 80,
          path: upstreamPath,
          method: req.method || 'GET',
          headers: {
            host: upstreamBase.host,
            accept: req.headers.accept || '*/*',
            'accept-encoding': 'identity'
          },
          timeout: 15_000
        },
        proxyRes => {
          proxyRes.on('error', () => {
            if (!res.headersSent) this.sendJson(res, 502, { error: '开发服务器响应中断' });
            else res.destroy();
            resolve();
          });
          const headers = { ...proxyRes.headers };
          delete headers['content-security-policy'];
          res.writeHead(proxyRes.statusCode || 200, headers);
          proxyRes.pipe(res);
          proxyRes.on('end', () => resolve());
        }
      );

      res.once('close', () => {
        proxyReq.destroy();
        resolve();
      });

      proxyReq.on('timeout', () => {
        proxyReq.destroy();
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          this.sendJson(res, 504, { error: '开发服务器响应超时' });
        }
        resolve();
      });

      proxyReq.on('error', () => {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          this.sendJson(res, 502, { error: '无法连接前端开发服务器' });
        }
        resolve();
      });

      proxyReq.end();
    });
  }
}
