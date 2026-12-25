/** @fileoverview 面试主辅导视图，编排问答流、截图识题、历史停留导航与引用溯源。 */

import { AnswerContent } from './AnswerContent';
import React, { useState, useEffect, useRef } from 'react';
import {
  ArrowUp,
  Square,
  Copy,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  FileText,
  Mic,
  MicOff,
  Sparkles,
  Info,
  CheckCircle2,
  BookOpen,
  Layers,
  FileSearch,
  Camera,
  Crop,
  Loader2,
  X,
  Pause,
  Play,
  Zap,
  AlertCircle,
  PanelLeft,
  PanelRight,
  RotateCcw,
  ImagePlus,
  Captions,
  Brain,
  Pencil
} from 'lucide-react';
import { SessionRecord, TurnRecord, CitationSnapshot, Library, ChunkRecord, ImageAttachment, AnswerOptions, DocumentRecord } from '../../../main/types';
import { SUPPORTED_PROGRAMMING_LANGUAGES } from '../../../shared/interview';

import {MemoryPanel} from './MemoryPanel';
import { AudioPanel } from './AudioPanel';
import { Badge, Kbd, Notice, Segmented, button, cx, field, formatShortcut, humanizeAccelerator, selectField, textArea, winTitlebarInset } from './ui';
import { TurnNavigation } from '../turnNavigation';


interface CopilotViewProps {
  currentSession: SessionRecord | null;
  libraries: Library[];
  documents?: DocumentRecord[];
  onSessionChange?: (session: SessionRecord) => void;
  onEditSession?: () => void;
}

// 模块级引用检查器请求序号，防止快速切换引用时旧异步响应覆盖新内容，且不新增组件 Hook。
let citationRequestSeq = 0;

