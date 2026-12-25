/** @fileoverview 面试音频实时采集、分段转写与自动提问状态机服务。 */

import type { AudioSource, TranscriptRecord } from '../types';
import { SpeechSegmenter, encodeWav } from '../../shared/audio';
import { isQuestion, isFiller, isDanglingOpener, shouldMergeContinuation, mergeTranscript } from '../../shared/interview';

interface Segment { record: TranscriptRecord; wav: ArrayBuffer; ended: boolean; eligible: boolean; settled: boolean; consumed?: boolean; voiceStartedAt: number; voiceEndedAt:number; }
interface AutoSubmitSnapshot { turnId: string; text: string; voiceEndedAt: number; submittedAt: number; mergeCount: number; }
interface AudioContinuation { turnId: string; mergedQuestion: string; }
interface Capture {
  id: string; sessionId: string; owner: number; segments: Segment[]; readers: Map<AudioSource, SpeechSegmenter>;
  controller: AbortController; speaking: Set<AudioSource>; segmentVoiceStart: Map<AudioSource, number>;
  pendingText: string; next: number; nextSequence: number; inFlight: number; pendingVoiceStartedAt: number; pendingVoiceEndedAt: number;
  lastAutoSubmit?: AutoSubmitSnapshot;
  lastVoice: number; auto: boolean; selfSpeaking: boolean; mode: string; timer: ReturnType<typeof setInterval>; flushDue?: ReturnType<typeof setTimeout>; paused: boolean; force: boolean;
}
/**
 * 管理单次监听周期内的语音分段、并发转写队列、续句合并与自动提问状态机。
 */
