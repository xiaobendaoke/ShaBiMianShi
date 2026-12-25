/**
 * @fileoverview 全项目深度审计缺陷（P0 / P1 / P2）专项回归验收测试套件，
 * 覆盖 ReDoS 防护、口述下标兼容、DOCX/TXT/PDF 解析边界、跨库解绑、倒排/向量鲁棒性、
 * 双轨音频隔离、会话记忆脱敏、最小化窗口保护、未读翻题保持及局域网安全加固。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { isFiller, isUnfinishedClause, mergeTranscript, speechViolation } from '../src/shared/interview';
import { ProviderService } from '../src/main/services/providerService';
import { parseDocx } from '../src/main/parsers/docxParser';
import { parseTxt } from '../src/main/parsers/txtParser';
import { parsePdf } from '../src/main/parsers/pdfParser';
import { KeywordIndex } from '../src/main/indexing/keywordIndex';
import { VectorIndex } from '../src/main/indexing/vectorIndex';
import { AppDatabase } from '../src/main/db/database';
import { IngestionQueue } from '../src/main/services/ingestionQueue';
import { AudioSessionService } from '../src/main/services/audioSession';
import { CaptureCoordinator } from '../src/main/services/captureCoordinator';
import { isClearStandaloneTechOrCodeQuestion } from '../src/main/services/projectFocus';
import { recentContext, verifiedMemoryPatch } from '../src/main/services/sessionMemory';
import { TurnNavigation } from '../src/renderer/src/turnNavigation';
import { LanSyncServer, type LanSyncBridge } from '../src/main/services/lanSyncServer';
import { DEFAULT_FLOATING_CONFIG, DEFAULT_FLOATING_SCROLL } from '../src/shared/floating';
import type { ProviderProfile, SessionMemory, TurnRecord } from '../src/main/types';

/** 发送本地 HTTP 测试请求并返回状态码、头与 JSON。 */
function httpReq(
  port: number,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: opts.method || 'GET',
        headers: opts.headers || {}
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          let json: any = null;
          try {
            json = JSON.parse(raw);
          } catch {
            // 非 JSON 响应保持为 null。
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, json });
        });
      }
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** 构造包含流式标志（flags=0x08、本地头 compressedSize=0）及前置空目录项的最小合法 ZIP（模拟流式 DOCX）。 */
function buildStreamingDocxZip(documentXml: string): Buffer {
  const entries = [
    { name: 'word/', data: Buffer.alloc(0), method: 0 },
    { name: 'word/document.xml', data: zlib.deflateRawSync(Buffer.from(documentXml, 'utf-8')), uncompLen: Buffer.byteLength(documentXml), method: 8 }
  ];
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    // 置第 3 位流式 Data Descriptor 标志，且本地头压缩大小故意填 0。
    local.writeUInt16LE(entry.method === 8 ? 0x0008 : 0, 6);
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt32LE(0, 18);
    local.writeUInt32LE(0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const desc = entry.method === 8 ? Buffer.alloc(12) : Buffer.alloc(0);
    if (entry.method === 8) {
      desc.writeUInt32LE(0, 0);
      desc.writeUInt32LE(entry.data.length, 4);
      desc.writeUInt32LE(entry.uncompLen || 0, 8);
    }

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.method === 8 ? 0x0008 : 0, 8);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.uncompLen ?? entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, entry.data, desc);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + entry.data.length + desc.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

