/**
 * @fileoverview 验证 Pi 风格面试 Agent 引擎的不可变系统前缀、Append-Only 多轮缓存对齐、
 * 会话级 RAG 分片去重增量注入、按需记忆抽取门控、阈值自动 Compaction、
 * 主流厂商 Usage/缓存命中解析及不支持 `stream_options` 网关的自动降级。
 */

import assert from 'node:assert/strict';
import {
  InterviewAgentManager,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  type AgentChunkInput,
  type AgentDocCatalogItem
} from '../src/main/services/interviewAgent';
import { answerPolicy } from '../src/shared/interview';
import { scrubUnverifiedDraftMetrics } from '../src/main/services/sessionMemory';
import { extractTokenUsage, readChatResponse } from '../src/main/services/modelResponse';
import { ProviderService } from '../src/main/services/providerService';
import type { ProviderProfile, SessionMemory, SessionRecord, TurnRecord } from '../src/main/types';

async function run() {
  const manager = new InterviewAgentManager();
  const session: SessionRecord = {
    id: 'sess_pi_1',
    title: '嵌入式端侧 AI 面试',
    libraryIds: ['lib_main'],
    targetRole: '嵌入式AI部署工程师',
    jobDescription: '负责 RK3588 与高通 8295 NPU 推理部署与延迟优化。',
    strategy: 'docs_and_general',
    promptStyle: 'standard',
    projectFacts: '主导 RK3588 YOLOv11n 零拷贝部署。',
    createdAt: 1,
    updatedAt: 1
  };
  const docs: AgentDocCatalogItem[] = [
    { id: 'doc_rk', fileName: 'RK3588YOLOv11n.md', title: 'RK3588 实时视觉检测系统' },
    { id: 'doc_resume', fileName: '候选人简历.pdf', title: '个人简历' }
  ];
  const scopedDocIds = new Set(['doc_rk', 'doc_resume']);
  const memory: SessionMemory = {
    sessionId: session.id,
    revision: 1,
    currentProject: 'RK3588YOLOv11n',
    entries: [],
    updatedAt: 1
  };
  const chunk1: AgentChunkInput = {
    chunkId: 'ck_rk_1',
    documentId: 'doc_rk',
    citationIndex: 1,
    fileName: 'RK3588YOLOv11n.md',
    sectionPath: '性能优化 > 零拷贝',
    text: '采用 V4L2 + RGA 硬件预处理配合 RKNN NPU 推理，单帧推理延迟由 48ms 降至 14ms，端到端帧率稳定在 65 FPS。'.repeat(10)
  };
  const chunk2: AgentChunkInput = {
    chunkId: 'ck_rk_2',
    documentId: 'doc_rk',
    citationIndex: 2,
    fileName: 'RK3588YOLOv11n.md',
    sectionPath: '故障排查 > INT8 量化',
    text: 'INT8 量化初期精度下降，通过扩充 200 张代表性校准集将召回率恢复至 96.4%。'.repeat(8)
  };

  // 1. 第 1 轮首次命中 chunk1：完整注入 chunk1 原文，并作为稳定资料消息对置于历史末尾。
  const p1 = manager.buildTurnPrompt({
    session,
    question: '介绍一下你的 RK3588 零拷贝优化',
    rawQuestion: '介绍一下你的 RK3588 零拷贝优化',
    style: 'standard',
    options: {},
    focusReason: '本题项目标识匹配',
    focusDocumentIds: ['doc_rk'],
    singleFocusName: 'RK3588YOLOv11n',
    documents: docs,
    scopedDocumentIds: scopedDocIds,
    completedTurns: [],
    scopedMemory: memory,
    chunks: [chunk1]
  });
  assert.equal(p1.savedChunkCount, 0);
  assert.equal(p1.newChunks.length, 1);
  assert.equal(p1.conversation.length, 2);
  assert.ok(p1.conversation[0].content.includes('48ms 降至 14ms'));

  const turn1: TurnRecord = {
    id: 't1',
    sessionId: session.id,
    role: 'assistant',
    question: '介绍一下你的 RK3588 零拷贝优化',
    answer: '我用 V4L2 配合 RGA 硬件做预处理，把单帧推理延迟从 48ms 降到了 14ms。',
    status: 'completed',
    answerPolicyVersion: 2,
    citations: [{ id: 'c1', citationIndex: 1, chunkId: 'ck_rk_1', documentId: 'doc_rk', fileName: chunk1.fileName, page: null, sectionPath: chunk1.sectionPath, snippet: chunk1.text.slice(0, 100), fullText: chunk1.text }],
    retrieval: { documentIds: ['doc_rk'], contextDocumentIds: ['doc_rk'], name: 'RK3588YOLOv11n', reason: '本题项目标识匹配', anchor: '', omitted: [], items: [] },
    createdAt: 10
  };
  manager.commitTurn({
    sessionId: session.id,
    turn: turn1,
    question: turn1.question,
    answer: turn1.answer,
    payload: p1,
    contextDocumentIds: ['doc_rk']
  });

  // 2. 第 2 轮追问再次命中 chunk1 + 新增 chunk2：
  //    - stableSystem 与第 1 轮逐字节完全一致；
  //    - conversation 前 2 条（第 1 轮资料对）与第 1 轮逐字节完全一致（从第 2 轮起直接命中前缀缓存）；
  //    - chunk1 不再重复发送全文，统计 savedChunkCount === 1 且 savedChars === chunk1.text.length。
  const p2 = manager.buildTurnPrompt({
    session,
    question: 'INT8 量化精度掉点怎么解决的？',
    rawQuestion: 'INT8 量化精度掉点怎么解决的？',
    style: 'standard',
    options: {},
    focusReason: '连续追问继承上一题项目',
    focusDocumentIds: ['doc_rk'],
    singleFocusName: 'RK3588YOLOv11n',
    documents: docs,
    scopedDocumentIds: scopedDocIds,
    completedTurns: [turn1],
    scopedMemory: memory,
    chunks: [chunk1, chunk2]
  });
  assert.equal(p2.stableSystem, p1.stableSystem, 'System prefix must stay byte-identical across turns');
  assert.deepEqual(p2.conversation.slice(0, 2), p1.conversation, 'Turn-1 docs pair must stay byte-identical for KV cache');
  assert.equal(p2.savedChunkCount, 1);
  assert.equal(p2.savedChars, chunk1.text.length);
  assert.equal(p2.newChunks.length, 1);
  assert.equal(p2.newChunks[0].chunkId, 'ck_rk_2');
  assert.ok(p2.turnSystem.includes('沿用前文已提供的'));
  assert.ok(!p2.newDocsMessage.includes('48ms 降至 14ms'), 'Already-injected chunk1 must not be resent');

  const turn2: TurnRecord = {
    id: 't2',
    sessionId: session.id,
    role: 'assistant',
    question: 'INT8 量化精度掉点怎么解决的？',
    answer: '通过把校准集扩充到 200 张代表性样本，把召回率恢复到了 96.4%。',
    status: 'completed',
    answerPolicyVersion: 2,
    citations: [{ id: 'c2', citationIndex: 2, chunkId: 'ck_rk_2', documentId: 'doc_rk', fileName: chunk2.fileName, page: null, sectionPath: chunk2.sectionPath, snippet: chunk2.text.slice(0, 100), fullText: chunk2.text }],
    retrieval: { documentIds: ['doc_rk'], contextDocumentIds: ['doc_rk'], name: 'RK3588YOLOv11n', reason: '连续追问继承上一题项目', anchor: '', omitted: [], items: [] },
    createdAt: 20
  };
  manager.commitTurn({
    sessionId: session.id,
    turn: turn2,
    question: turn2.question,
    answer: turn2.answer,
    payload: p2,
    contextDocumentIds: ['doc_rk']
  });

  // 3. 按需记忆抽取门控：纯通用八股跳过；首次分片放行；同分片重复追问跳过；显式用户纠偏放行。
  const skipGeneral = manager.planMemoryExtraction({
    sessionId: session.id,
    intent: 'general_tech',
    options: {},
    isCorrection: false,
    sources: [{ id: 'ck_rk_1', type: 'document', text: chunk1.text }]
  });
  assert.equal(skipGeneral.shouldRun, false);

  const firstExtract = manager.planMemoryExtraction({
    sessionId: session.id,
    intent: 'project_or_resume',
    options: {},
    isCorrection: false,
    sources: [{ id: 'ck_rk_1', type: 'document', text: chunk1.text }]
  });
  assert.equal(firstExtract.shouldRun, true);
  assert.equal(firstExtract.sources.length, 1);
  firstExtract.markExtracted();

  const repeatSkip = manager.planMemoryExtraction({
    sessionId: session.id,
    intent: 'project_or_resume',
    options: {},
    isCorrection: false,
    sources: [{ id: 'ck_rk_1', type: 'document', text: chunk1.text }]
  });
  assert.equal(repeatSkip.shouldRun, false, 'Already-extracted chunks must skip redundant extractMemory LLM call');

  const correctionRun = manager.planMemoryExtraction({
    sessionId: session.id,
    intent: 'project_or_resume',
    options: {},
    isCorrection: true,
    sources: [
      { id: 'ck_rk_1', type: 'document', text: chunk1.text },
      { id: 'user-correction', type: 'user', text: '更正：帧率是 68 FPS' }
    ]
  });
  assert.equal(correctionRun.shouldRun, true);
  assert.equal(correctionRun.sources.length, 1, 'Only incremental correction source should be sent');

  // 4. 默认 1M 上下文窗口下 14 轮不触发压缩以最大化前缀缓存；自定义小窗口（16K）时触发高低水位迟滞压缩并回收旧分片。
  assert.equal(DEFAULT_CONTEXT_WINDOW_TOKENS, 1_000_000);
  const allCompleted: TurnRecord[] = [turn1, turn2];
  let defaultWindowCompacted = 0;
  for (let i = 3; i <= 14; i++) {
    const q = `第 ${i} 轮追问部署细节`;
    const pi = manager.buildTurnPrompt({
      session, question: q, rawQuestion: q, style: 'standard', options: {},
      focusReason: '连续追问继承上一题项目', focusDocumentIds: ['doc_rk'], singleFocusName: 'RK3588YOLOv11n',
      documents: docs, scopedDocumentIds: scopedDocIds, completedTurns: allCompleted, scopedMemory: memory, chunks: []
    });
    defaultWindowCompacted += pi.compactedTurns;
    const ti: TurnRecord = {
      id: `t${i}`, sessionId: session.id, role: 'assistant', question: q, answer: `第 ${i} 轮回答。`,
      status: 'completed', answerPolicyVersion: 2, citations: [],
      retrieval: { documentIds: ['doc_rk'], contextDocumentIds: ['doc_rk'], name: 'RK3588YOLOv11n', reason: '', anchor: '', omitted: [], items: [] },
      createdAt: i * 10
    };
    manager.commitTurn({ sessionId: session.id, turn: ti, question: q, answer: ti.answer, payload: pi, contextDocumentIds: ['doc_rk'] });
    allCompleted.push(ti);
  }
  assert.equal(defaultWindowCompacted, 0, 'Default 1M context window must not prematurely compact 14 turns');

  const pCompact = manager.buildTurnPrompt({
    session, question: '再回顾一下最初的零拷贝延迟', rawQuestion: '再回顾一下最初的零拷贝延迟', style: 'standard', options: {},
    focusReason: '本题项目标识匹配', focusDocumentIds: ['doc_rk'], singleFocusName: 'RK3588YOLOv11n',
    documents: docs, scopedDocumentIds: scopedDocIds, completedTurns: allCompleted, scopedMemory: memory,
    contextWindowTokens: 16_000,
    chunks: [chunk1]
  });
  assert.ok(pCompact.compactedTurns > 0, 'Exceeding custom small window threshold must trigger hysteresis compaction');
  assert.ok(pCompact.conversation[0].content.includes('压缩摘要'));
  assert.equal(pCompact.newChunks.length, 1, 'Chunk folded out by compaction must be cleanly re-injected when needed again');

  // 验证代码题正则不会误伤概念八股，同时保留手撕代码与截图算法题的精准识别。
  assert.equal(
    answerPolicy('C++ 虚函数和多态的底层实现原理是什么？为什么基类的析构函数通常要声明为 virtual？', 'standard').coding,
    false
  );
  assert.equal(
    answerPolicy('select、poll 和 epoll 的底层实现有什么区别？在写代码时分别需要注意什么？', 'standard').coding,
    false
  );
  assert.equal(
    answerPolicy('用 C 语言怎么写一段代码判断当前平台的字节序？', 'standard').coding,
    true
  );
  assert.equal(
    answerPolicy('请实现一个线程安全的环形队列', 'standard').coding,
    true
  );
  assert.equal(
    answerPolicy('请解答截图中的题目', 'standard', {
      targetRole: '嵌入式软件',
      images: [{ id: 'img1', base64: 'AA==', mimeType: 'image/png' }]
    }).coding,
    true
  );

  // 5. Token Usage 统一提取（OpenAI / DeepSeek / Anthropic 兼容字段）与 `stream_options` 400 自动降级。
  assert.deepEqual(
    extractTokenUsage({ usage: { prompt_tokens: 2000, completion_tokens: 150, total_tokens: 2150, prompt_tokens_details: { cached_tokens: 1600 } } }),
    { promptTokens: 2000, completionTokens: 150, totalTokens: 2150, cachedTokens: 1600 }
  );
  assert.deepEqual(
    extractTokenUsage({ usage: { prompt_tokens: 3000, completion_tokens: 200, prompt_cache_hit_tokens: 2700 } }),
    { promptTokens: 3000, completionTokens: 200, totalTokens: 3200, cachedTokens: 2700 }
  );
  assert.deepEqual(
    extractTokenUsage({ usage: { input_tokens: 1000, output_tokens: 80, cache_read_input_tokens: 800 } }),
    { promptTokens: 1000, completionTokens: 80, totalTokens: 1080, cachedTokens: 800 }
  );

  // 验证 SSE 流尾帧 usage 回调与不支持 stream_options 的中转站自动降级重试。
  const savedFetch = globalThis.fetch;
  let fetchCalls = 0;
  const seenBodies: any[] = [];
  globalThis.fetch = (async (_url, init) => {
    fetchCalls++;
    const body = JSON.parse(String(init?.body));
    seenBodies.push(body);
    if (fetchCalls === 1) {
      assert.deepEqual(body.stream_options, { include_usage: true });
      return new Response(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }), { status: 400 });
    }
    assert.equal(body.stream_options, undefined, 'Fallback request must omit unsupported stream_options');
    const sse =
      `data: ${JSON.stringify({ choices: [{ delta: { content: '零拷贝延迟为 14ms。' }, finish_reason: 'stop' }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 18, total_tokens: 1218, prompt_cache_hit_tokens: 960 } })}\n\n` +
      'data: [DONE]\n\n';
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  }) as any;

  try {
    const svc = new ProviderService({ getKey: () => 'k' } as any);
    const prof = { id: 'p', modelChat: 'deepseek-chat', baseUrl: 'https://legacy-relay.invalid/v1', timeoutMs: 2000 } as ProviderProfile;
    let capturedUsage: any;
    let capturedAnswer = '';
    await svc.streamChat(prof, '延迟多少？', [], 'docs_and_general', [], {
      onToken: () => {},
      onUsage: u => { capturedUsage = u; },
      onComplete: ans => { capturedAnswer = ans; },
      onError: e => { throw e; }
    }, 'standard', undefined, { agentPrompt: p2 });

    assert.equal(fetchCalls, 2);
    assert.equal(capturedAnswer, '零拷贝延迟为 14ms。');
    assert.deepEqual(capturedUsage, { promptTokens: 1200, completionTokens: 18, totalTokens: 1218, cachedTokens: 960 });
    // 验证消息严格保持唯一 system + user/assistant 交替且尾消息为纯问题文本。
    const sentMessages = seenBodies[1].messages;
    assert.equal(sentMessages[0].role, 'system');
    assert.equal(sentMessages.filter((m: any) => m.role === 'system').length, 1);
    assert.equal(sentMessages.at(-1).role, 'user');
    assert.equal(sentMessages.at(-1).content, '延迟多少？');
    for (let i = 1; i < sentMessages.length; i++) {
      assert.equal(sentMessages[i].role, i % 2 === 1 ? 'user' : 'assistant');
    }

    // 同一端点第二次请求应直接跳过 stream_options，仅发 1 次请求。
    await svc.streamChat(prof, '再问一次', [], 'docs_and_general', [], {
      onToken: () => {},
      onComplete: () => {},
      onError: e => { throw e; }
    }, 'standard', undefined, { agentPrompt: p2 });
    assert.equal(fetchCalls, 3);
    assert.equal(seenBodies[2].stream_options, undefined);
  } finally {
    globalThis.fetch = savedFetch;
  }

  // 直接验证 readChatResponse 对非流式 JSON usage 的提取。
  let jsonUsage: any;
  const nonStreamText = await readChatResponse(
    new Response(
      JSON.stringify({
        choices: [{ message: { content: '直接回答。' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520, prompt_tokens_details: { cached_tokens: 400 } }
      }),
      { headers: { 'content-type': 'application/json' } }
    ),
    () => {},
    u => { jsonUsage = u; }
  );
  assert.equal(nonStreamText, '直接回答。');
  assert.equal(jsonUsage?.cachedTokens, 400);

  // 6. 验证双水位后台异步预压缩、非研发岗位截图防误判、纯八股跳过记忆注入、代码取模保护与 popTailTurn 精准回滚。
  const bgManager = new InterviewAgentManager();
  const bgSession: SessionRecord = {
    ...session,
    id: 'sess_bg_compact',
    targetRole: '销售经理'
  };
  const bgMem: SessionMemory = {
    sessionId: bgSession.id,
    revision: 2,
    currentProject: 'RK3588YOLOv11n',
    entries: [
      {
        id: 'fact_rk',
        project: 'RK3588YOLOv11n',
        topic: '延迟',
        kind: 'fact',
        text: 'RK3588 零拷贝延迟 14ms',
        source: { type: 'document', id: 'doc_rk_c1', quote: 'RK3588 零拷贝延迟 14ms' },
        confirmed: true,
        updatedAt: 1
      }
    ],
    updatedAt: 1
  };

  // 6.1 非研发岗位截图应走岗位业务识图模板，绝不误判为四段式纯编程代码模板。
  const nonTechImgPrompt = bgManager.buildTurnPrompt({
    session: bgSession,
    question: '请结合本场目标岗位（销售经理）直接解答截图中的题目：先一句话概括要点再给结论。',
    rawQuestion: '请结合本场目标岗位（销售经理）直接解答截图中的题目：先一句话概括要点再给结论。',
    style: 'standard',
    options: {
      images: [{ id: 'img_sales', base64: 'AA==', mimeType: 'image/png' }],
      imageOnly: true
    },
    focusReason: '截图提问',
    focusDocumentIds: [],
    documents: docs,
    scopedDocumentIds: scopedDocIds,
    completedTurns: [],
    scopedMemory: bgMem,
    chunks: []
  });
  assert.ok(nonTechImgPrompt.turnSystem.includes('销售经理'), 'Non-tech image prompt must keep targetRole');
  assert.ok(!nonTechImgPrompt.turnSystem.includes('## 完整代码'), 'Non-tech image must not force 4-section coding template');
  assert.ok(!nonTechImgPrompt.turnSystem.includes('RK3588 零拷贝延迟 14ms'), 'Image-only turn must skip unrelated project memory');

  // 6.2 纯八股（persistDocsInHistory: false）不应被 memoryContext 倒灌个人项目事实。
  const baguPrompt = bgManager.buildTurnPrompt({
    session: bgSession,
    question: '你讲一下进程和线程的区别',
    rawQuestion: '你讲一下进程和线程的区别',
    style: 'standard',
    options: {},
    focusReason: '通用技术概念题，开放核对',
    focusDocumentIds: [],
    documents: docs,
    scopedDocumentIds: scopedDocIds,
    completedTurns: [],
    scopedMemory: bgMem,
    persistDocsInHistory: false,
    chunks: []
  });
  assert.ok(!baguPrompt.turnSystem.includes('RK3588 零拷贝延迟 14ms'), 'Pure general tech turn must not leak project memory');

  // 6.3 代码块与取模运算 `%`、纯八股数字不被 scrubUnverifiedDraftMetrics 误打码。
  const codeAnswer = '核心取模计算：10 % 3 等于 1。\n```c\nint r = (a + b) % 1000000007;\n```';
  const scrubbedCode = scrubUnverifiedDraftMetrics(codeAnswer, {
    id: 'tc', sessionId: bgSession.id, role: 'assistant', question: '取模', answer: codeAnswer,
    status: 'completed', citations: [], createdAt: 1
  });
  assert.equal(scrubbedCode, codeAnswer, 'Modulo operator and fenced code blocks must stay intact');

  // 6.4 双水位后台异步预压缩：70% 软水位静默启动后台摘要，期间前台照常问答，完成后下一轮 <1ms 无感原子切换并保留新增轮次。
  const bgTurns: TurnRecord[] = [];
  for (let i = 1; i <= 10; i++) {
    const q = `第 ${i} 轮讨论高通与 RK3588 部署架构`;
    const pr = bgManager.buildTurnPrompt({
      session: bgSession, question: q, rawQuestion: q, style: 'standard', options: {},
      focusReason: '本题项目标识匹配', focusDocumentIds: ['doc_rk'], singleFocusName: 'RK3588YOLOv11n',
      documents: docs, scopedDocumentIds: scopedDocIds, completedTurns: bgTurns, scopedMemory: bgMem,
      contextWindowTokens: 16_000,
      chunks: i === 1 ? [chunk1] : []
    });
    const tr: TurnRecord = {
      id: `bg_${i}`, sessionId: bgSession.id, role: 'assistant', question: q, answer: `第 ${i} 轮详细回答内容。`,
      status: 'completed', answerPolicyVersion: 2, citations: [],
      retrieval: { documentIds: ['doc_rk'], contextDocumentIds: ['doc_rk'], name: 'RK3588YOLOv11n', reason: '', anchor: '', omitted: [], items: [] },
      createdAt: i * 10
    };
    bgManager.commitTurn({ sessionId: bgSession.id, turn: tr, question: q, answer: tr.answer, payload: pr, contextDocumentIds: ['doc_rk'] });
    bgTurns.push(tr);
  }

  let resolveBgSummary!: (text: string) => void;
  let summarizerCalls = 0;
  const scheduled = bgManager.scheduleBackgroundCompaction({
    sessionId: bgSession.id,
    contextWindowTokens: 16_000,
    summarizer: (_prev, _turns, _sig) => {
      summarizerCalls++;
      return new Promise<string>(resolve => {
        resolveBgSummary = resolve;
      });
    }
  });
  assert.equal(scheduled, true, 'Crossing 70% soft watermark must schedule async background compaction');
  assert.equal(summarizerCalls, 1);

  // 后台压缩进行中，前台继续问第 11 轮，必须 0 阻塞且尚未切换摘要。
  const pr11 = bgManager.buildTurnPrompt({
    session: bgSession, question: '第 11 轮并发提问', rawQuestion: '第 11 轮并发提问', style: 'standard', options: {},
    focusReason: '连续追问继承上一题项目', focusDocumentIds: ['doc_rk'], singleFocusName: 'RK3588YOLOv11n',
    documents: docs, scopedDocumentIds: scopedDocIds, completedTurns: bgTurns, scopedMemory: bgMem,
    contextWindowTokens: 16_000,
    chunks: []
  });
  assert.equal(pr11.compactedTurns, 0, 'Foreground turn must proceed without blocking while background compaction runs');
  const tr11: TurnRecord = {
    id: 'bg_11', sessionId: bgSession.id, role: 'assistant', question: '第 11 轮并发提问', answer: '第 11 轮实时回答。',
    status: 'completed', answerPolicyVersion: 2, citations: [],
    retrieval: { documentIds: ['doc_rk'], contextDocumentIds: ['doc_rk'], name: 'RK3588YOLOv11n', reason: '', anchor: '', omitted: [], items: [] },
    createdAt: 110
  };
  bgManager.commitTurn({ sessionId: bgSession.id, turn: tr11, question: tr11.question, answer: tr11.answer, payload: pr11, contextDocumentIds: ['doc_rk'] });
  bgTurns.push(tr11);

  // 后台高质量摘要返回，下一轮（第 12 轮）<1ms 无感原子切换，并完整保留压缩期间新增的第 11 轮。
  resolveBgSummary('【后台高保真摘要】已梳理 RK3588 零拷贝（14ms）及前序核心架构。');
  await new Promise(r => setTimeout(r, 20));

  const pr12 = bgManager.buildTurnPrompt({
    session: bgSession, question: '第 12 轮验证无缝切换', rawQuestion: '第 12 轮验证无缝切换', style: 'standard', options: {},
    focusReason: '连续追问继承上一题项目', focusDocumentIds: ['doc_rk'], singleFocusName: 'RK3588YOLOv11n',
    documents: docs, scopedDocumentIds: scopedDocIds, completedTurns: bgTurns, scopedMemory: bgMem,
    contextWindowTokens: 16_000,
    chunks: [chunk1]
  });
  assert.ok(pr12.compactedTurns > 0, 'Ready background summary must swap atomically on next turn');
  assert.ok(pr12.conversation[0].content.includes('【后台高保真摘要】'), 'High-fidelity background summary must be applied');
  assert.ok(pr12.conversation.some(m => m.content.includes('第 11 轮并发提问')), 'Turns added during background compaction must be preserved');
  assert.equal(pr12.newChunks.length, 1, 'Folded-out chunk1 must be cleanly re-injectable');

  // 6.5 popTailTurn 仅弹出末尾轮次，保留前序已缓存摘要和历史。
  assert.equal(bgManager.popTailTurn(bgSession.id, 'bg_11'), true);
  assert.equal(bgManager.popTailTurn(bgSession.id, 'non_existent'), false);

  console.log('ALL INTERVIEW AGENT (PI-STYLE CACHE & ASYNC COMPACTION) TESTS PASSED (6/6 groups)');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