/** 主辅导工作台视图，负责会话问答流式展示、多模态截图提问与知识库引用检视。 */
export const CopilotView: React.FC<CopilotViewProps> = ({ currentSession, libraries, documents = [], onSessionChange, onEditSession }) => {
  const [questionInput, setQuestionInput] = useState('');
  const [turns, setTurns] = useState<TurnRecord[]>([]);
  const [currentTurn, setCurrentTurn] = useState<TurnRecord | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [selectedCitation, setSelectedCitation] = useState<CitationSnapshot | null>(null);

  // 当前会话生效的知识库检索范围（P1-03）。
  const [activeLibraryIds, setActiveLibraryIds] = useState<string[]>([]);

  // 引用详情检查器状态（P1-05）。
  const [neighborChunks, setNeighborChunks] = useState<ChunkRecord[] | null>(null);
  const [fullDocText, setFullDocText] = useState<string | null>(null);
  const [inspectorMode, setInspectorMode] = useState<'snippet' | 'neighbors' | 'full'>('snippet');

  // 左右侧栏折叠状态；历史记录栏默认展开（旧版布局），顶部横向胶囊条已移除。
  const [showLeftCol, setShowLeftCol] = useState(true);
  const [showRightCol, setShowRightCol] = useState(false);
  // 停留模式：为 false 时表示正在浏览历史题，新题不再抢占当前视图。
  const [followingLatest, setFollowingLatest] = useState(true);

  const [isCapturing, setIsCapturing] = useState(false);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [errorMessage, setErrorMessage] = useState('');
  const [shortcutFailures, setShortcutFailures] = useState<string[]>([]);
  const [preview, setPreview] = useState<ImageAttachment | null>(null);
  const [scopeOpen, setScopeOpen] = useState(false);
  const commandRef = useRef<(command: string) => void>(() => {});
  const answerScrollRef = useRef<HTMLDivElement>(null);
  const navigation = useRef(new TurnNavigation());

  // 协同记录活跃轮次与用户已手动停止的轮次，防止已取消或过期轮次的迟到流式事件污染当前界面。
  const activeTurnRef = useRef<{ sessionId: string; turnId: string } | null>(null);
  const stoppedTurnsRef = useRef(new Set<string>());
  // 同步最新会话 ID 供异步 IPC 与全局事件回调读取，避免切换会话后发生跨会话回写。
  const currentSessionRef = useRef(currentSession?.id);
  currentSessionRef.current = currentSession?.id;

  const latestTurn = (rows: TurnRecord[]) => rows.reduce<TurnRecord | null>(
    (latest, turn) => (!latest || turn.createdAt >= latest.createdAt ? turn : latest), null);
  // 点选历史题目后停留：后续新题开始生成也不再抢走当前显示。
  const selectHistoryTurn = (turn: TurnRecord) => {
    navigation.current.pause(turns, turn.id);
    setFollowingLatest(false);
    setCurrentTurn(turn);
  };
  const resumeFollowing = () => {
    navigation.current.reset();
    setFollowingLatest(true);
    setCurrentTurn(latestTurn(turns));
  };
  const unreadCount = followingLatest ? 0 : navigation.current.unread(turns);

  const mergeLoadedTurns = (
    records: TurnRecord[],
    existing: TurnRecord[],
    snapshot: TurnRecord | null,
    sessionId: string
  ): TurnRecord[] => {
    const byId = new Map<string, TurnRecord>();
    for (const row of records) {
      byId.set(row.id, row);
    }
    if (snapshot && snapshot.sessionId === sessionId) {
      const saved = byId.get(snapshot.id);
      if (!saved || snapshot.status === 'streaming' || snapshot.answer.length >= saved.answer.length) {
        byId.set(snapshot.id, snapshot);
      }
    }
    for (const live of existing) {
      if (live.sessionId !== sessionId) continue;
      const saved = byId.get(live.id);
      if (!saved) {
        byId.set(live.id, live);
        continue;
      }
      if (live.status === 'streaming' || activeTurnRef.current?.turnId === live.id) {
        byId.set(live.id, {
          ...saved,
          ...live,
          answer: live.answer.length >= saved.answer.length ? live.answer : saved.answer,
          timings: live.timings ?? saved.timings
        });
      } else if (stoppedTurnsRef.current.has(live.id) && saved.status === 'streaming') {
        byId.set(live.id, { ...saved, status: 'cancelled' });
      }
    }
    return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
  };

  useEffect(() => {
    let mounted = true;
    const sessionId = currentSession?.id;
    citationRequestSeq++;
    navigation.current.reset(); setFollowingLatest(true);
    activeTurnRef.current = null;
    setIsGenerating(false); setTurns([]); setCurrentTurn(null); setImages([]); setPreview(null); setErrorMessage(''); setQuestionInput(''); setSelectedCitation(null); setNeighborChunks(null); setFullDocText(null);
    if (sessionId) void (async () => {
      try {
        const records: TurnRecord[] = await (window as any).api.getTurns(sessionId);
        const snapshot: TurnRecord | null = await (window as any).api.getActiveTurn?.() ?? null;
        if (!mounted || currentSessionRef.current !== sessionId) return;
        const activeSnapshot = snapshot?.sessionId === sessionId ? snapshot : null;
        const hasLiveActive = Boolean(activeTurnRef.current && activeTurnRef.current.sessionId === sessionId);
        // 即使加载期间已发起新提问或进入实时流式生成，也按 turn.id 合并历史记录并保留实时流式正文。
        setTurns(previous => mergeLoadedTurns(records, previous, activeSnapshot, sessionId));
        if (!hasLiveActive) {
          const mergedFallback = mergeLoadedTurns(records, [], activeSnapshot, sessionId);
          const latest = activeSnapshot ?? mergedFallback.at(-1) ?? null;
          setCurrentTurn(previous => navigation.current.following ? latest : previous);
          if (latest?.status === 'streaming' && !stoppedTurnsRef.current.has(latest.id)) {
            activeTurnRef.current = { sessionId, turnId: latest.id };
            setIsGenerating(true);
          }
        }
      } catch (error) { console.warn('无法读取会话', error); }
    })();
    return () => { mounted = false; };
  }, [currentSession?.id]);

  useEffect(() => { setActiveLibraryIds(currentSession?.libraryIds ?? []); }, [currentSession?.libraryIds]);

  // 切换题目后自动回到顶部，避免停留在上一题的滚动位置。
  useEffect(() => { answerScrollRef.current?.scrollTo?.({top: 0}); }, [currentTurn?.id]);

  useEffect(() => {
    let mounted = true;
    const accepts = (payload: any) => {
      const active = activeTurnRef.current;
      return active && payload?.sessionId === active.sessionId && payload?.turnId === active.turnId &&
        currentSessionRef.current === active.sessionId && !stoppedTurnsRef.current.has(active.turnId);
    };
    const unsubStart = (window as any).api.onChatStreamStart?.((payload: any) => {
      if (payload.sessionId !== currentSessionRef.current) return;
      stoppedTurnsRef.current.delete(payload.turnId);
      activeTurnRef.current = {sessionId: payload.sessionId, turnId: payload.turnId};
      setIsGenerating(true);
      const turn = payload.turn || {id: payload.turnId, sessionId: payload.sessionId, question: payload.question, role: 'assistant', answer: '', status: 'streaming', citations: [], createdAt: payload.createdAt};
      setTurns(rows => [...rows.filter(t => t.id !== turn.id), turn].sort((a, b) => a.createdAt - b.createdAt));
      setCurrentTurn(previous => previous?.id === turn.id || navigation.current.shouldDisplay(previous, turn) ? turn : previous);
    });
    const unsubQueued = (window as any).api.onChatQueued?.((payload: any) => {
      if (payload.sessionId === currentSessionRef.current) void (window as any).api.getTurns(payload.sessionId).then((rows: TurnRecord[]) => {if(currentSessionRef.current === payload.sessionId) setTurns(previous=>rows.map(row=>{const live=previous.find(t=>t.id===row.id);return live?.status==='streaming'&&row.status==='streaming'&&live.question===row.question?live:row;}));});
    });
    const offBusy = (window as any).api.onScreenBusy?.(setIsCapturing);
    const offPreview = (window as any).api.onScreenPreview?.((p: any) => {if(p.sessionId===currentSessionRef.current) setPreview(p.image);});
    const offScreenError = (window as any).api.onScreenError?.((p: any) => setErrorMessage(p.error));
    const offCommand = (window as any).api.onInterviewCommand?.((c: string) => commandRef.current(c));
    void (window as any).api.getShortcutFailures?.()
      .then((failures: unknown) => {
        if (mounted && Array.isArray(failures)) setShortcutFailures(failures);
      })
      .catch(() => {});
    const offReset = (window as any).api.onChatReset?.((payload: any) => {
      if (!accepts(payload)) return;
      setTurns(rows=>rows.map(t=>t.id===payload.turnId?{...t,answer:''}:t));
      setCurrentTurn(t=>t && t.id===payload.turnId?{...t,answer:''}:t);
    });
    const offProgress=(window as any).api.onChatProgress?.((payload:any)=>{
      if(!accepts(payload))return;
      const update=(t:TurnRecord)=>t.id===payload.turnId?{...t,timings:payload.timings}:t;
      setTurns(rows=>rows.map(update));setCurrentTurn(t=>t?update(t):t);
    });
    const unsubToken = (window as any).api.onChatStreamToken((payload: any) => {
      if (!accepts(payload) || typeof payload.token !== 'string') return;
      const append = (turn: TurnRecord) => turn.id === payload.turnId
        ? { ...turn, answer: turn.answer + payload.token, timings:payload.timings || turn.timings, status: 'streaming' as const } : turn;
      setTurns(prev => prev.map(append));
      setCurrentTurn(prev => prev ? append(prev) : prev);
    });
    const unsubComplete = (window as any).api.onChatStreamComplete((payload: any) => {
      if (!accepts(payload) || payload.turn?.id !== payload.turnId) return;
      activeTurnRef.current = null;
      setIsGenerating(false);
      setTurns(prev => prev.map(turn => turn.id === payload.turnId ? payload.turn : turn));
      setCurrentTurn(prev => prev?.id === payload.turnId ? payload.turn : prev);
    });
    const unsubError = (window as any).api.onChatStreamError((payload: any) => {
      if (!accepts(payload)) {
        if (payload.sessionId === currentSessionRef.current) {
          const nextStatus = payload.status === 'cancelled' ? ('cancelled' as const) : ('error' as const);
          const updateQueued = (t: TurnRecord) =>
            t.id === payload.turnId && t.status === 'queued'
              ? { ...t, status: nextStatus, error: payload.error, timings: payload.timings ?? t.timings }
              : t;
          setTurns(rows => rows.map(updateQueued));
          setCurrentTurn(prev => (prev ? updateQueued(prev) : prev));
        }
        return;
      }
      activeTurnRef.current = null; setIsGenerating(false);
      const status = payload.status === 'cancelled' ? 'cancelled' as const : 'error' as const;
      const update = (turn: TurnRecord) => turn.id === payload.turnId
        ? { ...turn, status, error: payload.error, timings: payload.timings ?? turn.timings } : turn;
      setTurns(prev => prev.map(update));
      setCurrentTurn(prev => prev ? update(prev) : prev);
      if (status !== 'cancelled') setErrorMessage(`生成失败: ${payload.error}`);
    });
    const unsubQuestionExtracted = (window as any).api.onQuestionExtracted?.((payload: any) => {
      if (payload?.question) {
        setQuestionInput(payload.question);
      }
    });
    return () => { mounted = false; unsubStart?.(); offProgress?.(); offReset?.(); unsubQueued?.(); offBusy?.(); offPreview?.(); offScreenError?.(); offCommand?.(); unsubToken(); unsubComplete(); unsubError(); unsubQuestionExtracted?.(); };
  }, []);

  const toggleLibraryScope = (libId: string) => {
    let next: string[];
    if (activeLibraryIds.includes(libId)) {
      next = activeLibraryIds.filter(id => id !== libId);
    } else {
      next = [...activeLibraryIds, libId];
    }
    setActiveLibraryIds(next);

    // 持久化到会话；切换知识库时清空单文档锁定，使整库范围重新生效。
    if (currentSession) {
      const updated = { ...currentSession, libraryIds: next, documentIds: undefined, updatedAt: Date.now() };
      onSessionChange?.(updated);
      (window as any).api.saveSession(updated);
    }
  };

  const handleSend = async (textToSend?: string, suppliedOptions?: AnswerOptions) => {
    const input = (textToSend ?? questionInput).trim();
    const attachedImages = suppliedOptions ? suppliedOptions.images : images;
    const q = input || (attachedImages?.length ? '请解答截图中的题目，给出完整代码。' : '');
    if (!q || !currentSession) return;
    const queued = !!activeTurnRef.current;
    const options: AnswerOptions = {
      images: attachedImages,
      imageOnly: !input && !!attachedImages?.length,
      language: currentSession.language || 'C17',
      ...suppliedOptions,
      thinkingMode: suppliedOptions?.thinkingMode ?? currentSession.thinkingMode ?? 'auto'
    };
    setErrorMessage('');

    if (!queued) setIsGenerating(true);
    setQuestionInput(''); setImages([]);

    // 乐观插入临时轮次，待主进程返回真实 ID 后原位替换。
    const tempTurnId = `turn_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const tempTurn: TurnRecord = {
      id: tempTurnId,
      sessionId: currentSession.id,
      role: 'assistant',
      question: q,
      answer: '',
      status: queued ? 'queued' : 'streaming',
      options,
      citations: [],
      createdAt: Date.now()
    };
    if (!queued) activeTurnRef.current = { sessionId: currentSession.id, turnId: tempTurnId };
    setTurns(prev => [...prev, tempTurn]);
    navigation.current.reset(); setFollowingLatest(true);
    setCurrentTurn(tempTurn);

    try {
      const realTurnId = await (window as any).api.askQuestion(currentSession.id, q, activeLibraryIds, tempTurnId, options);
      if (activeTurnRef.current?.turnId === tempTurnId && realTurnId && realTurnId !== tempTurnId) {
        activeTurnRef.current.turnId = realTurnId;
        setTurns(prev => prev.map(t => t.id === tempTurnId ? { ...t, id: realTurnId } : t));
        setCurrentTurn(prev => (prev && prev.id === tempTurnId ? { ...prev, id: realTurnId } : prev));
      }
    } catch (err: any) {
      if (activeTurnRef.current?.turnId === tempTurnId) {activeTurnRef.current = null; setIsGenerating(false);}
      setTurns(prev => prev.map(t => t.id === tempTurnId ? { ...t, status: 'error' } : t));
      setCurrentTurn(prev => prev?.id === tempTurnId ? { ...prev, status: 'error' } : prev);
      setErrorMessage(err.message || '提问失败');
    }
  };

  const handleStop = () => {
    const active = activeTurnRef.current;
    if (!active) return;
    stoppedTurnsRef.current.add(active.turnId);
    activeTurnRef.current = null;
    const cancel = (turn: TurnRecord) => turn.id === active.turnId ? { ...turn, status: 'cancelled' as const } : turn;
    setTurns(prev => prev.map(cancel));
    setCurrentTurn(prev => prev ? cancel(prev) : prev);
    setIsGenerating(false);
    void (window as any).api.cancelGeneration(active.turnId, active.sessionId);
  };

  const handleCopy = () => {
    if (currentTurn?.answer) {
      navigator.clipboard.writeText(currentTurn.answer);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleScreenCapture = async (mode: 'interactive' | 'fullscreen' = 'interactive', append = false) => {
    if (!currentSession || isCapturing) return;
    const sessionId = currentSession.id;
    setIsCapturing(true); setErrorMessage('');
    try {
      if (append) {
        const image = await (window as any).api.captureScreen(mode);
        if (image && currentSessionRef.current === sessionId) setImages(previous => previous.length < 8 ? [...previous, {...image, id: crypto.randomUUID()}] : previous);
      } else await (window as any).api.captureAndAsk(mode, sessionId, activeLibraryIds);
    } catch (err: any) {setErrorMessage(`截屏失败: ${err.message}`);}
    finally {setIsCapturing(false);}
  };
  // 每次渲染同步命令处理函数，确保全局快捷键回调读取到最新的问答列表与当前选中题。
  commandRef.current = command => {
    if (command === 'scroll-up') answerScrollRef.current?.scrollBy({top: -160});
    if (command === 'scroll-down') answerScrollRef.current?.scrollBy({top: 160});
    const index = turns.findIndex(t => t.id === currentTurn?.id);
    if (command === 'previous' && index > 0) selectHistoryTurn(turns[index-1]);
    if (command === 'next' && index < turns.length-1) selectHistoryTurn(turns[index+1]);
  };
  const saveSessionFields = (fields: Partial<SessionRecord>) => {
    if (!currentSession) return;
    const updated = {...currentSession, ...fields, updatedAt: Date.now()}; onSessionChange?.(updated); void (window as any).api.saveSession(updated);
  };
  const nextQuestion = async () => {
    const queued = turns.find(t => t.status === 'queued'); if (!queued) return;
    if (activeTurnRef.current) await (window as any).api.cancelGeneration(activeTurnRef.current.turnId, activeTurnRef.current.sessionId);
  };

  const closeCitationInspector = () => {
    citationRequestSeq++;
    setSelectedCitation(null);
  };

  const openCitationInspector = (cite: CitationSnapshot) => {
    citationRequestSeq++;
    setSelectedCitation(cite);
    setNeighborChunks(null);
    setFullDocText(null);
    setInspectorMode('snippet');
  };

  const loadNeighbors = async () => {
    if (!selectedCitation?.chunkId) return;
    const reqSeq = ++citationRequestSeq;
    setInspectorMode('neighbors');
    try {
      const res = await (window as any).api.getChunkNeighbors(selectedCitation.chunkId, 1, 1);
      if (reqSeq !== citationRequestSeq) return;
      setNeighborChunks(Array.isArray(res) ? res : []);
    } catch (err) {
      console.warn('Failed to load neighbor chunks:', err);
      if (reqSeq !== citationRequestSeq) return;
      setNeighborChunks([]);
    }
  };

  const loadFullDoc = async () => {
    if (!selectedCitation?.documentId) return;
    const reqSeq = ++citationRequestSeq;
    setInspectorMode('full');
    try {
      const res = await (window as any).api.getDocumentText(selectedCitation.documentId);
      if (reqSeq !== citationRequestSeq) return;
      setFullDocText(typeof res === 'string' && res ? res : '暂无可展示的文档原文。');
    } catch (err) {
      console.warn('Failed to load full document text:', err);
      if (reqSeq !== citationRequestSeq) return;
      setFullDocText('读取文档全文失败，请稍后重试。');
    }
  };

  const statusText = (turn: TurnRecord) => turn.status === 'streaming'
    ? '正在生成回答…'
    : turn.status === 'cancelled'
    ? '回答已取消'
    : turn.status === 'queued' ? '等待上一题完成' : turn.status === 'error' ? '生成失败' : '回答完成';
  const statusTone = (turn: TurnRecord) => turn.status === 'streaming' ? 'accent' as const : turn.status === 'error' ? 'danger' as const : turn.status === 'queued' ? 'warning' as const : turn.status === 'cancelled' ? 'neutral' as const : 'success' as const;
  const turnIndex = turns.findIndex(t => t.id === currentTurn?.id);
  const queuedCount = turns.filter(t => t.status === 'queued').length;
  const selectedLibraries = libraries.filter(lib => activeLibraryIds.includes(lib.id));
  const canSend = !!currentSession && (!!questionInput.trim() || !!images.length);
  const roleName = currentSession?.targetRole?.trim() || '';
  const rawTitle = currentSession?.title?.trim() || '';
  const hasJd = !!currentSession?.jobDescription?.trim();
  const displayTitle = !currentSession
    ? ''
    : roleName && rawTitle.endsWith(` · ${roleName}`)
      ? rawTitle.slice(0, -(` · ${roleName}`).length)
      : rawTitle || '面试辅助';
  const sameTitleAndRole = !!roleName && displayTitle === roleName;
  const scopedDocs = !currentSession
    ? []
    : currentSession.documentIds !== undefined
      ? documents.filter(d => currentSession.documentIds!.includes(d.id))
      : documents.filter(d => d.libraryIds.some(lid => activeLibraryIds.includes(lid)));

  return (
    <div className="flex-1 flex min-w-0 overflow-hidden aurora">
      {/* 本场问答记录栏（未打开会话的空白启动态隐藏） */}
      {currentSession && showLeftCol && (
        <aside className="w-[264px] shrink-0 border-r border-separator flex flex-col min-h-0 glass">
          <div className="titlebar-drag h-[52px] shrink-0 flex items-center justify-between pl-4 pr-2 border-b border-separator">
            <div className="text-[13px] font-semibold text-label">本场问答记录 <span className="font-normal text-label-3">{turns.length}</span></div>
            <button onClick={() => setShowLeftCol(false)} className={button.icon} title="折叠记录栏"><PanelLeft size={16} strokeWidth={1.75} /></button>
          </div>
          {!followingLatest && (
            <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-separator text-[11px] text-warning" role="status">
              <span className="truncate">{unreadCount > 0 ? `有 ${unreadCount} 条新问题` : '已暂停自动跟随'}</span>
              <button onClick={resumeFollowing} className={cx(button.link, 'h-6 text-[11px] text-warning hover:bg-warning-soft')}>回到最新</button>
            </div>
          )}
          <div className="flex-1 overflow-y-auto p-2 space-y-px">
            {turns.length === 0 ? (
              <p className="px-3 py-6 text-center text-[12px] leading-relaxed text-label-3">暂无问答记录，输入问题或点击录音开始</p>
            ) : turns.map((turn, i) => {
              const active = currentTurn?.id === turn.id;
              return (
                <button key={turn.id} onClick={() => selectHistoryTurn(turn)} aria-current={active ? 'true' : undefined}
                  className={cx('w-full text-left rounded-lg px-2.5 py-2 transition-colors', active ? 'bg-accent-soft' : 'hover:bg-fill')}>
                  <div className={cx('text-[13px] leading-snug line-clamp-2', active ? 'text-label font-medium' : 'text-label')}>
                    <span className="text-label-3 tabular-nums mr-1">{i + 1}</span>{turn.topic || turn.question}
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 text-[11px] text-label-3">
                    {turn.status === 'streaming' ? <span className="inline-flex items-center gap-1 text-accent-text"><span className="h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />生成中</span>
                      : turn.status === 'queued' ? <span className="text-warning">排队中</span>
                      : turn.status === 'error' ? <span className="text-danger">失败</span>
                      : <span className="tabular-nums">{new Date(turn.createdAt).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})}</span>}
                    {turn.citations.length > 0 && <span>· {turn.citations.filter(c => c.isVerified).length || turn.citations.length} 处参考资料</span>}
                  </div>
                </button>
              );
            })}
          </div>
          {/* 可折叠的简历事实与会话记忆 */}
          <details className="group border-t border-separator">
            <summary className="flex items-center justify-between px-4 h-10 text-[12px] font-medium text-label-2 hover:text-label">
              <span className="flex items-center gap-2"><Brain size={14} strokeWidth={1.75} />简历事实与会话记忆</span>
              <ChevronDown size={14} className="transition-transform group-open:rotate-180" />
            </summary>
            <div className="px-3 pb-3 space-y-2 max-h-[45vh] overflow-y-auto">
              <MemoryPanel sessionId={currentSession?.id} />
              <input
                type="text"
                className={cx(field, 'h-7 text-[12px]')}
                placeholder="本场目标岗位（如：销售、产品经理、后端开发）"
                defaultValue={currentSession?.targetRole || ''}
                key={`${currentSession?.id}-${currentSession?.targetRole || ''}-role`}
                onBlur={e => saveSessionFields({ targetRole: e.target.value.trim() })}
              />
              <textarea
                className={cx(textArea, 'text-[12px]')}
                placeholder="填写本人负责的项目、职责、可核实结果"
                defaultValue={currentSession?.projectFacts || ''}
                key={`${currentSession?.id}-facts`}
                rows={3}
                onBlur={e => saveSessionFields({ projectFacts: e.target.value })}
              />
              <textarea
                className={cx(textArea, 'text-[12px]')}
                placeholder="职位描述 / 具体 JD（可选）"
                defaultValue={currentSession?.jobDescription || ''}
                key={`${currentSession?.id}-${currentSession?.jobDescription || ''}-jd`}
                rows={3}
                onBlur={e => saveSessionFields({ jobDescription: e.target.value })}
              />
            </div>
          </details>
        </aside>
      )}

      {/* 中央主内容区 */}
      <div className="@container flex-1 min-w-0 flex flex-col">
        <header className={cx('titlebar-drag h-[52px] shrink-0 flex items-center gap-2 px-3', !showRightCol && winTitlebarInset)}>
          {currentSession && !showLeftCol && <button onClick={() => setShowLeftCol(true)} className={button.icon} title="展开问题栏"><PanelLeft size={16} strokeWidth={1.75} /></button>}
          <div className="min-w-[72px] flex-1 pl-1 flex items-center gap-2">
            {currentSession && (
              <div className="truncate text-[13px] font-semibold text-label">{displayTitle}</div>
            )}
            {currentSession && onEditSession && (
              <button
                onClick={onEditSession}
                title="点击修改本场目标岗位、粘贴 JD 或切换使用的简历"
                className="inline-flex items-center gap-1 h-6 px-2 rounded-md bg-accent-soft text-accent-text hover:brightness-95 text-[11px] font-medium shrink-0 transition-all"
              >
                {sameTitleAndRole ? (
                  <>
                    <Pencil size={10} />
                    <span>{hasJd ? '已附 JD · 修改' : '岗位设置'}</span>
                  </>
                ) : (
                  <>
                    <Sparkles size={11} />
                    <span className="max-w-[140px] truncate">
                      {roleName ? `岗位：${roleName}` : '设定目标岗位'}
                    </span>
                    {hasJd && <span className="opacity-75">· JD</span>}
                  </>
                )}
              </button>
            )}
          </div>

          {/* 知识库检索范围选择 */}
          {currentSession && <div className="relative">
            <button onClick={() => setScopeOpen(!scopeOpen)} className={cx(button.plain, 'h-7 text-[12px]', activeLibraryIds.length === 0 && 'text-warning')} title="选择本场检索的知识库或指定简历">
              <BookOpen size={14} strokeWidth={1.75} />
              <span className="max-w-[180px] truncate @max-[620px]:hidden">
                {libraries.length === 0
                  ? '暂无知识库'
                  : currentSession?.documentIds !== undefined
                    ? `指定 ${currentSession.documentIds.length} 份简历/资料`
                    : activeLibraryIds.length === 0
                      ? '未选知识库'
                      : selectedLibraries.length === 1
                        ? selectedLibraries[0].name
                        : `${selectedLibraries.length} 个知识库`}
              </span>
              <ChevronDown size={12} />
            </button>
            {scopeOpen && <>
              <button aria-label="关闭知识库选择" className="fixed inset-0 z-40 cursor-default" onClick={() => setScopeOpen(false)} />
              <div className="absolute right-0 top-full mt-1.5 z-50 w-72 rounded-xl bg-elevated shadow-pop border border-separator p-1.5 animate-fade-up">
                <div className="px-2.5 pt-1.5 pb-2 text-[11px] font-semibold text-label-3">知识库：本场回答检索范围</div>
                {currentSession?.documentIds !== undefined && (
                  <div className="mx-1.5 mb-1.5 rounded-lg bg-accent-soft px-2.5 py-1.5 text-[11px] text-accent-text">
                    当前已精确限定使用 {currentSession.documentIds.length} 份简历/资料
                  </div>
                )}
                {libraries.length === 0 && <p className="px-2.5 pb-2 text-[12px] text-label-2">暂无知识库，请先在“知识库”中导入资料。</p>}
                {libraries.map(lib => {
                  const isSelected = activeLibraryIds.includes(lib.id);
                  return (
                    <button key={lib.id} onClick={() => toggleLibraryScope(lib.id)} className="w-full flex items-center gap-2.5 rounded-lg px-2.5 h-9 text-left hover:bg-fill">
                      <span className={cx('h-4 w-4 shrink-0 rounded-[5px] flex items-center justify-center', isSelected ? 'bg-accent text-white' : 'border border-label-3')}>{isSelected && <Check size={11} strokeWidth={3} />}</span>
                      <span className="flex-1 truncate text-[13px] text-label">{lib.name}</span>
                      <span className="text-[11px] text-label-3">{lib.docCount}篇</span>
                    </button>
                  );
                })}
                {onEditSession && (
                  <div className="mt-1 pt-1 border-t border-separator">
                    <button
                      onClick={() => { setScopeOpen(false); onEditSession(); }}
                      className="w-full flex items-center justify-between rounded-lg px-2.5 h-8 text-[12px] font-medium text-accent-text hover:bg-accent-soft"
                    >
                      <span>按单份简历勾选 / 修改目标岗位…</span>
                      <ChevronRight size={13} />
                    </button>
                  </div>
                )}
                {libraries.length > 0 && activeLibraryIds.length === 0 && <p className="px-2.5 py-1.5 text-[11px] text-warning">未选知识库：项目类问题将无法引用资料</p>}
              </div>
            </>}
          </div>}

          {turns.length > 0 && (
            <div className="flex items-center text-[12px] text-label-2">
              <button onClick={() => commandRef.current('previous')} disabled={turnIndex <= 0} className={button.icon} title={`上一题 (${formatShortcut('Cmd+Alt+←', 'Ctrl+Alt+←')})`}><ChevronLeft size={16} /></button>
              <span className="tabular-nums min-w-[3.2em] text-center">{turnIndex + 1} / {turns.length}</span>
              <button onClick={() => commandRef.current('next')} disabled={turnIndex >= turns.length - 1} className={button.icon} title={`下一题 (${formatShortcut('Cmd+Alt+→', 'Ctrl+Alt+→')})`}><ChevronRight size={16} /></button>
            </div>
          )}
          {currentSession && (
            <button onClick={() => setShowRightCol(!showRightCol)} className={cx(button.icon, showRightCol && 'bg-fill text-label')} title={showRightCol ? '折叠引用栏' : '展开引用栏'}>
              <PanelRight size={16} strokeWidth={1.75} />
            </button>
          )}
        </header>

        {/* 回答内容画布 */}
        <div ref={answerScrollRef} className="flex-1 overflow-y-auto">
          {currentTurn ? (
            <article key={currentTurn.id} className="max-w-[820px] mx-auto px-6 @min-[680px]:px-10 pt-8 pb-10 animate-fade-up">
              <div className="flex flex-wrap items-center gap-2 text-[12px] text-label-3">
                <Badge tone={statusTone(currentTurn)}>
                  {currentTurn.status === 'streaming' && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" />}
                  {statusText(currentTurn)}
                </Badge>
                <span className="tabular-nums">当前问题 · {new Date(currentTurn.createdAt).toLocaleTimeString()}</span>
                {currentTurn.timings?.thinking && (
                  <Badge tone={currentTurn.timings.thinking.mode === 'deep' ? 'accent' : 'neutral'}>
                    {currentTurn.timings.thinking.mode === 'deep' ? '深入思考' : '快速回答'}
                    {currentTurn.timings.thinking.source === 'fallback' && '（判断未返回）'}
                  </Badge>
                )}
              </div>
              <h1 className="mt-3 text-[13px] leading-snug font-semibold text-label select-text">{currentTurn.topic || currentTurn.question}</h1>

              {/* 回答操作栏 */}
              <div className="mt-5 flex flex-wrap items-center gap-1.5">
                {currentTurn.status === 'streaming' ? (
                  <button onClick={handleStop} className={cx(button.danger, 'h-7 rounded-full text-[12px]')}>
                    <Square size={11} fill="currentColor" />
                    <span>停止回答</span>
                  </button>
                ) : (
                  <>
                    <button onClick={handleCopy} className={button.chip}>
                      {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                      <span>{copied ? '已复制' : '复制回答'}</span>
                    </button>
                    <button onClick={() => handleSend(currentTurn.question, {...currentTurn.options, language:currentSession?.language || 'C17', audioTiming:undefined, thinkingMode:currentSession?.thinkingMode ?? 'auto'})} className={button.chip}>
                      <RotateCcw size={13} />
                      <span>重新回答</span>
                    </button>
                    {currentTurn.timings?.thinking?.mode === 'fast' && (
                      <button onClick={() => handleSend(currentTurn.question, {...currentTurn.options, language:currentSession?.language || 'C17', audioTiming:undefined, thinkingMode:'deep'})} className={button.chip}>
                        <Brain size={13} />深入重答
                      </button>
                    )}
                  </>
                )}
                <span className="mx-1 h-4 w-px bg-separator" />
                <button className={button.chip} disabled={isGenerating} onClick={()=>void handleSend(`请将下面的回答压缩成一句话。问题：${currentTurn.question}。回答：${currentTurn.answer}`, {action:'shorten'})}>再短一点</button>
                <button className={button.chip} disabled={isGenerating} onClick={()=>void handleSend(`请展开解释这道题。问题：${currentTurn.question}。已有回答：${currentTurn.answer}`, {action:'explain'})}>展开解释</button>
                <button className={button.chip} disabled={isGenerating} onClick={()=>void handleSend(questionInput.trim() || '请结合上一版代码和本次截图或报错调试，给出完整修正版。', {action:'debug', images:images.length?images:currentTurn.options?.images, imageOnly:!questionInput.trim()})}>调试提交</button>
                <button className={button.chip} disabled={!images.length || isGenerating} onClick={()=>void handleSend('只提取图片中的完整题目。', {action:'extract', images})}>只提取题目</button>
                <button
                  className={button.chip}
                  onClick={() => {
                    const sessionId = currentSession?.id;
                    if (!sessionId) return;
                    void (window as any).api
                      .clearAttachments(sessionId)
                      .then(() => {
                        if (currentSessionRef.current !== sessionId) return null;
                        setPreview(null);
                        setImages([]);
                        return (window as any).api.getTurns(sessionId);
                      })
                      .then((rows: TurnRecord[] | null) => {
                        if (!rows || currentSessionRef.current !== sessionId) return;
                        setTurns(previous =>
                          rows.map(row => {
                            const live = previous.find(t => t.id === row.id);
                            return live?.status === 'streaming' && row.status === 'streaming' && live.question === row.question
                              ? { ...row, answer: live.answer, timings: live.timings ?? row.timings }
                              : row;
                          })
                        );
                        setCurrentTurn(prev => {
                          if (!prev) return prev;
                          const matched = rows.find(r => r.id === prev.id);
                          if (!matched) return prev;
                          return prev.status === 'streaming' && matched.status === 'streaming'
                            ? { ...matched, answer: prev.answer, timings: prev.timings ?? matched.timings }
                            : matched;
                        });
                      })
                      .catch((e: any) => {
                        if (currentSessionRef.current === sessionId) setErrorMessage(e?.message || '清理截图失败');
                      });
                  }}
                >
                  清理本场截图
                </button>
              </div>

              {/* 诊断与检索依据信息 */}
              {(currentTurn.timings || currentTurn.retrieval || !!currentTurn.options?.images?.length) && (
                <div className="mt-4 space-y-1.5 text-[12px] text-label-2">
                  {!!currentTurn.options?.images?.length && <details className="group"><summary className="inline-flex items-center gap-1 hover:text-label"><ChevronRight size={12} className="transition-transform group-open:rotate-90" />本题截图（{currentTurn.options.images.length}张） · 语言按题目要求优先，否则 {currentTurn.options.language || currentSession?.language || 'C17'}</summary><div className="mt-2 flex gap-2 overflow-x-auto">{currentTurn.options.images.map(image=><img key={image.id} className="max-h-48 rounded-lg border border-separator" src={`data:${image.mimeType};base64,${image.base64}`} alt="本题截图"/>)}</div></details>}
                  {currentTurn.retrieval&&<details className="group"><summary className="inline-flex items-center gap-1 hover:text-label"><ChevronRight size={12} className="transition-transform group-open:rotate-90" />检索依据 · {currentTurn.retrieval.name||'未限定项目'} · {currentTurn.retrieval.items.length}段</summary><div className="mt-2 rounded-lg bg-surface p-3 space-y-1.5"><p>{currentTurn.retrieval.reason}</p><ul className="list-disc pl-4 space-y-0.5">{currentTurn.retrieval.items.map(item=><li key={item.chunkId}>{item.fileName} / {item.sectionPath}（{item.chars}字）</li>)}</ul>{currentTurn.retrieval.omitted.map((text,i)=><p className="text-warning" key={i}>{text}</p>)}</div></details>}
                  {currentTurn.timings && (
                    <p className="text-[11px] text-label-3 tabular-nums">
                      首字 {currentTurn.timings.firstTokenMs !== undefined ? `${currentTurn.timings.firstTokenMs}ms` : currentTurn.timings.totalMs !== undefined ? '未显示' : '等待'} · 总耗时 {currentTurn.timings.totalMs !== undefined ? `${currentTurn.timings.totalMs}ms` : '进行中'} · 排队 {currentTurn.timings.queuedMs ?? 0}ms{currentTurn.timings.speechToSubmitMs !== undefined && <> · 说完至提交 {currentTurn.timings.speechToSubmitMs}ms</>}{currentTurn.timings.retrievalMs !== undefined && <> · 上下文准备 {currentTurn.timings.retrievalMs}ms</>}{currentTurn.timings.routingMs !== undefined && <> · 难度判断 {currentTurn.timings.routingMs}ms</>}{currentTurn.timings.thinking?.source === 'completion' && <> · 补全并判断难度 {currentTurn.timings.completionMs}ms</>}{currentTurn.timings.responseMs !== undefined && <> · 接口响应头 {currentTurn.timings.responseMs}ms · {currentTurn.timings.streaming?'流式返回':'整段返回'} · 请求{currentTurn.timings.attempts}次</>}{currentTurn.timings.firstContentMs !== undefined && <> · 接口首段正文 {currentTurn.timings.firstContentMs}ms</>}{currentTurn.timings.speechToFirstTokenMs !== undefined && <> · 说完至首字 {currentTurn.timings.speechToFirstTokenMs}ms</>}
                      {currentTurn.timings.usage && currentTurn.timings.usage.totalTokens > 0 && (
                        <>
                          {' '}· Token {currentTurn.timings.usage.promptTokens}入
                          {currentTurn.timings.usage.cachedTokens ? `（缓存命中 ${Math.round((currentTurn.timings.usage.cachedTokens / Math.max(1, currentTurn.timings.usage.promptTokens)) * 100)}%）` : ''}
                          /{currentTurn.timings.usage.completionTokens}出
                        </>
                      )}
                      {!!currentTurn.timings.usage?.savedChunkCount && (
                        <> · 复用前文资料 {currentTurn.timings.usage.savedChunkCount} 段（省 {currentTurn.timings.usage.savedChars ?? 0} 字）</>
                      )}
                      {currentTurn.timings.usage?.memorySkipped && <> · 已跳过冗余记忆抽取</>}
                    </p>
                  )}
                </div>
              )}

              {/* 回答正文流式渲染区 */}
              <div className="mt-6 rounded-[28px]"><div className="rounded-[28px] bg-surface shadow-card px-8 py-7 @max-[620px]:px-5 select-text">
                {currentTurn.error && <div className="mb-4"><Notice tone="danger">{currentTurn.error}</Notice></div>}
                {currentTurn.citationWarning && <div className="mb-4"><Notice tone="warning">{currentTurn.citationWarning}</Notice></div>}
                {currentTurn.options?.action === 'explain' ? <details className="group" open={currentTurn.status === 'streaming' || undefined}><summary className="inline-flex items-center gap-1 text-[13px] font-medium text-accent-text"><ChevronRight size={14} className="transition-transform group-open:rotate-90" />解析（点击展开）</summary><div className="py-3"><AnswerContent text={currentTurn.answer || '正在生成解释…'}/></div></details> : (
                  <div className="min-w-0">
                    {currentTurn.answer ? <AnswerContent text={currentTurn.answer}/> : (currentTurn.status === 'streaming' && (
                      <div className="flex items-center gap-2.5 text-[13px] text-label-2 py-2">
                        <Loader2 size={15} className="animate-spin text-accent" />
                        <span>正在生成回答；若服务不支持流式输出，请等待完整结果…</span>
                      </div>
                    ))}
                  </div>
                )}
              </div></div>
            </article>
          ) : !currentSession ? (
            <div className="min-h-full" />
          ) : (
            <div className="min-h-full flex items-center justify-center px-6 py-8 animate-fade-up">
              <div className="w-full max-w-[420px] rounded-2xl bg-surface shadow-card border border-separator/70 p-5 text-left space-y-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-label-2">本场面试核对</span>
                  {onEditSession && (
                    <button
                      type="button"
                      onClick={onEditSession}
                      className={cx(button.link, 'h-6 px-2 text-[12px]')}
                    >
                      <Pencil size={11} />
                      <span>修改</span>
                    </button>
                  )}
                </div>

                <div className="space-y-2.5 text-[13px]">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="text-[12px] text-label-3 shrink-0">目标岗位</span>
                    <span className={cx('font-semibold text-right truncate', roleName ? 'text-label' : 'text-warning')}>
                      {roleName || '未填写（建议点击修改补充）'}
                    </span>
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-[12px] text-label-3">绑定简历 / 资料</div>
                    {scopedDocs.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {scopedDocs.slice(0, 4).map(doc => (
                          <span key={doc.id} title={doc.fileName} className="inline-flex items-center gap-1 max-w-full rounded-md bg-fill px-2 py-1 text-[12px] text-label">
                            <FileText size={12} className="text-accent shrink-0" />
                            <span className="truncate max-w-[320px]">{doc.fileName}</span>
                          </span>
                        ))}
                        {scopedDocs.length > 4 && (
                          <span className="inline-flex items-center rounded-md bg-fill px-2 py-1 text-[11px] text-label-2">
                            +{scopedDocs.length - 4} 份资料
                          </span>
                        )}
                      </div>
                    ) : selectedLibraries.length > 0 ? (
                      <div className="text-[12px] text-label-2">
                        {selectedLibraries.map(l => l.name).join('、')}
                      </div>
                    ) : (
                      <div className="text-[12px] text-warning">尚未绑定资料</div>
                    )}
                  </div>

                  <div className="space-y-1">
                    <div className="text-[12px] text-label-3">职位描述（JD）</div>
                    {hasJd ? (
                      <p className="text-[12px] leading-relaxed text-label-2 line-clamp-2 rounded-lg bg-fill px-2.5 py-1.5">
                        {currentSession.jobDescription!.trim()}
                      </p>
                    ) : (
                      <div className="text-[12px] text-label-3">未附具体 JD（按目标岗位通用要求对齐）</div>
                    )}
                  </div>
                </div>

                <div className="pt-2.5 border-t border-separator text-[11px] text-label-3">
                  已就绪 · 点击下方「开始监听」或输入问题后自动进入回答视图
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 底部提问与工具输入区 */}
        <div className="shrink-0 px-4 @min-[680px]:px-6 pb-5 pt-1">
          <div className="max-w-[820px] mx-auto space-y-2">
            {shortcutFailures.length > 0 && (
              <Notice
                tone="warning"
                action={
                  <button
                    type="button"
                    onClick={() => setShortcutFailures([])}
                    className={cx(button.icon, 'h-5 w-5 text-warning')}
                    title="关闭提示"
                    aria-label="关闭提示"
                  >
                    <X size={12} />
                  </button>
                }
              >
                快捷键冲突：{shortcutFailures.map(humanizeAccelerator).join('、')}
              </Notice>
            )}
            {errorMessage && <Notice tone="danger" action={<button onClick={() => setErrorMessage('')} className={cx(button.icon, 'h-5 w-5')} title="关闭"><X size={12} /></button>}>{errorMessage}</Notice>}
            {queuedCount > 0 && (
              <Notice tone="warning" action={<>
                <button onClick={() => void nextQuestion()} className={cx(button.link, 'h-6 text-[12px] text-warning hover:bg-warning-soft')}>下一题</button>
                <button
                  onClick={() => {
                    const sessionId = currentSession?.id;
                    if (!sessionId) return;
                    const queuedTurns = turns.filter(t => t.status === 'queued');
                    void (async () => {
                      try {
                        for (const t of queuedTurns) await (window as any).api.cancelGeneration(t.id, t.sessionId);
                        const rows: TurnRecord[] = await (window as any).api.getTurns(sessionId);
                        if (currentSessionRef.current !== sessionId) return;
                        setTurns(previous =>
                          rows.map(row => {
                            const live = previous.find(t => t.id === row.id);
                            return live?.status === 'streaming' && row.status === 'streaming' && live.question === row.question
                              ? live
                              : row;
                          })
                        );
                        setCurrentTurn(prev => {
                          if (!prev) return prev;
                          const matched = rows.find(r => r.id === prev.id);
                          if (!matched) return prev;
                          return prev.status === 'streaming' && matched.status === 'streaming' ? prev : matched;
                        });
                      } catch (e: any) {
                        if (currentSessionRef.current === sessionId) setErrorMessage(e?.message || '清空排队失败');
                      }
                    })();
                  }}
                  className={cx(button.link, 'h-6 text-[12px] text-warning hover:bg-warning-soft')}
                >
                  清空
                </button>
              </>}>待答 {queuedCount} 题</Notice>
            )}

            <AudioPanel sessionId={currentSession?.id} edit={setQuestionInput} onRequireSession={!currentSession ? onEditSession : undefined} />

            <div className="rounded-[24px]"><div className="rounded-[24px] bg-surface shadow-pop border border-separator/70 focus-within:border-accent/55 focus-within:shadow-[0_2px_8px_rgba(0,0,0,0.06),0_0_0_3px_rgba(0,113,227,0.12)] transition-all">
              {/* 待提交截图预览条 */}
              {images.length > 0 && (
                <div className="flex items-center gap-2 px-3 pt-3 overflow-x-auto">
                  {images.map(image => (
                    <div key={image.id} className="relative group shrink-0">
                      <img className="h-14 max-w-28 object-cover rounded-lg border border-separator" src={`data:${image.mimeType};base64,${image.base64}`} alt="待提交截图" />
                      <button className="absolute -top-1.5 -right-1.5 h-5 w-5 rounded-full bg-label text-canvas flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity" onClick={() => setImages(rows => rows.filter(i => i.id !== image.id))} title="删除图片">
                        <X size={11} strokeWidth={2.5} />
                      </button>
                    </div>
                  ))}
                  <div className="pl-1 text-[12px] text-label-2 shrink-0">已截取 {images.length} 张图片 · <button onClick={() => void handleSend()} className="text-accent-text font-medium hover:underline">确认提交解题 ↵</button></div>
                </div>
              )}

              <textarea
                value={questionInput}
                readOnly={!currentSession && !!onEditSession}
                onFocus={e => {
                  if (!currentSession && onEditSession) {
                    e.currentTarget.blur();
                    onEditSession();
                  }
                }}
                onChange={e => setQuestionInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (!currentSession && onEditSession) {
                      onEditSession();
                      return;
                    }
                    handleSend();
                  }
                }}
                placeholder={!currentSession ? '点击左侧「新建面试」或点击此处设定本场目标岗位后开始…' : roleName ? `输入「${roleName}」面试问题，或点击开始监听自动识别…` : '输入面试官问题，如：先做个自我介绍 / 订单重复提交如何解决？'}
                rows={2}
                className="block w-full bg-transparent px-4 pt-3.5 pb-1 text-[14px] leading-relaxed text-label placeholder:text-label-3 outline-none resize-none"
              />

              <div className="flex items-center gap-1 px-2 pb-2">
                <button disabled={isCapturing || (!currentSession && !onEditSession)} onClick={() => { if (!currentSession) { onEditSession?.(); return; } void handleScreenCapture('interactive'); }} className={cx(button.plain, 'h-7 px-2 text-[12px]')} title={`选区截图解题 (快捷键: ${formatShortcut('Cmd+Alt+X', 'Ctrl+Alt+X')})`}>
                  {isCapturing ? <Loader2 size={14} className="animate-spin" /> : <Crop size={14} strokeWidth={1.75} />}
                  <span className="@max-[600px]:hidden">选区解题</span>
                </button>
                <button disabled={isCapturing || (!currentSession && !onEditSession)} onClick={() => { if (!currentSession) { onEditSession?.(); return; } void handleScreenCapture('fullscreen'); }} className={cx(button.plain, 'h-7 px-2 text-[12px]')} title={`全屏截图解题 (快捷键: ${formatShortcut('Cmd+Shift+S', 'Ctrl+Shift+S')})`}>
                  <Camera size={14} strokeWidth={1.75} />
                  <span className="@max-[600px]:hidden">全屏</span>
                </button>
                <button disabled={isCapturing || images.length >= 8 || (!currentSession && !onEditSession)} onClick={() => { if (!currentSession) { onEditSession?.(); return; } void handleScreenCapture('interactive', true); }} className={cx(button.plain, 'h-7 px-2 text-[12px]')} title="追加截图 (最多8张)">
                  <ImagePlus size={14} strokeWidth={1.75} />
                  <span className="@max-[600px]:hidden">+截屏</span>
                </button>

                <span className="mx-1 h-4 w-px bg-separator" />

                <select
                  aria-label="编程语言"
                  className={selectField}
                  value={currentSession?.language || 'C17'}
                  onChange={e => saveSessionFields({ language: e.target.value })}
                  title="编程语言"
                >
                  {SUPPORTED_PROGRAMMING_LANGUAGES.map(lang => (
                    <option key={lang} value={lang}>{lang}</option>
                  ))}
                </select>
                <select
                  aria-label="思考模式"
                  value={currentSession?.thinkingMode ?? 'auto'}
                  onChange={e => saveSessionFields({thinkingMode:e.target.value as SessionRecord['thinkingMode']})}
                  className={cx(selectField, 'h-7 px-2 text-[12px]')}
                  title="思考模式适用于支持思考开关的 DeepSeek 模型"
                >
                  <option value="auto">自动思考</option>
                  <option value="fast">快速回答</option>
                  <option value="deep">深入思考</option>
                </select>

                <div className="flex-1" />
                {isGenerating ? (
                  <button onClick={handleStop} className="h-8 w-8 rounded-full bg-label text-canvas flex items-center justify-center hover:opacity-85 transition-opacity" title="停止回答">
                    <Square size={11} fill="currentColor" />
                  </button>
                ) : null}
                <button
                  disabled={!canSend}
                  onClick={() => handleSend()}
                  className="h-8 w-8 rounded-full bg-accent text-white flex items-center justify-center hover:bg-accent-hover disabled:bg-fill-strong disabled:text-label-3 transition-colors"
                  title={isGenerating ? '加入待答队列 (Enter)' : '发送问题 (Enter)'}
                >
                  <ArrowUp size={16} strokeWidth={2.5} />
                </button>
              </div>
            </div></div>

            {preview && (
              <details className="group text-[12px] text-label-2">
                <summary className="inline-flex items-center gap-1 hover:text-label"><ChevronRight size={12} className="transition-transform group-open:rotate-90" />最近截图 · 点击预览</summary>
                <div className="pt-2 flex items-end gap-3">
                  <img className="max-h-36 rounded-lg border border-separator" alt="最近截图" src={`data:${preview.mimeType};base64,${preview.base64}`} />
                  <button onClick={() => void handleScreenCapture('interactive')} className={cx(button.link, 'text-[12px]')}>重新选区解题</button>
                </div>
              </details>
            )}
          </div>
        </div>
      </div>

      {/* 右侧引用资料与来源栏 */}
      {showRightCol && (
        <aside className="w-[320px] shrink-0 border-l border-separator flex flex-col min-h-0 glass">
          <div className={cx('titlebar-drag h-[52px] shrink-0 flex items-center justify-between pl-4 pr-2 border-b border-separator', winTitlebarInset)}>
            <span className="text-[13px] font-semibold text-label">引用资料与来源</span>
            <button onClick={() => setShowRightCol(false)} className={button.icon} title="折叠引用栏"><PanelRight size={16} strokeWidth={1.75} /></button>
          </div>
          <div className="flex-1 overflow-y-auto p-3 space-y-2">
            {currentTurn && currentTurn.citations.length > 0 ? (
              currentTurn.citations.map((cite) => (
                <button key={cite.id} onClick={() => openCitationInspector(cite)} className="w-full text-left rounded-xl bg-surface hover:bg-fill-strong p-3 space-y-2 transition-colors">
                  <div className="flex items-center gap-1.5">
                    <Badge tone="accent">资料{cite.citationIndex}</Badge>
                    {cite.isVerified ? <Badge tone="success"><CheckCircle2 size={10} />已实际引用</Badge> : <Badge>检索候选</Badge>}
                    <span className="ml-auto text-[11px] text-label-3">{cite.page ? `第 ${cite.page} 页` : '章节'}</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[13px] font-medium text-label">
                    <FileText size={13} className="text-label-3 shrink-0" />
                    <span className="truncate">{cite.fileName}</span>
                  </div>
                  <div className="text-[12px] leading-relaxed text-label-2 line-clamp-3">{cite.snippet}</div>
                  <div className="text-[11px] text-accent-text">查看完整片段与上下文</div>
                </button>
              ))
            ) : (
              <div className="py-12 px-4 text-center text-[12px] leading-relaxed text-label-3 space-y-2">
                <Info size={20} className="mx-auto" strokeWidth={1.5} />
                <div>当前回答未引用任何资料，或未命中相关段落</div>
              </div>
            )}
          </div>
        </aside>
      )}

      {/* 引用深度检查弹窗（P1-05） */}
      {selectedCitation && (
        <div className="fixed inset-0 bg-black/30 backdrop-blur-[2px] z-50 flex items-center justify-center p-8" onClick={closeCitationInspector}>
          <div className="bg-elevated rounded-2xl max-w-2xl w-full shadow-pop border border-separator overflow-hidden animate-fade-up" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-2 px-5 h-14 border-b border-separator">
              <Badge tone="accent">资料{selectedCitation.citationIndex}</Badge>
              <span className="text-[13px] font-semibold text-label truncate">{selectedCitation.fileName}</span>
              {selectedCitation.isVerified && <Badge tone="success">回答已引用</Badge>}
              <button onClick={closeCitationInspector} className={cx(button.plain, 'ml-auto h-7')}>关闭</button>
            </div>
            <div className="px-5 pt-4 flex items-center justify-between gap-4 text-[12px] text-label-2">
              <div className="truncate"><span className="text-label-3">定位路径：</span>{selectedCitation.sectionPath || '正文'} {selectedCitation.page && `(第 ${selectedCitation.page} 页)`}</div>
              <Segmented
                value={inspectorMode}
                onChange={mode => { if (mode === 'snippet') setInspectorMode('snippet'); else if (mode === 'neighbors') void loadNeighbors(); else void loadFullDoc(); }}
                options={[
                  {id: 'snippet', label: '命中分片'},
                  {id: 'neighbors', label: <span className="inline-flex items-center gap-1"><Layers size={11} />邻近上下文</span>},
                  {id: 'full', label: <span className="inline-flex items-center gap-1"><FileSearch size={11} />整篇原文</span>}
                ]}
              />
            </div>

            {/* 检查器正文内容区 */}
            <div className="m-5 mt-3 rounded-xl bg-surface p-4 text-[13px] text-label leading-relaxed max-h-[60vh] overflow-y-auto whitespace-pre-wrap select-text space-y-3">
              {inspectorMode === 'snippet' && (
                <div>{selectedCitation.fullText || selectedCitation.snippet}</div>
              )}

              {inspectorMode === 'neighbors' && (
                neighborChunks ? (
                  neighborChunks.length > 0 ? (
                    <div className="space-y-3">
                      {neighborChunks.map((c) => (
                        <div key={c.id} className={cx('rounded-lg p-3', c.id === selectedCitation.chunkId ? 'bg-accent-soft text-label' : 'text-label-2')}>
                          <div className="text-[11px] text-label-3 mb-1">
                            分片 #{c.ordinal} · {c.sectionPath} {c.id === selectedCitation.chunkId && '(当前命中)'}
                          </div>
                          <div>{c.text}</div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-label-3 py-4 text-center">暂无可展示的相邻段落，或加载失败。</div>
                  )
                ) : (
                  <div className="text-label-3 py-4 text-center">正在加载相邻段落...</div>
                )
              )}

              {inspectorMode === 'full' && (
                fullDocText !== null ? (
                  <div>{fullDocText}</div>
                ) : (
                  <div className="text-label-3 py-4 text-center">正在读取文档全文...</div>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
