/** @fileoverview 验证局域网同步服务器的鉴权配对、SSE 实时合并推送、远程控制、悬浮窗调参及防火墙编排。 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { LanSyncServer, type LanSyncBridge } from '../src/main/services/lanSyncServer';
import {
  DEFAULT_FLOATING_CONFIG,
  DEFAULT_FLOATING_SCROLL,
  activeFloatingOpacity,
  sanitizeFloatingConfig,
  type FloatingState
} from '../src/shared/floating';
import type { SessionMemory, SessionRecord, TranscriptRecord, TurnRecord } from '../src/main/types';

/** 创建临时静态资源目录，包含移动端页面与脚本夹具。 */
function createTempStaticDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-lan-static-'));
  fs.writeFileSync(path.join(dir, 'mobile.html'), '<!doctype html><html><body>MOBILE_OK</body></html>', 'utf-8');
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log("ok");', 'utf-8');
  return dir;
}

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
  json: any;
}

/** 封装本地回环 HTTP 请求并返回原始字节、文本与可选解析后的 JSON。 */
function httpRequest(
  port: number,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: options.method || 'GET',
        headers: options.headers || {}
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const text = body.toString('utf-8');
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            // 允许非 JSON 响应体，此时 json 保持为 null。
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, body, text, json });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** 从 Set-Cookie 响应头提取键值对并校验 HttpOnly 属性。 */
function extractCookie(headers: http.IncomingHttpHeaders): string {
  const setCookie = headers['set-cookie'];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(first, 'expected Set-Cookie header');
  assert.ok(first.includes('HttpOnly'), 'cookie must be HttpOnly');
  return first.split(';')[0];
}

/** 建立 SSE 长连接并提供按事件名等待与连接关闭控制句柄。 */
function openSse(port: number, cookie: string): {
  events: Array<{ event: string; data: any }>;
  waitFor: (eventName: string, timeoutMs?: number) => Promise<any>;
  closed: Promise<void>;
  close: () => void;
} {
  const events: Array<{ event: string; data: any }> = [];
  const waiters: Array<{ eventName: string; resolve: (data: any) => void }> = [];
  let buffer = '';
  let reqRef: http.ClientRequest | null = null;
  let resolveClosed!: () => void;
  const closed = new Promise<void>(r => {
    resolveClosed = r;
  });

  reqRef = http.request(
    {
      hostname: '127.0.0.1',
      port,
      path: '/api/events',
      method: 'GET',
      headers: { Cookie: cookie }
    },
    res => {
      res.setEncoding('utf-8');
      res.on('data', chunk => {
        buffer += chunk;
        while (buffer.includes('\n\n')) {
          const idx = buffer.indexOf('\n\n');
          const rawFrame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!rawFrame.trim() || rawFrame.startsWith(':')) continue;
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of rawFrame.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          let parsed: any = dataLines.join('\n');
          try {
            parsed = JSON.parse(parsed);
          } catch {
            // 非 JSON 数据保留原始文本。
          }
          events.push({ event: eventName, data: parsed });
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].eventName === eventName) {
              const w = waiters.splice(i, 1)[0];
              w.resolve(parsed);
            }
          }
        }
      });
      res.on('end', () => resolveClosed());
      res.on('close', () => resolveClosed());
    }
  );
  reqRef.on('error', () => resolveClosed());
  reqRef.end();

  return {
    events,
    closed,
    close: () => reqRef?.destroy(),
    waitFor: (eventName: string, timeoutMs = 4000) => {
      const existing = events.find(e => e.event === eventName);
      if (existing) return Promise.resolve(existing.data);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`SSE timeout waiting for ${eventName}`)), timeoutMs);
        waiters.push({
          eventName,
          resolve: data => {
            clearTimeout(timer);
            resolve(data);
          }
        });
      });
    }
  };
}