async function run() {
  // 1. P0-4: ReDoS 防护（连续 36 个重复语气词 + 非填充词必须在毫秒级返回）。
  const redosStart = Date.now();
  const adversarial = '嗯，'.repeat(36) + '请问死锁的条件是什么';
  assert.equal(isFiller(adversarial), false);
  assert.equal(isUnfinishedClause('我其实看了你的简历哈，' + '嗯，'.repeat(36) + '请问'), false);
  assert.ok(Date.now() - redosStart < 50, 'ReDoS input must finish under 50ms');

  // 2. P0-5 & P2-6b: 口述数组下标兼容、末次重试保留正文与跨片句末标点去重。
  assert.equal(speechViolation('在 C 语言里，`arr[0]` 等价于 `*arr`，而 `buf[64]` 在传参时会退化为指针。'), false);
  assert.equal(speechViolation('根据资料记载延迟为 12ms [资料1]。'), true);
  assert.equal(speechViolation('## 原理总结\n协程切换开销更小。'), true);
  assert.equal(mergeTranscript('请讲一下你在8295项目里。', '项目里是怎么做量化的？'), '请讲一下你在8295项目里是怎么做量化的？');

  const origFetch = globalThis.fetch;
  let chatCalls = 0;
  globalThis.fetch = (async () => {
    chatCalls++;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '## 标题\n即使第二次模型仍带了小标题，也不应整轮报错丢弃。' }, finish_reason: 'stop' }]
      }),
      { headers: { 'content-type': 'application/json' } }
    );
  }) as any;
  try {
    const svc = new ProviderService({ getKey: () => 'k' } as any);
    const prof = { id: 'p', modelChat: 'deepseek-chat', baseUrl: 'https://fixture.invalid/v1', timeoutMs: 2000 } as ProviderProfile;
    let finalAnswer = '';
    let finalErr: Error | undefined;
    await svc.streamChat(prof, '什么是协程', [], 'docs_and_general', [], {
      onReset: () => {},
      onToken: () => {},
      onComplete: ans => { finalAnswer = ans; },
      onError: err => { finalErr = err; }
    });
    assert.equal(chatCalls, 2);
    assert.equal(finalErr, undefined, 'Second attempt format imperfection must not discard valid answer');
    assert.ok(finalAnswer.includes('不应整轮报错丢弃'));
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. P0-7 & P1-6 & P0-8: 流式 DOCX 回退与实体解码、TXT 编号列表保留、加密/损坏 PDF 拦截。
  const streamZip = buildStreamingDocxZip(
    '<w:document><w:body><w:p><w:r><w:t>vector&lt;int&gt;</w:t><w:tab/><w:t>a &amp;&amp; b</w:t></w:r></w:p></w:body></w:document>'
  );
  const parsedDocx = await parseDocx(streamZip);
  assert.ok(parsedDocx.text.includes('vector<int>\ta && b'));

  const txtRes = parseTxt(
    Buffer.from(
      '1. 单帧推理延迟从 48ms 降至 14ms\n2. 内存带宽占用下降 42%\n3. 2024.06 字节跳动实习经历\n',
      'utf-8'
    )
  );
  assert.ok(txtRes.sections.some(s => s.content.includes('48ms 降至 14ms')));
  assert.ok(txtRes.sections.some(s => s.content.includes('42%')));
  assert.ok(txtRes.sections.some(s => s.content.includes('2024.06')));

  await assert.rejects(() => parsePdf(Buffer.from('NOT_A_PDF_BINARY_DATA')), /无效或已损坏/);
  await assert.rejects(
    () => parsePdf(Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /Standard >>\nendobj\ntrailer\n<< /Encrypt 1 0 R >>\n%%EOF')),
    /加密/
  );

  // 4. P1-7 & P1-13: 删文档清理倒排空词项不阻断二元回退、VectorIndex 拦截零向量与 NaN。
  const kw = new KeywordIndex();
  kw.addChunk({
    id: 'c1', documentId: 'd1', documentVersion: 1, libraryId: 'lib1', sectionPath: '一',
    pageStart: null, pageEnd: null, ordinal: 0, sourceStart: 0, sourceEnd: 10,
    text: '实现了零拷贝池架构', contentHash: 'h1', tokenEstimate: 10, createdAt: 1
  }, ['lib1']);
  kw.addChunk({
    id: 'c2', documentId: 'd2', documentVersion: 1, libraryId: 'lib2', sectionPath: '一',
    pageStart: null, pageEnd: null, ordinal: 0, sourceStart: 0, sourceEnd: 10,
    text: '采用零拷贝减少内存带宽', contentHash: 'h2', tokenEstimate: 10, createdAt: 1
  }, ['lib2']);
  // 跨库检索 lib2 时，lib1 中的“零拷贝池”不得屏蔽 lib2 的二元拆词回退。
  assert.equal(kw.search('零拷贝池', ['lib2']).length, 1);
  kw.removeChunk('c1');
  assert.equal(kw.search('零拷贝池', ['lib2']).length, 1);

  const vi = new VectorIndex();
  assert.throws(() => vi.addVector('z', ['lib1'], [0, 0, 0]), /零向量|范数/);
  vi.addVector('v1', ['lib1'], [1, 0, 0]);
  assert.deepEqual(vi.search([0, 0, 0], ['lib1'], 5), []);
  assert.deepEqual(vi.search([Number.NaN, 1, 0], ['lib1'], 5), []);
  assert.deepEqual(vi.search([1, 0, 0], ['lib1'], 0), []);

  // 5. P1-5: 跨库共享同哈希文档单库解绑不误删其他库，同库同名更新不留双版本幽灵。
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-audit-fix-'));
  const db = new AppDatabase(path.join(tmpDir, 'test.db'));
  const storageDir = path.join(tmpDir, 'docs');
  const kIdx = new KeywordIndex();
  const vIdx = new VectorIndex();
  const queue = new IngestionQueue(db, kIdx, vIdx, storageDir);
  db.saveLibrary({ id: 'libA', name: '库A', description: '', docCount: 0, createdAt: 1, updatedAt: 1 });
  db.saveLibrary({ id: 'libB', name: '库B', description: '', docCount: 0, createdAt: 1, updatedAt: 1 });

  const sharedFile = path.join(tmpDir, 'resume.md');
  fs.writeFileSync(sharedFile, '# 个人项目\n\n独有标记 UNIQUEOLD901，版本一延迟 50ms。', 'utf-8');
  queue.addFiles([sharedFile], 'libA');
  queue.addFiles([sharedFile], 'libB');
  while (queue.getStats().queued > 0 || queue.getStats().processing > 0) {
    await new Promise(r => setTimeout(r, 20));
  }
  const sharedDoc = db.getDocuments('libA')[0];
  assert.ok(sharedDoc);
  queue.deleteDocument(sharedDoc.id, 'libB');
  assert.equal(db.getDocuments('libB').length, 0);
  assert.equal(db.getDocuments('libA').length, 1);
  assert.equal(kIdx.search('UNIQUEOLD901', ['libA']).length, 1);
  assert.equal(kIdx.search('UNIQUEOLD901', ['libB']).length, 0);

  // 同库导入同名但修改过内容的文件，旧版 50ms 应被替换而不并存。
  fs.writeFileSync(sharedFile, '# 个人项目\n\n独有标记 UNIQUENEW902，版本二延迟 15ms。', 'utf-8');
  queue.addFiles([sharedFile], 'libA');
  while (queue.getStats().queued > 0 || queue.getStats().processing > 0) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(db.getDocuments('libA').length, 1);
  assert.equal(kIdx.search('UNIQUEOLD901', ['libA']).length, 0);
  assert.equal(kIdx.search('UNIQUENEW902', ['libA']).length, 1);
  db.close();

  // 6. P1-8: 双轨（both）模式下麦克风报错或说话不清空系统轨待答文本。
  const submittedBoth: string[] = [];
  let micShouldFail = true;
  let callOrder = 0;
  const audioSvc = new AudioSessionService(
    async () => {
      callOrder++;
      if (callOrder === 2 && micShouldFail) throw new Error('mic failed');
      return '请讲一下死锁的四个必要条件';
    },
    () => {},
    () => {},
    (_s, q) => submittedBoth.push(q),
    () => false
  );
  const capId = audioSvc.start('s_both', 1, 'both', true);
  const speechFrame = Float32Array.from({ length: 1600 }, (_, i) => Math.sin(i * 0.1) * 0.3);
  const silenceFrame = new Float32Array(1600);
  for (let i = 0; i < 6; i++) audioSvc.frame(1, capId, 'system', speechFrame);
  for (let i = 0; i < 6; i++) audioSvc.frame(1, capId, 'system', silenceFrame);
  for (let i = 0; i < 6; i++) audioSvc.frame(1, capId, 'microphone', speechFrame);
  for (let i = 0; i < 6; i++) audioSvc.frame(1, capId, 'microphone', silenceFrame);
  await new Promise(r => setTimeout(r, 50));
  (audioSvc as any).capture.lastVoice = 0;
  (audioSvc as any).flush();
  assert.equal(submittedBoth.length, 1);
  assert.equal(submittedBoth[0], '请讲一下死锁的四个必要条件');
  audioSvc.stop();

  // 7. P1-11 & P1-12 & P1-10 & P2-10: 项目型号路由、记忆空值与数字边界脱敏、最小化窗口保护、停留翻题未读计数。
  assert.equal(isClearStandaloneTechOrCodeQuestion('讲一下RK3588的零拷贝'), false);
  assert.equal(isClearStandaloneTechOrCodeQuestion('讲一下深蓝车机的音频架构'), false);
  assert.equal(isClearStandaloneTechOrCodeQuestion('什么是互斥锁'), true);

  const emptyMem: SessionMemory = { sessionId: 's', revision: 0, currentProject: 'RK3588项目', entries: [], updatedAt: 1 };
  assert.equal(verifiedMemoryPatch(emptyMem, null, [], '问题').currentProject, 'RK3588项目');
  const draftTurn: TurnRecord = {
    id: 't1', sessionId: 's', role: 'assistant', question: '延迟多少',
    answer: '我在 RK3588 项目（2024 年）把延迟降到了 3 ms，吞吐提升 20%。',
    status: 'completed',
    answerPolicyVersion: 2,
    citations: [{ id: 'c', citationIndex: 1, chunkId: 'ck', documentId: 'd', fileName: 'a.md', page: null, sectionPath: '一', snippet: 'RK3588 平台 2024 立项' }],
    createdAt: 1
  };
  const scrubbed = recentContext([draftTurn], true)[0].draft || '';
  assert.ok(!scrubbed.includes('3 ms'), 'Unverified 3 ms must not bypass check via RK3588 substring');
  assert.ok(!scrubbed.includes('20%'), 'Unverified 20% must not bypass check via 2024 substring');

  const winLog: string[] = [];
  const minWin = {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => true, isFocused: () => false,
    hide: () => winLog.push('min-hide'), showInactive: () => winLog.push('min-show'), focus: () => {}
  };
  const coord = new CaptureCoordinator(() => [minWin as any], () => {});
  await coord.run(async () => 'ok');
  assert.deepEqual(winLog, [], 'Minimized window must not be restored onto desktop after capture');

  const nav = new TurnNavigation();
  nav.pause([{ id: '1' }, { id: '2' }], '1');
  assert.equal(nav.unread([{ id: '1' }, { id: '2' }, { id: '3' }]), 1);
  // 在停留态继续点选旧题 2 时，未读的新题 3 必须保留未读计数 1。
  nav.pause([{ id: '1' }, { id: '2' }, { id: '3' }], '2');
  assert.equal(nav.unread([{ id: '1' }, { id: '2' }, { id: '3' }]), 1);

  // 8. P0-11 & P0-12: LanSyncServer 并发配对锁定、DNS Rebinding Host 拦截与免预检 CSRF 拦截。
  const staticDir = path.join(tmpDir, 'static');
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'mobile.html'), '<html>ok</html>', 'utf-8');
  const bridge: LanSyncBridge = {
    getSelectedSessionId: () => null, getSessions: () => [], getTurns: () => [], getActiveTurn: () => null,
    getTranscripts: () => [], getMemory: s => ({ sessionId: s, revision: 0, currentProject: '', entries: [], updatedAt: 1 }),
    getAudioState: () => null, getChunkNeighbors: () => [], isScreenBusy: () => false,
    selectSession: () => {}, updateSessionLanguage: () => null, submitQuestion: () => 't',
    cancelGeneration: () => {}, captureAndAsk: async () => null,
    updateMemory: s => ({ sessionId: s, revision: 1, currentProject: '', entries: [], updatedAt: 1 }),
    resetMemory: s => ({ sessionId: s, revision: 1, currentProject: '', entries: [], updatedAt: 1 }),
    controlAudio: () => ({ ok: true, message: 'ok' }),
    getFloatingState: () => ({ ...DEFAULT_FLOATING_CONFIG, opacity: 0.9, visible: false, clickThrough: false, scroll: { ...DEFAULT_FLOATING_SCROLL } }),
    updateFloatingConfig: () => ({ ...DEFAULT_FLOATING_CONFIG, opacity: 0.9, visible: false, clickThrough: false, scroll: { ...DEFAULT_FLOATING_SCROLL } }),
    resetFloatingConfig: () => ({ ...DEFAULT_FLOATING_CONFIG, opacity: 0.9, visible: false, clickThrough: false, scroll: { ...DEFAULT_FLOATING_SCROLL } }),
    scrollFloating: () => false
  };
  const lan = new LanSyncServer(bridge, { port: 52191, staticDir, autoEnsureFirewall: false });
  const status = await lan.start();
  try {
    // 非法 Host 头（DNS Rebinding）必须返回 403。
    const badHost = await httpReq(status.port, '/api/auth/status', { headers: { Host: 'evil.attacker.com' } });
    assert.equal(badHost.status, 403);

    // 伪装子串的 text/plain 免预检 CSRF 请求必须被 415 拒绝。
    const csrfAttempt = await httpReq(status.port, '/api/auth/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; x=application/json' },
      body: JSON.stringify({ code: '000000' })
    });
    assert.equal(csrfAttempt.status, 415);

    // 跨源 Origin 请求必须返回 403。
    const crossOrigin = await httpReq(status.port, '/api/auth/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:3000' },
      body: JSON.stringify({ code: '000000' })
    });
    assert.equal(crossOrigin.status, 403);

    // 并发 8 次错误配对请求必须触发 429 锁定，不能因 TOCTOU 全部返回 401。
    const pairResponses = await Promise.all(
      Array.from({ length: 8 }, () =>
        httpReq(status.port, '/api/auth/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: '000000' })
        })
      )
    );
    assert.ok(pairResponses.some(r => r.status === 429), 'Concurrent wrong pair codes must trigger 429 lock');
  } finally {
    await lan.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL AUDIT FIXES REGRESSION TESTS PASSED (8/8 groups)');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
