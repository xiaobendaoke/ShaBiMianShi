/** @fileoverview 手机联动端的 HTTP API 封装与局域网剪贴板辅助函数。 */

import type { ChunkRecord, SessionMemory, ThinkingMode } from '../../../main/types';
import type { FloatingConfigPatch, FloatingScrollAction, FloatingState } from '../../../shared/floating';
import type { LanAudioState, LanQuickAction, LanSessionSummary, LanSnapshot } from '../../../shared/lanSync';

/** 表示当前手机端未配对或会话凭证已失效（HTTP 401）。 */
export class UnauthorizedError extends Error {
  constructor(message = '未配对或连接已失效，请重新输入配对码') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

/** 携带同源 Cookie 与超时控制（默认 20 秒）发起 JSON 请求，并统一转换鉴权与错误响应。 */
async function requestJson<T>(url: string, init?: RequestInit, timeoutMs = 20_000): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...init,
      signal: controller.signal,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers || {})
      }
    });

    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      throw new UnauthorizedError(data?.error);
    }
    if (!res.ok) {
      throw new Error(data?.error || `请求失败 (${res.status})`);
    }
    return data as T;
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error('网络超时，请检查手机与电脑是否仍在同一局域网');
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

/** 安全复制文本到剪贴板，优先使用 Clipboard API，并在受限环境下回退到 `execCommand`。 */
export async function copyTextSafe(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 非 HTTPS 局域网来源常会禁用 navigator.clipboard，因此回退到下方兼容方案。
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/** 手机端与电脑端局域网服务交互的全部 REST 接口集合。 */
export const mobileApi = {
  getAuthStatus: (timeoutMs = 4000) =>
    requestJson<{ authenticated: boolean; allowControl: boolean }>('/api/auth/status', undefined, timeoutMs),

  pair: (code: string) =>
    requestJson<{ ok: boolean; allowControl: boolean }>('/api/auth/pair', {
      method: 'POST',
      body: JSON.stringify({ code })
    }),

  logout: () =>
    requestJson<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
      body: JSON.stringify({})
    }),

  getSnapshot: () => requestJson<LanSnapshot>('/api/snapshot'),

  getCitationNeighbors: (chunkId: string) =>
    requestJson<{ chunks: ChunkRecord[] }>(`/api/citations/${encodeURIComponent(chunkId)}/neighbors`),

  selectSession: (sessionId: string) =>
    requestJson<{ ok: boolean; snapshot: LanSnapshot }>('/api/actions/session/select', {
      method: 'POST',
      body: JSON.stringify({ sessionId })
    }),

  setSessionLanguage: (sessionId: string, language: string) =>
    requestJson<{ ok: boolean; session: LanSessionSummary }>('/api/actions/session/language', {
      method: 'POST',
      body: JSON.stringify({ sessionId, language })
    }),

  askQuestion: (payload: {
    sessionId?: string;
    question?: string;
    thinkingMode?: ThinkingMode;
    quickAction?: LanQuickAction;
    targetTurnId?: string;
  }) =>
    requestJson<{ ok: boolean; turnId: string }>('/api/actions/chat/ask', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  cancelGeneration: (payload: { sessionId?: string; turnId?: string }) =>
    requestJson<{ ok: boolean }>('/api/actions/chat/cancel', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  captureScreen: (payload: { mode: 'fullscreen' | 'interactive'; sessionId?: string }) =>
    // 电脑端交互框选截屏与识题耗时较长，放宽超时至 120s 避免误报超时。
    requestJson<{ ok: boolean; cancelled: boolean }>(
      '/api/actions/screen/capture',
      {
        method: 'POST',
        body: JSON.stringify(payload)
      },
      120_000
    ),

  controlAudio: (action: 'toggle' | 'stop' | 'self' | 'auto' | 'immediate', value?: boolean) =>
    requestJson<{ ok: boolean; message?: string; audioState: LanAudioState | null }>('/api/actions/audio/control', {
      method: 'POST',
      body: JSON.stringify({ action, value })
    }),

  updateMemory: (payload: {
    sessionId?: string;
    expectedRevision: number;
    currentProject: string;
    text?: string;
    removeId?: string;
  }) =>
    requestJson<{ ok: boolean; memory: SessionMemory }>('/api/actions/memory/update', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  resetMemory: (payload: { sessionId?: string; expectedRevision: number }) =>
    requestJson<{ ok: boolean; memory: SessionMemory }>('/api/actions/memory/reset', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  updateFloatingConfig: (patch: FloatingConfigPatch) =>
    requestJson<{ ok: boolean; floating: FloatingState }>('/api/actions/floating/config', {
      method: 'POST',
      body: JSON.stringify(patch)
    }),

  resetFloatingConfig: () =>
    requestJson<{ ok: boolean; floating: FloatingState }>('/api/actions/floating/reset', {
      method: 'POST',
      body: JSON.stringify({})
    }),

  scrollFloating: (action: FloatingScrollAction) =>
    requestJson<{ ok: boolean }>('/api/actions/floating/scroll', {
      method: 'POST',
      body: JSON.stringify(action)
    })
};
