/** @fileoverview 局域网移动端同步服务的状态、快照与控制协议类型定义。 */

import type {
  AnsweringStrategy,
  CitationSnapshot,
  PromptStyle,
  SessionMemory,
  ThinkingMode,
  TranscriptRecord,
  TurnRecord
} from '../main/types';
/** @fileoverview 局域网移动端同步服务的状态、快照与控制协议类型定义。 */

import type { FloatingState } from './floating';

/** 本机可供局域网同步绑定的网卡地址选项。 */
export interface LanInterfaceOption {
  name: string;
  address: string;
  virtual: boolean;
  preferred: boolean;
}

/** 本机防火墙对局域网同步端口的放行检测状态。 */
export interface LanFirewallStatus {
  platform: 'win32' | 'other';
  state: 'not_needed' | 'allowed' | 'blocked' | 'unknown';
  message: string;
  checkedAt: number | null;
}

/** 局域网移动端同步服务的运行状态与配对信息。 */
export interface LanSyncStatus {
  enabled: boolean;
  port: number;
  selectedAddress: string;
  interfaces: LanInterfaceOption[];
  url: string;
  pairUrl: string;
  pairCode: string;
  allowControl: boolean;
  connectedClients: number;
  qrSvg: string;
  startedAt: number | null;
  firewall: LanFirewallStatus;
  error?: string;
}

/** 同步到移动端的当前音频监听状态。 */
export interface LanAudioState {
  sessionId: string;
  captureId: string;
  running: boolean;
  auto: boolean;
  paused: boolean;
  selfSpeaking: boolean;
  pending: number;
  text: string;
  phase: string;
}

/** 面向移动端轻量化传输的图片资源引用（以 URL 替代内联 base64）。 */
export interface LanImageRef {
  id: string;
  mimeType: string;
  width?: number;
  height?: number;
  url: string;
}

/** 裁剪掉大体积内联图片与引用全文后的问答记录。 */
export interface LanTurnRecord extends Omit<TurnRecord, 'options' | 'citations'> {
  options?: Omit<NonNullable<TurnRecord['options']>, 'images'> & {
    images?: LanImageRef[];
  };
  citations: Omit<CitationSnapshot, 'fullText'>[];
}

/** 推送给移动端的会话摘要信息。 */
export interface LanSessionSummary {
  id: string;
  title: string;
  targetRole?: string;
  strategy: AnsweringStrategy;
  promptStyle: PromptStyle;
  thinkingMode?: ThinkingMode;
  language?: string;
  createdAt: number;
  updatedAt: number;
}

/** 截屏提问流程的阶段状态事件。 */
export interface LanScreenStage {
  stage: string;
  sessionId?: string;
  width?: number;
  height?: number;
  at: number;
}

/** 截屏完成后供移动端预览的图片信息。 */
export interface LanScreenPreview {
  sessionId: string;
  image: LanImageRef;
}

/** 移动端初始化或重连时拉取的完整同步快照。 */
export interface LanSnapshot {
  serverTime: number;
  allowControl: boolean;
  selectedSessionId: string | null;
  sessions: LanSessionSummary[];
  turns: LanTurnRecord[];
  activeTurnId: string | null;
  transcripts: TranscriptRecord[];
  audioState: LanAudioState | null;
  memory: SessionMemory | null;
  screenBusy: boolean;
  screenStage: LanScreenStage | null;
  screenPreview: LanScreenPreview | null;
  floating?: FloatingState;
}

/** 移动端可触发的快捷回答追问动作。 */
export type LanQuickAction = 'shorten' | 'explain' | 'retry' | 'deep_retry';