export class AudioSessionService {
  private capture?: Capture;
  private stopped = false;
  private lastState = "";
  private failed = new Map<string, Segment>();
  private retryingIds = new Set<string>();
  owns(owner:number,id:string,sessionId:string){return this.capture?.owner===owner&&this.capture.id===id&&this.capture.sessionId===sessionId;}
  constructor(private transcribe: (wav: Buffer, signal: AbortSignal) => Promise<string>, private notify: (channel: string, data: any) => void,
    private save: (record: TranscriptRecord) => void, private submit: (sessionId: string, question: string, timing?: {voiceEndedAt:number; submittedAt:number}, continuation?: AudioContinuation) => string | void,
    private blocked: () => boolean) {}
  start(sessionId: string, owner: number, mode: string, auto = true) {
    this.stop(); this.failed.clear(); this.retryingIds.clear(); this.stopped = false; this.lastState = "";
    const id = crypto.randomUUID();
    const c: Capture = { id, sessionId, owner, mode, auto, selfSpeaking: false, paused: false, force: false, segments: [], readers: new Map(), speaking: new Set(), segmentVoiceStart: new Map(), controller: new AbortController(), pendingText: '', pendingVoiceStartedAt: 0, pendingVoiceEndedAt: 0, next: 0, nextSequence: 0, inFlight: 0, lastVoice: Date.now(), timer: setInterval(() => this.flush(), 100) };
    for (const source of (mode === 'both' ? ['system', 'microphone'] : [mode]) as AudioSource[]) {
      const isQuestionSource = mode !== 'both' || source === 'system';
      c.readers.set(source, new SpeechSegmenter((pcm, ended) => {
        const now = Date.now();
        const audioMs = Math.round(pcm.length / 16);
        const voiceStartedAt = c.segmentVoiceStart.get(source) ?? (now - audioMs);
        if (ended) {
          c.segmentVoiceStart.delete(source);
          if (isQuestionSource) c.speaking.delete(source);
        }
        const record: TranscriptRecord = { id: crypto.randomUUID(), sessionId, captureId: id, sequence: c.nextSequence++, source, text: '', status: 'pending', createdAt: now, audioMs };
        // 双轨模式下非提问音源（麦克风）仅录制历史字幕，不纳入自动提问与说话阻塞状态；本人发言或暂停期间也不计入提问片段。
        const segment = { record, wav: encodeWav(pcm), ended, eligible: isQuestionSource && !c.selfSpeaking && !c.paused, settled: false, voiceStartedAt, voiceEndedAt: isQuestionSource ? c.lastVoice : now };
        c.segments.push(segment); this.save(record); this.notify('audio:transcript', record); this.pump(); this.state();
      }, () => {
        if (!c.segmentVoiceStart.has(source)) c.segmentVoiceStart.set(source, Date.now());
        if (isQuestionSource) {
          c.speaking.add(source);
          c.lastVoice = Date.now();
        }
      }, 0.012, {
        maxChunkMs: 4000,
        minSpeechMs: 200,
        silenceMs: 460,
        onEnd: () => {
          c.segmentVoiceStart.delete(source);
          if (isQuestionSource) {
            c.speaking.delete(source);
            this.state();
          }
        }
      }));
    }
    this.capture = c; this.state(); return id;
  }
  frame(owner: number, id: string, source: AudioSource, data: Float32Array) {
    const c = this.capture;
    if (!c || c.owner !== owner || c.id !== id || this.stopped || c.paused) return;
    if (!(data instanceof Float32Array) || data.length > 3200 || !data.length) return;
    if (data.some(x => !Number.isFinite(x))) return;
    c.readers.get(source)?.push(data);
  }
  control(owner: number, changes: { auto?: boolean; selfSpeaking?: boolean; paused?: boolean }) {
    const c = this.capture; if (!c || c.owner !== owner) return;
    if (changes.selfSpeaking !== undefined && changes.selfSpeaking !== c.selfSpeaking) {
      if (changes.selfSpeaking) {
        // 切入本人发言态时先置标志并失效未消费片段，再截断收音缓冲并清空待发文本，防止旧尾音污染下一轮。
        c.selfSpeaking = true;
        for (const s of c.segments) if (!s.consumed) s.eligible = false;
        for (const reader of c.readers.values()) reader.finish();
      } else {
        // 结束本人发言时先在 selfSpeaking=true 下截断自身尾音，再切回听题态。
        for (const reader of c.readers.values()) reader.finish();
        for (const s of c.segments) if (!s.consumed) s.eligible = false;
        c.selfSpeaking = false;
      }
      c.pendingText = ''; c.pendingVoiceStartedAt = 0; c.lastAutoSubmit = undefined; c.force = false;
    }
    if (changes.paused !== undefined) {
      if (changes.paused) {
        // 切入暂停态时先置标志并失效未消费片段，再截断缓冲并清空待发文本，防止暂停前的残留尾音污染恢复后的提问。
        c.paused = true;
        for (const s of c.segments) if (!s.consumed) s.eligible = false;
        for (const r of c.readers.values()) r.finish();
        c.pendingText = ''; c.pendingVoiceStartedAt = 0; c.force = false;
      } else {
        for (const r of c.readers.values()) r.finish();
        c.paused = false;
      }
      c.speaking.clear(); c.segmentVoiceStart.clear(); c.lastAutoSubmit = undefined;
    }
    if (changes.auto !== undefined) {
      if (changes.auto && !c.auto) {c.pendingText = ''; c.pendingVoiceStartedAt = 0; for (const item of c.segments) if(item.record.status==='pending') item.eligible=false;}
      c.lastAutoSubmit = undefined;
      c.auto = changes.auto;
    }
    this.state();
  }
  controlActive(changes: { auto?: boolean; selfSpeaking?: boolean; paused?: boolean }): boolean {
    const c = this.capture;
    if (!c) return false;
    this.control(c.owner, changes);
    return true;
  }
  immediateActive(): boolean {
    const c = this.capture;
    if (!c) return false;
    this.immediate(c.owner);
    return true;
  }
  private hasPendingEligible(c: Capture): boolean {
    return c.segments.some(s => s.eligible && !s.consumed);
  }
  getState() {
    const c = this.capture;
    if (!c) return null;
    const pending = c.segments.filter(s => s.record.status === 'pending').length;
    const pendingEligible = this.hasPendingEligible(c);
    const phase = c.paused ? '监听已暂停' : c.selfSpeaking ? '我正在回答' : this.blocked() ? '选区期间暂缓提交' :
      c.speaking.size ? '正在收音' : pendingEligible ? '等待转写完成' : !c.auto && !c.force ? '手动模式，请点立即回答' :
      c.pendingText ? (isQuestion(c.pendingText) ? '等待停顿后自动提交' : '等待完整问题') : pending ? '等待转写完成' : '等待说话';
    return { sessionId: c.sessionId, captureId: c.id, running: true, auto: c.auto, paused: c.paused, selfSpeaking: c.selfSpeaking, pending, text: c.pendingText, phase };
  }
  /** 停止当前采集会话；传入 captureId 且与当前采集不匹配时直接忽略，防止延迟关闭误杀新采集。 */
  stop(owner?: number, captureId?: string) {
    const c = this.capture;
    if (!c || (owner !== undefined && owner !== c.owner) || (captureId !== undefined && captureId !== c.id)) return;
    clearInterval(c.timer); clearTimeout(c.flushDue); c.controller.abort(); this.stopped = true;
    for (const s of c.segments.filter(s => s.record.status === 'pending')) { s.record.status = 'error'; s.record.error = '监听已停止，片段未提交；可手动重新录入'; this.save(s.record); }
    this.capture = undefined; this.failed.clear(); this.retryingIds.clear(); this.notify('audio:state', {sessionId: c.sessionId, captureId: c.id, running: false});
  }
  stopOtherSession(sessionId: string) { if (this.capture?.sessionId !== sessionId) this.stop(); }
  stopSession(sessionId: string) { if (this.capture?.sessionId === sessionId) this.stop(); }
  forgetAutoSubmit(sessionId: string | undefined, turnId: string) {
    const capture = this.capture;
    if (capture?.lastAutoSubmit?.turnId === turnId && (!sessionId || capture.sessionId === sessionId)) {
      capture.lastAutoSubmit = undefined;
    }
  }
  private pump() {
    const c = this.capture; if (!c || this.stopped) return;
    while (c.inFlight < 2) {
      // 限制单次采集周期内的并发转写数为 2，避免突发长语音打乱片段处理节奏或压垮转写接口。
      const item = c.segments.find(s => s.record.status === 'pending' && !s.settled);
      if (!item) break;
      item.settled = true; c.inFlight++; const start = Date.now(); item.record.queuedMs = start - item.record.createdAt;
      void Promise.resolve().then(() => this.transcribe(Buffer.from(item.wav), c.controller.signal)).then(text => {
        if (this.capture !== c) return;
        item.record.text = text; item.record.status = 'completed'; item.record.latencyMs = Date.now() - start; item.record.completedAt=Date.now(); item.record.ignored=isFiller(text);
      }, error => {
        if (this.capture !== c) return;
        item.record.status = 'error';
        item.record.error = error instanceof Error ? error.message : String(error || '转写失败');
        if (this.failed.size < 12) this.failed.set(item.record.id, item);
      }).finally(() => {
        c.inFlight = Math.max(0, c.inFlight - 1);
        if (this.capture === c) { this.save(item.record); this.notify('audio:transcript', item.record); this.merge(c); this.flush(); this.state(); }
        this.pump();
      });
    }
    // 网络故障时限制积压上限以控制内存与延迟，宁可显式停止也不静默丢弃音频。
    if (c.segments.filter(s => s.record.status === 'pending').length > 12) { this.notify('audio:error', {sessionId: c.sessionId, captureId:c.id, error: '转写积压过多，监听已停止。请检查网络后重新开始。'}); this.stop(); }
  }
  /** 定期裁剪已消费且不在可重试失败集合中的早期分片，防止长时面试内存持续增长。 */
  private pruneSegments(c: Capture) {
    if (c.next < 64) return;
    const keptPrefix: Segment[] = [];
    for (let i = 0; i < c.next; i++) {
      const seg = c.segments[i];
      if (!seg.consumed || this.failed.has(seg.record.id)) {
        keptPrefix.push(seg);
      }
    }
    if (keptPrefix.length < c.next) {
      c.segments = [...keptPrefix, ...c.segments.slice(c.next)];
      c.next = keptPrefix.length;
    }
  }
  private merge(c: Capture) {
    for (let i = c.next; i < c.segments.length; i++) {
      const s = c.segments[i];
      if (s.consumed) continue;
      if (!s.eligible) {
        if (s.record.status !== 'pending') {
          s.wav = this.failed.has(s.record.id) ? s.wav : new ArrayBuffer(0);
          s.consumed = true;
        }
        continue;
      }
      if (s.record.status === 'pending') break;
      // 按提问音源序号严格顺序合并；仅有效提问片段失败时才清空待发文本并切回手动模式。
      if (s.record.status === 'error') {
        c.pendingText = ''; c.pendingVoiceStartedAt = 0; c.lastAutoSubmit = undefined; c.auto = false; c.force = false;
      } else if (!s.record.ignored) {
        if (!c.pendingText) c.pendingVoiceStartedAt = s.voiceStartedAt;
        c.pendingText = mergeTranscript(c.pendingText, s.record.text);
        c.pendingVoiceEndedAt = s.voiceEndedAt;
      }
      // 仅保留已登记可重试的失败音频缓冲区，其余片段消费后立即释放内存。
      s.wav = this.failed.has(s.record.id) ? s.wav : new ArrayBuffer(0);
      s.consumed = true;
    }
    while (c.next < c.segments.length && c.segments[c.next].consumed) {
      c.next++;
    }
    this.pruneSegments(c);
  }
  private scheduleFlush(c: Capture, waitMs: number) {
    clearTimeout(c.flushDue);
    if (this.stopped || this.capture !== c) return;
    c.flushDue = setTimeout(() => {
      if (this.capture === c && !this.stopped) this.flush();
    }, Math.max(5, waitMs));
  }
  private flush() {
    const c = this.capture;
    this.state();
    if (!c || this.blocked() || this.hasPendingEligible(c)) return;
    if (!c.force) {
      if (!c.auto || c.selfSpeaking || c.paused || c.speaking.size) return;
      const elapsed = Date.now() - c.lastVoice;
      // 对未完结的起手句延长停顿阈值，降低把半句话提前提交的概率。
      const minPauseMs = isDanglingOpener(c.pendingText) ? 1500 : 480;
      if (elapsed < minPauseMs) {
        this.scheduleFlush(c, minPauseMs - elapsed + 5);
        return;
      }
    }
    if (!c.pendingText.trim()) {c.force = false; return;}
    if (isQuestion(c.pendingText) || (c.force && c.pendingText.trim())) {
      const q = c.pendingText;
      const now = Date.now();
      const voiceStartedAt = c.pendingVoiceStartedAt || c.pendingVoiceEndedAt || now;
      const voiceEndedAt = c.pendingVoiceEndedAt || now;
      const wasForced = c.force;
      c.pendingText = ''; c.pendingVoiceStartedAt = 0; c.force = false;
      const prev = !wasForced && !c.selfSpeaking ? c.lastAutoSubmit : undefined;
      const speechGapMs = prev ? Math.max(0, voiceStartedAt - prev.voiceEndedAt) : Infinity;
      // 限制续句合并次数与 10 秒窗口，防止把连续多个独立问题错误拼为一轮。
      const continuation = prev && prev.mergeCount < 3 && now - prev.submittedAt <= 10000 && shouldMergeContinuation(prev.text, q, speechGapMs)
        ? {turnId: prev.turnId, mergedQuestion: mergeTranscript(prev.text, q)}
        : undefined;
      const turnId = this.submit(c.sessionId, q, {voiceEndedAt, submittedAt: now}, continuation);
      const merged = continuation && turnId === continuation.turnId;
      c.lastAutoSubmit = !wasForced && turnId ? {
        turnId, text: merged ? continuation.mergedQuestion : q, voiceEndedAt, submittedAt: now,
        mergeCount: merged ? (prev?.mergeCount ?? 0) + 1 : 0
      } : undefined;
      this.state();
    }
  }
  immediate(owner: number) {
    const c = this.capture; if (!c || c.owner !== owner) return;
    for (const r of c.readers.values()) r.finish();
    c.lastVoice = 0; c.force = true; c.lastAutoSubmit = undefined;
    if (!this.hasPendingEligible(c) && c.pendingText.trim() && !this.blocked()) {const text=c.pendingText;c.pendingText='';c.pendingVoiceStartedAt=0;c.force=false;this.submit(c.sessionId,text,{voiceEndedAt:c.pendingVoiceEndedAt,submittedAt:Date.now()});this.state();}
    else this.flush();
  }
  async retry(owner: number, id: string) {
    const c = this.capture, item = this.failed.get(id);
    if (!c || c.owner !== owner || !item || item.record.captureId !== c.id) throw new Error('失败音频已清理，请重新录入');
    if (this.retryingIds.has(id)) throw new Error('该片段正在重试中，请勿重复操作');
    if (c.inFlight >= 2) throw new Error('正在转写，请稍后重试');
    this.retryingIds.add(id);
    c.inFlight++;
    try {
      const text = await this.transcribe(Buffer.from(item.wav), c.controller.signal);
      if (this.capture !== c) return;
      const ignored = isFiller(text);
      item.record = { ...item.record, status: 'completed', text, error: undefined, ignored };
      this.failed.delete(id);
      item.wav = new ArrayBuffer(0);
      this.save(item.record);
      this.notify('audio:transcript', item.record);
      // 有效提问片段重试成功后回填待提问文本供手动触发，但不主动调用 flush 触发自动作答。
      if (item.eligible && !ignored && !c.selfSpeaking && !c.paused) {
        if (!c.pendingText) c.pendingVoiceStartedAt = item.voiceStartedAt;
        c.pendingText = mergeTranscript(c.pendingText, text);
        c.pendingVoiceEndedAt = Math.max(c.pendingVoiceEndedAt, item.voiceEndedAt);
        this.state();
      }
    } finally {
      this.retryingIds.delete(id);
      c.inFlight = Math.max(0, c.inFlight - 1);
      this.pump();
    }
  }
  private state() {
    const c = this.capture; if (!c) return;
    const pending=c.segments.filter(s=>s.record.status==='pending').length;
    const pendingEligible=this.hasPendingEligible(c);
    const phase=c.paused?'监听已暂停':c.selfSpeaking?'我正在回答':this.blocked()?'选区期间暂缓提交':
      c.speaking.size?'正在收音':pendingEligible?'等待转写完成':!c.auto&&!c.force?'手动模式，请点立即回答':
      c.pendingText?(isQuestion(c.pendingText)?'等待停顿后自动提交':'等待完整问题'):pending?'等待转写完成':'等待说话';
    const value={sessionId:c.sessionId,captureId:c.id,running:true,auto:c.auto,paused:c.paused,selfSpeaking:c.selfSpeaking,pending,text:c.pendingText,phase};
    // 仅在状态快照变化时推送，避免 100ms 定时轮询触发冗余 IPC 广播。
    const key=JSON.stringify(value);if(key===this.lastState)return;this.lastState=key;
    this.notify('audio:state',value);
  }
}