async function run() {
  const staticDir = createTempStaticDir();
  const samplePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const sampleBase64 = samplePngBytes.toString('base64');

  const sessions: SessionRecord[] = [
    {
      id: 's1',
      title: '字节一面',
      targetRole: '前端工程师',
      libraryIds: ['lib1'],
      strategy: 'docs_and_general',
      promptStyle: 'standard',
      createdAt: 1000,
      updatedAt: 1000
    },
    {
      id: 's2',
      title: '腾讯二面',
      targetRole: '全栈开发',
      libraryIds: ['lib1'],
      strategy: 'docs_and_general',
      promptStyle: 'standard',
      createdAt: 2000,
      updatedAt: 2000
    }
  ];

  let selectedSessionId: string | null = 's1';
  const turnsBySession: Record<string, TurnRecord[]> = {
    s1: [
      {
        id: 't1',
        sessionId: 's1',
        role: 'assistant',
        question: '讲讲事件循环',
        answer: '微任务优先于宏任务。',
        status: 'completed',
        options: {
          images: [{ id: 'img1', base64: sampleBase64, mimeType: 'image/png', width: 100, height: 100 }]
        },
        citations: [
          {
            id: 'c1',
            citationIndex: 1,
            chunkId: 'chunk1',
            documentId: 'doc1',
            fileName: 'resume.pdf',
            page: 1,
            sectionPath: '项目A',
            snippet: '事件循环摘要',
            fullText: 'SECRET_SHOULD_NOT_BE_IN_SNAPSHOT'
          }
        ],
        createdAt: 1500
      }
    ],
    s2: []
  };

  let activeTurn: TurnRecord | null = {
    id: 't2',
    sessionId: 's1',
    role: 'assistant',
    question: '讲讲 Fiber',
    answer: 'React Fiber 是可中断',
    status: 'streaming',
    citations: [],
    createdAt: 1600
  };

  let memory: SessionMemory = {
    sessionId: 's1',
    revision: 1,
    currentProject: '音频助手',
    entries: [],
    updatedAt: 1000
  };

  const transcripts: TranscriptRecord[] = [
    {
      id: 'tr1',
      sessionId: 's1',
      captureId: 'cap1',
      sequence: 0,
      source: 'system',
      text: '讲讲 React Fiber 的原理',
      status: 'completed',
      createdAt: 1550
    }
  ];

  const actionLog: Array<{ type: string; payload: any }> = [];

  let floatingState: FloatingState = {
    ...DEFAULT_FLOATING_CONFIG,
    opacity: DEFAULT_FLOATING_CONFIG.cardOpacity,
    visible: true,
    clickThrough: false,
    scroll: { ...DEFAULT_FLOATING_SCROLL }
  };

  let serverRef: LanSyncServer | null = null;

  const bridge: LanSyncBridge = {
    getSelectedSessionId: () => selectedSessionId,
    getSessions: () => sessions,
    getTurns: sid => turnsBySession[sid] || [],
    getActiveTurn: sid => (activeTurn && (!sid || activeTurn.sessionId === sid) ? activeTurn : null),
    getTranscripts: sid => transcripts.filter(t => t.sessionId === sid),
    getMemory: () => memory,
    getAudioState: () => ({
      sessionId: 's1',
      captureId: 'cap1',
      running: true,
      auto: true,
      paused: false,
      selfSpeaking: false,
      pending: 0,
      text: '正在听题',
      phase: '正在收音'
    }),
    getChunkNeighbors: chunkId => [
      {
        id: chunkId,
        documentId: 'doc1',
        documentVersion: 1,
        libraryId: 'lib1',
        sectionPath: '项目A',
        pageStart: 1,
        pageEnd: 1,
        ordinal: 0,
        sourceStart: 0,
        sourceEnd: 10,
        text: '完整邻近上下文内容',
        contentHash: 'h1',
        tokenEstimate: 10,
        createdAt: 1000
      }
    ],
    isScreenBusy: () => false,
    selectSession: sid => {
      if (!sessions.some(s => s.id === sid)) throw new Error('会话不存在');
      selectedSessionId = sid;
      actionLog.push({ type: 'selectSession', payload: sid });
    },
    updateSessionLanguage: (sid, language) => {
      const target = sessions.find(s => s.id === sid);
      if (!target) throw new Error('会话不存在');
      target.language = language;
      target.updatedAt = Date.now();
      actionLog.push({ type: 'updateSessionLanguage', payload: { sid, language } });
      return target;
    },
    submitQuestion: (sid, question, options) => {
      actionLog.push({ type: 'submitQuestion', payload: { sid, question, options } });
      return 't_new';
    },
    cancelGeneration: (turnId, sessionId) => {
      actionLog.push({ type: 'cancelGeneration', payload: { turnId, sessionId } });
    },
    captureAndAsk: async (mode, sid) => {
      actionLog.push({ type: 'captureAndAsk', payload: { mode, sid } });
      return { question: '截图题目', turnId: 't_cap' };
    },
    updateMemory: (sid, payload) => {
      if (payload.expectedRevision !== memory.revision) {
        throw new Error('记忆已更新，请刷新后重试');
      }
      memory = {
        ...memory,
        sessionId: sid,
        revision: memory.revision + 1,
        currentProject: payload.currentProject,
        entries: payload.text
          ? [
              ...memory.entries,
              {
                id: 'm1',
                project: payload.currentProject || '未归类',
                kind: 'fact',
                text: payload.text,
                source: { type: 'user', id: 'manual' },
                confirmed: true,
                updatedAt: Date.now()
              }
            ]
          : memory.entries
      };
      return memory;
    },
    resetMemory: (_sid, expectedRevision) => {
      if (expectedRevision !== memory.revision) throw new Error('revision mismatch');
      memory = { ...memory, revision: memory.revision + 1, currentProject: '', entries: [] };
      return memory;
    },
    controlAudio: (action, value) => {
      actionLog.push({ type: 'controlAudio', payload: { action, value } });
      return { ok: true, message: `audio:${action}` };
    },
    getFloatingState: () => floatingState,
    updateFloatingConfig: patch => {
      const prevMode = floatingState.mode;
      const nextCfg = sanitizeFloatingConfig(patch, floatingState);
      const nextClickThrough =
        typeof patch.clickThrough === 'boolean'
          ? patch.clickThrough
          : prevMode !== nextCfg.mode
            ? nextCfg.mode === 'ghost'
            : floatingState.clickThrough;
      floatingState = {
        ...floatingState,
        ...nextCfg,
        opacity: activeFloatingOpacity(nextCfg),
        visible: typeof patch.visible === 'boolean' ? patch.visible : floatingState.visible,
        clickThrough: nextClickThrough
      };
      serverRef?.handleBroadcast('window:floating-state', [floatingState]);
      return floatingState;
    },
    resetFloatingConfig: () => {
      floatingState = {
        ...DEFAULT_FLOATING_CONFIG,
        opacity: DEFAULT_FLOATING_CONFIG.cardOpacity,
        visible: floatingState.visible,
        clickThrough: false,
        scroll: floatingState.scroll
      };
      serverRef?.handleBroadcast('window:floating-state', [floatingState]);
      return floatingState;
    },
    scrollFloating: action => {
      actionLog.push({ type: 'scrollFloating', payload: action });
      return true;
    }
  };

  const server = new LanSyncServer(bridge, {
    port: 0,
    staticDir,
    tokenFlushMs: 30,
    heartbeatMs: 5000
  });
  serverRef = server;

  try {
    // 1. 初始状态为未启动。
    const initial = server.getStatus();
    assert.equal(initial.enabled, false);
    assert.equal(initial.qrSvg, '');
    assert.equal(initial.pairCode, '');

    // 2. 启动服务并生成二维码与配对码。
    const started = await server.start();
    assert.equal(started.enabled, true);
    assert.ok(started.port > 0);
    assert.match(started.pairCode, /^\d{6}$/);
    assert.ok(started.qrSvg.startsWith('<svg'));
    const token = new URL(started.pairUrl).searchParams.get('t');
    assert.ok(token && token.length >= 20);

    // 3. 拦截未鉴权的 API 访问。
    const unauthSnap = await httpRequest(started.port, '/api/snapshot');
    assert.equal(unauthSnap.status, 401);
    const unauthAsk = await httpRequest(started.port, '/api/actions/chat/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'hi' })
    });
    assert.equal(unauthAsk.status, 401);

    // 4. 正常返回移动端 HTML，并拦截路径穿越请求。
    const htmlRes = await httpRequest(started.port, '/');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('MOBILE_OK'));
    const traversalRes = await httpRequest(started.port, '/..%2F..%2Fpackage.json');
    assert.ok(traversalRes.status === 403 || traversalRes.status === 404);

    // 5. 扫码自动配对返回 302 重定向并签发 HttpOnly Cookie。
    const qrRes = await httpRequest(started.port, `/?t=${encodeURIComponent(token)}`);
    assert.equal(qrRes.status, 302);
    assert.equal(qrRes.headers.location, '/');
    const cookie = extractCookie(qrRes.headers);

    // 6. 快照包含实时活动轮次，同时剥离内联 base64 与引用全文。
    const snapRes = await httpRequest(started.port, '/api/snapshot', { headers: { Cookie: cookie } });
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.json.selectedSessionId, 's1');
    assert.equal(snapRes.json.turns.length, 2);
    assert.equal(snapRes.json.activeTurnId, 't2');
    assert.equal(snapRes.json.turns[1].answer, 'React Fiber 是可中断');
    assert.equal(snapRes.json.turns[0].citations[0].fullText, undefined);
    const imgRef = snapRes.json.turns[0].options.images[0];
    assert.equal(imgRef.base64, undefined);
    assert.ok(imgRef.url.startsWith('/api/turns/'));

    // 7. 二进制图片端点与引用邻近上下文接口。
    const imgRes = await httpRequest(started.port, imgRef.url, { headers: { Cookie: cookie } });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers['content-type'], 'image/png');
    assert.deepEqual(imgRes.body, samplePngBytes);

    const citeRes = await httpRequest(started.port, '/api/citations/chunk1/neighbors', { headers: { Cookie: cookie } });
    assert.equal(citeRes.status, 200);
    assert.equal(citeRes.json.chunks[0].text, '完整邻近上下文内容');

    // 8. SSE 连接、高频 token 合并及 chat:complete 前的严格顺序保证。
    const sse = openSse(started.port, cookie);
    await sse.waitFor('connected');
    assert.equal(server.getStatus().connectedClients, 1);

    server.handleBroadcast('chat:token', [{ turnId: 't2', sessionId: 's1', token: '的' }]);
    server.handleBroadcast('chat:token', [{ turnId: 't2', sessionId: 's1', token: '链表' }]);
    server.handleBroadcast('chat:token', [{ turnId: 't2', sessionId: 's1', token: '架构。' }]);
    activeTurn = { ...activeTurn!, answer: 'React Fiber 是可中断的链表架构。', status: 'completed' };
    server.handleBroadcast('chat:complete', [{ turnId: 't2', sessionId: 's1', turn: activeTurn }]);

    await sse.waitFor('chat:complete');
    const tokenEvents = sse.events.filter(e => e.event === 'chat:token');
    assert.equal(tokenEvents.length, 1, 'rapid tokens should coalesce into one SSE event');
    assert.equal(tokenEvents[0].data.token, '的链表架构。');
    const tokenIdx = sse.events.findIndex(e => e.event === 'chat:token');
    const completeIdx = sse.events.findIndex(e => e.event === 'chat:complete');
    assert.ok(tokenIdx < completeIdx, 'flushed tokens must arrive before chat:complete');

    // 截图预览仅推送轻量 URL，客户端按 URL 拉取二进制图片。
    server.handleBroadcast('screen:preview', [
      { sessionId: 's1', image: { id: 'prev1', base64: sampleBase64, mimeType: 'image/png', width: 200, height: 120 } }
    ]);
    const previewEvt = await sse.waitFor('screen:preview');
    assert.equal(previewEvt.image.base64, undefined);
    const prevImgRes = await httpRequest(started.port, previewEvt.image.url, { headers: { Cookie: cookie } });
    assert.equal(prevImgRes.status, 200);
    assert.deepEqual(prevImgRes.body, samplePngBytes);

    // 9. 双向远程控制动作与 CSRF Content-Type 校验。
    const badCt = await httpRequest(started.port, '/api/actions/chat/ask', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'text/plain' },
      body: '{"question":"test"}'
    });
    assert.equal(badCt.status, 415);

    const askRes = await httpRequest(started.port, '/api/actions/chat/ask', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '讲讲 Vue 响应式', thinkingMode: 'deep' })
    });
    assert.equal(askRes.status, 200);
    assert.equal(askRes.json.turnId, 't_new');

    const shortenRes = await httpRequest(started.port, '/api/actions/chat/ask', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ quickAction: 'shorten', targetTurnId: 't1' })
    });
    assert.equal(shortenRes.status, 200);
    assert.equal(actionLog.at(-1)?.payload.options.action, 'shorten');

    const capRes = await httpRequest(started.port, '/api/actions/screen/capture', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'fullscreen' })
    });
    assert.equal(capRes.status, 200);
    assert.equal(capRes.json.cancelled, false);

    const audioRes = await httpRequest(started.port, '/api/actions/audio/control', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'immediate' })
    });
    assert.equal(audioRes.status, 200);

    // 切换编程语言并双向广播。
    const badLang = await httpRequest(started.port, '/api/actions/session/language', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'Brainfuck' })
    });
    assert.equal(badLang.status, 400);

    const langRes = await httpRequest(started.port, '/api/actions/session/language', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'Python' })
    });
    assert.equal(langRes.status, 200);
    assert.equal(langRes.json.session.language, 'Python');
    server.handleBroadcast('chat:session-updated', [sessions[0]]);
    const sessUpdEvt = await sse.waitFor('chat:session-updated');
    assert.equal(sessUpdEvt.session.language, 'Python');

    // 会话记忆乐观并发版本号锁。
    const memOk = await httpRequest(started.port, '/api/actions/memory/update', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 1, currentProject: '音频助手', text: '延迟优化30%' })
    });
    assert.equal(memOk.status, 200);
    assert.equal(memOk.json.memory.revision, 2);

    const memStale = await httpRequest(started.port, '/api/actions/memory/update', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 1, currentProject: '音频助手', text: '旧版本覆盖' })
    });
    assert.equal(memStale.status, 400);

    // 9.5 通过 LAN API 与 SSE 进行悬浮窗隐身配置、参数校验、滚动及重置。
    const snapBeforeFloat = await httpRequest(started.port, '/api/snapshot', { headers: { Cookie: cookie } });
    assert.equal(snapBeforeFloat.json.floating.mode, 'card');

    const floatEvtPromise = sse.waitFor('window:floating-state');
    const floatPatchRes = await httpRequest(started.port, '/api/actions/floating/config', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'ghost',
        opacity: 0.35,
        textColor: '#6a9955',
        fontSize: 13,
        blur: 0.4,
        codeOnly: true
      })
    });
    assert.equal(floatPatchRes.status, 200);
    assert.equal(floatPatchRes.json.floating.mode, 'ghost');
    assert.equal(floatPatchRes.json.floating.ghostOpacity, 0.35);
    assert.equal(floatPatchRes.json.floating.textColor, '#6a9955');
    assert.equal(floatPatchRes.json.floating.clickThrough, true);
    assert.equal(floatPatchRes.json.floating.codeOnly, true);
    const floatEvt = await floatEvtPromise;
    assert.equal(floatEvt.mode, 'ghost');
    assert.equal(floatEvt.textColor, '#6a9955');

    const badColorRes = await httpRequest(started.port, '/api/actions/floating/config', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ textColor: 'red;background:url(evil)' })
    });
    assert.equal(badColorRes.status, 400);

    const badModeRes = await httpRequest(started.port, '/api/actions/floating/config', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'invalid' })
    });
    assert.equal(badModeRes.status, 400);

    const scrollPageRes = await httpRequest(started.port, '/api/actions/floating/scroll', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'page', delta: 0.8 })
    });
    assert.equal(scrollPageRes.status, 200);
    const scrollRatioRes = await httpRequest(started.port, '/api/actions/floating/scroll', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ratio', value: 0.5 })
    });
    assert.equal(scrollRatioRes.status, 200);
    const badScrollRes = await httpRequest(started.port, '/api/actions/floating/scroll', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'unknown' })
    });
    assert.equal(badScrollRes.status, 400);
    assert.ok(actionLog.some(a => a.type === 'scrollFloating' && a.payload.type === 'page'));
    assert.ok(actionLog.some(a => a.type === 'scrollFloating' && a.payload.type === 'ratio'));

    const floatResetRes = await httpRequest(started.port, '/api/actions/floating/reset', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(floatResetRes.status, 200);
    assert.equal(floatResetRes.json.floating.mode, 'card');
    assert.equal(floatResetRes.json.floating.clickThrough, false);

    // 10. 只读模式拦截全部写操作并通知已连接客户端。
    server.setAllowControl(false);
    const cfgEvt = await sse.waitFor('lan:config');
    assert.equal(cfgEvt.allowControl, false);

    const blockedAsk = await httpRequest(started.port, '/api/actions/chat/ask', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '不允许提问' })
    });
    assert.equal(blockedAsk.status, 403);

    const blockedLang = await httpRequest(started.port, '/api/actions/session/language', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'C17' })
    });
    assert.equal(blockedLang.status, 403);

    const blockedFloat = await httpRequest(started.port, '/api/actions/floating/config', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'ghost' })
    });
    assert.equal(blockedFloat.status, 403);

    const blockedScroll = await httpRequest(started.port, '/api/actions/floating/scroll', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'page', delta: 0.8 })
    });
    assert.equal(blockedScroll.status, 403);

    // 11. 配对码认证成功与暴力枚举限流锁定。
    const pairOk = await httpRequest(started.port, '/api/auth/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: started.pairCode })
    });
    assert.equal(pairOk.status, 200);
    extractCookie(pairOk.headers);

    for (let i = 0; i < 4; i++) {
      const fail = await httpRequest(started.port, '/api/auth/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '000000' })
      });
      assert.equal(fail.status, 401);
    }
    const locked = await httpRequest(started.port, '/api/auth/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '000000' })
    });
    assert.equal(locked.status, 429);

    // 12. 重置凭证立即吊销旧会话并踢出活跃 SSE 客户端。
    server.regenerateCredentials();
    await sse.waitFor('lan:kicked');
    await sse.closed;
    assert.equal(server.getStatus().connectedClients, 0);

    const revokedSnap = await httpRequest(started.port, '/api/snapshot', { headers: { Cookie: cookie } });
    assert.equal(revokedSnap.status, 401);

    // 13. 优雅停止服务并释放端口。
    const stopped = await server.stop();
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.port, 0);

    // 14. 自动防火墙检测与一次性提权放行编排。
    let fwAllowed = false;
    let inspectCalls = 0;
    let ensureCalls = 0;
    const fwServer = new LanSyncServer(bridge, {
      port: 0,
      staticDir,
      autoEnsureFirewall: true,
      firewall: {
        inspect: async () => {
          inspectCalls++;
          return {
            platform: 'win32',
            state: fwAllowed ? 'allowed' : 'blocked',
            message: fwAllowed ? '已放行' : '未放行',
            checkedAt: Date.now()
          };
        },
        ensure: async () => {
          ensureCalls++;
          fwAllowed = true;
          return {
            ok: true,
            status: { platform: 'win32', state: 'allowed', message: '已放行', checkedAt: Date.now() }
          };
        }
      }
    });
    try {
      await fwServer.start();
      await new Promise(r => setTimeout(r, 50));
      assert.equal(inspectCalls, 1);
      assert.equal(ensureCalls, 1);
      assert.equal(fwServer.getStatus().firewall.state, 'allowed');
      // 重启时检测到已放行，不应再次触发 UAC 提权弹窗。
      await fwServer.stop();
      await fwServer.start();
      await new Promise(r => setTimeout(r, 50));
      assert.equal(ensureCalls, 1, 'should not re-prompt when already allowed');
    } finally {
      await fwServer.stop();
    }

    console.log('ALL LAN SYNC TESTS PASSED (14/14 scenarios)');
  } finally {
    await server.stop();
    fs.rmSync(staticDir, { recursive: true, force: true });
  }
}

run().catch(err => {
  console.error('LAN SYNC TEST FAILED:', err);
  process.exit(1);
});
