/** @fileoverview 手机联动端主界面，负责配对鉴权、SSE 实时同步、答案阅读与远程遥控电脑端。 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Mic,
  MicOff,
  Pause,
  Play,
  Zap,
  Camera,
  BookOpen,
  Sun,
  Moon,
  Send,
  Square,
  Copy,
  Check,
  RotateCcw,
  Brain,
  ArrowDown,
  Image as ImageIcon,
  FileText,
  RefreshCw,
  LogOut,
  ChevronDown,
  ChevronUp,
  Lock,
  Loader2,
  UserRound,
  MoreHorizontal,
  X,
  Ghost
} from 'lucide-react';
import type { SessionMemory, ThinkingMode, TranscriptRecord } from '../../../main/types';
import type { FloatingConfigPatch, FloatingScrollAction, FloatingState } from '../../../shared/floating';
import type {
  LanAudioState,
  LanImageRef,
  LanQuickAction,
  LanScreenPreview,
  LanScreenStage,
  LanSessionSummary,
  LanSnapshot,
  LanTurnRecord
} from '../../../shared/lanSync';
import { AnswerContent } from '../components/AnswerContent';
import { Badge, cx } from '../components/ui';
import { SUPPORTED_PROGRAMMING_LANGUAGES } from '../../../shared/interview';
import { copyTextSafe, mobileApi, UnauthorizedError } from './api';
import { DrawerTab, MobileDrawer } from './MobileDrawer';
import { FloatingControlSheet } from './FloatingControlSheet';

type ConnectionState = 'connecting' | 'connected' | 'reconnecting';
type FontScale = 'sm' | 'md' | 'lg';

const FONT_CYCLE: FontScale[] = ['sm', 'md', 'lg'];
const FONT_LABEL: Record<FontScale, string> = { sm: '小', md: '中', lg: '大' };

/** 按创建时间升序排列对话轮次副本，避免直接修改原数组。 */
function sortTurns(rows: LanTurnRecord[]): LanTurnRecord[] {
  return [...rows].sort((a, b) => a.createdAt - b.createdAt);
}

/** 按创建时间与序号排序字幕并仅保留最近 200 条，防止移动端长时间运行时内存膨胀。 */
function sortTranscripts(rows: TranscriptRecord[]): TranscriptRecord[] {
  return [...rows].sort((a, b) => a.createdAt - b.createdAt || a.sequence - b.sequence).slice(-200);
}

/** 手机联动端根组件，协调配对状态、SSE 事件流、阅读视图与各控制面板。 */
export const MobileApp: React.FC = () => {
  const [darkMode, setDarkMode] = useState(() => {
    const saved = localStorage.getItem('sb_mobile_dark');
    if (saved !== null) return saved === 'true';
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
  });
  const [fontScale, setFontScale] = useState<FontScale>(() => {
    const saved = localStorage.getItem('sb_mobile_font') as FontScale | null;
    return saved && FONT_CYCLE.includes(saved) ? saved : 'md';
  });

  const [authState, setAuthState] = useState<'checking' | 'paired' | 'unpaired'>('checking');
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [pairError, setPairError] = useState('');
  const [pairing, setPairing] = useState(false);

  const [connState, setConnState] = useState<ConnectionState>('connecting');
  const [allowControl, setAllowControl] = useState(true);
  const [sessions, setSessions] = useState<LanSessionSummary[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [turns, setTurns] = useState<LanTurnRecord[]>([]);
  const [currentTurnId, setCurrentTurnId] = useState<string | null>(null);
  const [followingLatest, setFollowingLatest] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);

  const [transcripts, setTranscripts] = useState<TranscriptRecord[]>([]);
  const [audioState, setAudioState] = useState<LanAudioState | null>(null);
  const [memory, setMemory] = useState<SessionMemory | null>(null);
  const [screenBusy, setScreenBusy] = useState(false);
  const [screenStage, setScreenStage] = useState<LanScreenStage | null>(null);
  const [screenPreview, setScreenPreview] = useState<LanScreenPreview | null>(null);
  const [floatingState, setFloatingState] = useState<FloatingState | null>(null);
  const [floatingSheetOpen, setFloatingSheetOpen] = useState(false);
  const [mirrorScroll, setMirrorScroll] = useState(() => localStorage.getItem('sb_mobile_mirror_scroll') === 'true');

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('history');
  const [menuOpen, setMenuOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(true);
  const [questionExpanded, setQuestionExpanded] = useState(false);
  const [questionInput, setQuestionInput] = useState('');
  const [thinkingMode, setThinkingMode] = useState<ThinkingMode>('auto');
  const [sending, setSending] = useState(false);
  const [copiedAnswer, setCopiedAnswer] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LanImageRef | null>(null);
  const [nearBottom, setNearBottom] = useState(true);
  const [toast, setToast] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);

  const answerScrollRef = useRef<HTMLDivElement>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const selectedSessionRef = useRef<string | null>(null);
  const followingLatestRef = useRef(true);
  const nearBottomRef = useRef(true);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafScrollRef = useRef<number | null>(null);
  const mirrorScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingMirrorRatioRef = useRef<number | null>(null);
  const allowControlRef = useRef(true);
  const floatingVisibleRef = useRef(false);
  const mirrorScrollRef = useRef(false);
  const authCheckingRef = useRef(false);
  const turnsRef = useRef<LanTurnRecord[]>([]);
  const countedTurnIdsRef = useRef<Set<string>>(new Set());
  // 递增快照请求序号，丢弃晚到的过期乱序快照响应，避免覆盖较新会话或轮次状态。
  const snapshotSeqRef = useRef(0);

  // 通过 ref 镜像高频读取状态，避免 SSE 回调与滚动节流器捕获陈旧闭包值。
  selectedSessionRef.current = selectedSessionId;
  followingLatestRef.current = followingLatest;
  nearBottomRef.current = nearBottom;
  allowControlRef.current = allowControl;
  floatingVisibleRef.current = Boolean(floatingState?.visible);
  mirrorScrollRef.current = mirrorScroll;
  turnsRef.current = turns;

  const showToast = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ text, tone });
    toastTimerRef.current = setTimeout(() => setToast(null), tone === 'error' ? 3600 : 2200);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('mobile-dark', darkMode);
    localStorage.setItem('sb_mobile_dark', String(darkMode));
  }, [darkMode]);

  useEffect(() => {
    localStorage.setItem('sb_mobile_font', fontScale);
  }, [fontScale]);

  useEffect(() => {
    localStorage.setItem('sb_mobile_mirror_scroll', String(mirrorScroll));
  }, [mirrorScroll]);

  useEffect(() => {
    return () => {
      if (mirrorScrollTimerRef.current) {
        clearTimeout(mirrorScrollTimerRef.current);
        mirrorScrollTimerRef.current = null;
      }
    };
  }, []);

  /** 应用电脑端全量快照；切换会话或未处于跟随模式时保留当前阅读焦点。 */
  const applySnapshot = useCallback((snap: LanSnapshot, preserveSelection = true) => {
    const prevSession = selectedSessionRef.current;
    const sessionChanged = prevSession !== snap.selectedSessionId;

    setAllowControl(snap.allowControl);
    setSessions(snap.sessions);
    setSelectedSessionId(snap.selectedSessionId);
    const sorted = sortTurns(snap.turns);
    turnsRef.current = sorted;
    setTurns(sorted);
    setTranscripts(sortTranscripts(snap.transcripts));
    setAudioState(snap.audioState);
    setMemory(snap.memory);
    setScreenBusy(snap.screenBusy);
    setScreenStage(snap.screenStage);
    setScreenPreview(snap.screenPreview ?? null);
    if (snap.floating) setFloatingState(snap.floating);

    const latestId = snap.activeTurnId || sorted.at(-1)?.id || null;
    if (sessionChanged || !preserveSelection || followingLatestRef.current) {
      countedTurnIdsRef.current.clear();
      setFollowingLatest(true);
      setUnreadCount(0);
      setCurrentTurnId(latestId);
    } else {
      setCurrentTurnId(prevId => (prevId && sorted.some(t => t.id === prevId) ? prevId : latestId));
    }
  }, []);

  /** 拉取电脑端最新快照，遇到 401 时关闭 SSE 并退回配对页面。 */
  const syncSnapshot = useCallback(
    async (preserveSelection = true) => {
      const seq = ++snapshotSeqRef.current;
      try {
        const snap = await mobileApi.getSnapshot();
        if (seq !== snapshotSeqRef.current) return false;
        applySnapshot(snap, preserveSelection);
        return true;
      } catch (err: any) {
        if (seq !== snapshotSeqRef.current) return false;
        if (err instanceof UnauthorizedError) {
          eventSourceRef.current?.close();
          eventSourceRef.current = null;
          setAuthState('unpaired');
          setPairError(err.message);
          return false;
        }
        showToast(err?.message || '同步状态失败', 'error');
        return false;
      }
    },
    [applySnapshot, showToast]
  );

  // 首次加载时检查当前同源 Cookie 是否已完成配对鉴权。
  useEffect(() => {
    let active = true;
    void mobileApi
      .getAuthStatus()
      .then(res => {
        if (!active) return;
        setAllowControl(res.allowControl);
        setAuthState(res.authenticated ? 'paired' : 'unpaired');
      })
      .catch(() => {
        if (active) setAuthState('unpaired');
      });
    return () => {
      active = false;
    };
  }, []);

  // 配对成功后建立 SSE 长连接，并在页面恢复可见或网络重连时自动补偿同步。
  useEffect(() => {
    if (authState !== 'paired') return;
    let disposed = false;

    const connectSse = () => {
      if (disposed) return;
      eventSourceRef.current?.close();
      setConnState('connecting');
      const es = new EventSource('/api/events');
      eventSourceRef.current = es;

      const parse = (event: MessageEvent) => {
        try {
          return JSON.parse(event.data);
        } catch {
          return null;
        }
      };

      es.addEventListener('connected', event => {
        const data = parse(event as MessageEvent);
        if (typeof data?.allowControl === 'boolean') setAllowControl(data.allowControl);
        setConnState('connected');
        void syncSnapshot(true);
      });

      es.addEventListener('lan:config', event => {
        const data = parse(event as MessageEvent);
        if (typeof data?.allowControl === 'boolean') {
          setAllowControl(data.allowControl);
          showToast(data.allowControl ? '电脑端已开启手机遥控' : '电脑端已切换为只读模式');
        }
      });

      es.addEventListener('lan:kicked', event => {
        const data = parse(event as MessageEvent);
        es.close();
        eventSourceRef.current = null;
        setAuthState('unpaired');
        setPairError(data?.reason || '连接已被电脑端断开，请重新扫码或输入配对码');
      });

      es.addEventListener('chat:session', event => {
        const data = parse(event as MessageEvent);
        setScreenPreview(null);
        countedTurnIdsRef.current.clear();
        if (Array.isArray(data?.sessions)) setSessions(data.sessions);
        void syncSnapshot(false);
      });

      es.addEventListener('chat:session-updated', event => {
        const data = parse(event as MessageEvent);
        if (Array.isArray(data?.sessions)) {
          setSessions(data.sessions);
        } else if (data?.session?.id) {
          setSessions(prev => prev.map(s => (s.id === data.session.id ? data.session : s)));
        }
      });

      es.addEventListener('chat:queued', event => {
        const data = parse(event as MessageEvent);
        if (data?.sessionId === selectedSessionRef.current) {
          void syncSnapshot(true);
        }
      });

      es.addEventListener('chat:start', event => {
        const data = parse(event as MessageEvent);
        if (!data || data.sessionId !== selectedSessionRef.current) return;
        const turn: LanTurnRecord = data.turn || {
          id: data.turnId,
          sessionId: data.sessionId,
          role: 'assistant',
          question: data.question || '',
          answer: '',
          status: 'streaming',
          citations: [],
          createdAt: data.createdAt || Date.now()
        };
        if (!turn.options?.images?.length) {
          setScreenPreview(prev => (!data.turn && prev && prev.sessionId === turn.sessionId ? prev : null));
        }
        const alreadyExists = turnsRef.current.some(t => t.id === turn.id && t.status !== 'queued');
        setTurns(prev => {
          const next = sortTurns([...prev.filter(t => t.id !== turn.id), turn]);
          turnsRef.current = next;
          return next;
        });
        if (followingLatestRef.current) {
          countedTurnIdsRef.current.clear();
          setCurrentTurnId(turn.id);
          setUnreadCount(0);
        } else if (!alreadyExists && !countedTurnIdsRef.current.has(turn.id)) {
          countedTurnIdsRef.current.add(turn.id);
          setUnreadCount(c => c + 1);
        }
      });

      es.addEventListener('chat:reset', event => {
        const data = parse(event as MessageEvent);
        if (!data || data.sessionId !== selectedSessionRef.current) return;
        setTurns(prev => {
          const next = prev.map(t => (t.id === data.turnId ? { ...t, answer: '' } : t));
          turnsRef.current = next;
          return next;
        });
      });

      es.addEventListener('chat:progress', event => {
        const data = parse(event as MessageEvent);
        if (!data || data.sessionId !== selectedSessionRef.current) return;
        setTurns(prev => {
          const next = prev.map(t => (t.id === data.turnId ? { ...t, timings: data.timings } : t));
          turnsRef.current = next;
          return next;
        });
      });

      es.addEventListener('chat:token', event => {
        const data = parse(event as MessageEvent);
        if (!data || data.sessionId !== selectedSessionRef.current || typeof data.token !== 'string') return;
        setTurns(prev => {
          const next = prev.map(t =>
            t.id === data.turnId
              ? {
                  ...t,
                  answer: t.answer + data.token,
                  status: 'streaming' as const,
                  timings: data.timings || t.timings
                }
              : t
          );
          turnsRef.current = next;
          return next;
        });
      });

      es.addEventListener('chat:complete', event => {
        const data = parse(event as MessageEvent);
        if (!data || data.sessionId !== selectedSessionRef.current || !data.turn) return;
        setScreenPreview(null);
        const finished = data.turn as LanTurnRecord;
        setTurns(prev => {
          const next = sortTurns([...prev.filter(t => t.id !== finished.id), finished]);
          turnsRef.current = next;
          return next;
        });
      });

      es.addEventListener('chat:error', event => {
        const data = parse(event as MessageEvent);
        if (!data || data.sessionId !== selectedSessionRef.current) return;
        setScreenPreview(null);
        const nextStatus = data.status === 'cancelled' ? ('cancelled' as const) : ('error' as const);
        setTurns(prev => {
          const next = prev.map(t =>
            t.id === data.turnId ? { ...t, status: nextStatus, error: data.error, timings: data.timings ?? t.timings } : t
          );
          turnsRef.current = next;
          return next;
        });
        if (nextStatus === 'error' && data.error) {
          showToast(data.error, 'error');
        }
      });

      es.addEventListener('audio:state', event => {
        const data = parse(event as MessageEvent);
        if (!data) return;
        if (!data.running) {
          setAudioState(prev => (prev && prev.captureId === data.captureId ? null : prev?.sessionId === data.sessionId ? null : prev));
        } else {
          setAudioState(data as LanAudioState);
        }
      });

      es.addEventListener('audio:transcript', event => {
        const data = parse(event as MessageEvent) as TranscriptRecord | null;
        if (!data || data.sessionId !== selectedSessionRef.current) return;
        setTranscripts(prev => sortTranscripts([...prev.filter(x => x.id !== data.id), data]));
      });

      es.addEventListener('audio:error', event => {
        const data = parse(event as MessageEvent);
        if (data?.error) showToast(`语音提示：${data.error}`, 'error');
      });

      es.addEventListener('screen:busy', event => {
        setScreenBusy(Boolean(parse(event as MessageEvent)));
      });

      es.addEventListener('screen:stage', event => {
        const data = parse(event as MessageEvent);
        if (data) setScreenStage(data as LanScreenStage);
      });

      es.addEventListener('screen:preview', event => {
        const data = parse(event as MessageEvent) as LanScreenPreview | null;
        if (data && data.sessionId === selectedSessionRef.current) {
          setScreenPreview(data);
        }
      });

      es.addEventListener('screen:error', event => {
        const data = parse(event as MessageEvent);
        if (data?.error) showToast(`截屏失败：${data.error}`, 'error');
      });

      es.addEventListener('memory:changed', event => {
        const data = parse(event as MessageEvent) as SessionMemory | null;
        if (data && data.sessionId === selectedSessionRef.current) {
          setMemory(data);
        }
      });

      es.addEventListener('window:floating-state', event => {
        const data = parse(event as MessageEvent) as FloatingState | null;
        if (data && typeof data === 'object') {
          setFloatingState(data);
        }
      });

      es.onerror = () => {
        if (disposed) return;
        setConnState('reconnecting');
        if (authCheckingRef.current) return;
        authCheckingRef.current = true;
        // 主动核验是鉴权被撤销还是瞬时网络抖动，单飞互斥避免断网重连期堆积探测请求耗尽同源连接池。
        void mobileApi
          .getAuthStatus()
          .then(
            res => {
              if (!disposed && !res.authenticated) {
                es.close();
                eventSourceRef.current = null;
                setAuthState('unpaired');
                setPairError('连接已失效，请重新输入 6 位配对码或重新扫码');
              }
            },
            () => {
              // 网络仍处于离线状态，交由 EventSource 内置机制自动重连。
            }
          )
          .finally(() => {
            authCheckingRef.current = false;
          });
      };
    };

    void syncSnapshot(false);
    connectSse();

    const handleResume = () => {
      if (document.hidden) return;
      void syncSnapshot(true);
      if (!eventSourceRef.current || eventSourceRef.current.readyState === EventSource.CLOSED) {
        connectSse();
      }
    };

    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('online', handleResume);

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('online', handleResume);
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
    };
  }, [authState, showToast, syncSnapshot]);

  const currentTurn = useMemo(() => {
    if (!turns.length) return null;
    if (currentTurnId) {
      const found = turns.find(t => t.id === currentTurnId);
      if (found) return found;
    }
    return turns.at(-1) || null;
  }, [turns, currentTurnId]);

  const currentTurnIndex = useMemo(
    () => (currentTurn ? turns.findIndex(t => t.id === currentTurn.id) : -1),
    [turns, currentTurn]
  );

  // 切换题目时回到顶部并重置问题展开状态。
  useEffect(() => {
    setQuestionExpanded(false);
    setNearBottom(true);
    answerScrollRef.current?.scrollTo({ top: 0 });
  }, [currentTurn?.id]);

  // 仅当用户跟随最新且未手动上滑时，流式输出期间平滑滚动到底部。
  useEffect(() => {
    if (currentTurn?.status !== 'streaming' || !followingLatestRef.current || !nearBottomRef.current) return;
    if (rafScrollRef.current) cancelAnimationFrame(rafScrollRef.current);
    rafScrollRef.current = requestAnimationFrame(() => {
      const el = answerScrollRef.current;
      if (el && nearBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    return () => {
      if (rafScrollRef.current) cancelAnimationFrame(rafScrollRef.current);
    };
  }, [currentTurn?.answer, currentTurn?.status]);

  /** 维护“是否贴近底部”的回滞阈值（56/32 px），并在开启镜像滚屏时按 80 ms 节流同步滚动比例。 */
  const handleScroll = () => {
    const el = answerScrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distance > 56 && nearBottomRef.current) {
      setNearBottom(false);
    } else if (distance < 32 && !nearBottomRef.current) {
      setNearBottom(true);
    }

    if (mirrorScrollRef.current && allowControlRef.current && floatingVisibleRef.current) {
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll > 16) {
        pendingMirrorRatioRef.current = Math.max(0, Math.min(1, el.scrollTop / maxScroll));
        if (!mirrorScrollTimerRef.current) {
          mirrorScrollTimerRef.current = setTimeout(() => {
            mirrorScrollTimerRef.current = null;
            const ratio = pendingMirrorRatioRef.current;
            pendingMirrorRatioRef.current = null;
            if (ratio !== null && mirrorScrollRef.current && allowControlRef.current) {
              void mobileApi.scrollFloating({ type: 'ratio', value: ratio }).catch(() => {});
            }
          }, 80);
        }
      }
    }
  };

  const handleSelectHistoryTurn = (turn: LanTurnRecord) => {
    const isLatest = turns.at(-1)?.id === turn.id;
    setFollowingLatest(isLatest);
    if (isLatest) {
      countedTurnIdsRef.current.clear();
      setUnreadCount(0);
    }
    setCurrentTurnId(turn.id);
  };

  const handleJumpLatest = () => {
    const latest = turns.at(-1);
    countedTurnIdsRef.current.clear();
    setFollowingLatest(true);
    setUnreadCount(0);
    if (latest) setCurrentTurnId(latest.id);
    setNearBottom(true);
    requestAnimationFrame(() => {
      const el = answerScrollRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    });
  };

  const handlePairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = pairCodeInput.replace(/\D/g, '').slice(0, 6);
    if (cleaned.length !== 6) {
      setPairError('请输入 6 位数字配对码');
      return;
    }
    setPairing(true);
    setPairError('');
    try {
      const res = await mobileApi.pair(cleaned);
      setAllowControl(res.allowControl);
      setPairCodeInput('');
      setAuthState('paired');
    } catch (err: any) {
      setPairError(err?.message || '配对失败');
    } finally {
      setPairing(false);
    }
  };

  /** 统一执行远端遥控请求，集中处理未配对错误与提示反馈。 */
  const runRemote = async (fn: () => Promise<any>, okMessage?: string) => {
    try {
      const res = await fn();
      if (okMessage) showToast(okMessage);
      return res;
    } catch (err: any) {
      if (err instanceof UnauthorizedError) {
        setAuthState('unpaired');
        setPairError(err.message);
        return null;
      }
      showToast(err?.message || '操作失败', 'error');
      return null;
    }
  };

  const handleSessionSelect = async (sessionId: string) => {
    if (!sessionId) return;
    if (!allowControl) {
      showToast('当前为只读模式，请在电脑端切换会话', 'error');
      return;
    }
    const res = await runRemote(() => mobileApi.selectSession(sessionId));
    if (res?.snapshot) {
      snapshotSeqRef.current++;
      applySnapshot(res.snapshot, false);
    }
  };

  const currentSessionSummary = useMemo(
    () => sessions.find(s => s.id === selectedSessionId) || null,
    [sessions, selectedSessionId]
  );
  const currentLanguage = currentSessionSummary?.language || 'C17';

  const handleLanguageChange = async (language: string) => {
    if (!selectedSessionId || !language) return;
    if (!allowControl) {
      showToast('当前为只读模式，请在电脑端切换语言', 'error');
      return;
    }
    const res = await runRemote(() => mobileApi.setSessionLanguage(selectedSessionId, language), `编程作答语言已切换为 ${language}`);
    if (res?.session) {
      setSessions(prev => prev.map(s => (s.id === res.session.id ? res.session : s)));
    }
  };

  const handleAsk = async (explicitText?: string) => {
    const text = (explicitText ?? questionInput).trim();
    if (!text || sending) return;
    if (!selectedSessionId) {
      showToast('请先在顶部选择一个面试会话', 'error');
      return;
    }
    setSending(true);
    try {
      const res = await runRemote(() =>
        mobileApi.askQuestion({ sessionId: selectedSessionId, question: text, thinkingMode })
      );
      if (res?.ok) {
        if (!explicitText) setQuestionInput('');
        setFollowingLatest(true);
        setUnreadCount(0);
        setNearBottom(true);
      }
    } finally {
      setSending(false);
    }
  };

  const handleQuickAction = async (quickAction: LanQuickAction) => {
    if (!selectedSessionId || !currentTurn || sending) return;
    setSending(true);
    try {
      const res = await runRemote(() =>
        mobileApi.askQuestion({
          sessionId: selectedSessionId,
          quickAction,
          targetTurnId: currentTurn.id,
          thinkingMode
        })
      );
      if (res?.ok) {
        setFollowingLatest(true);
        setUnreadCount(0);
        setNearBottom(true);
      }
    } finally {
      setSending(false);
    }
  };

  const handleCancel = async () => {
    if (!selectedSessionId) return;
    await runRemote(() => mobileApi.cancelGeneration({ sessionId: selectedSessionId, turnId: currentTurn?.id }), '已停止生成');
  };

  const handleCapture = async (mode: 'fullscreen' | 'interactive' = 'fullscreen') => {
    if (!selectedSessionId || screenBusy) return;
    showToast(mode === 'fullscreen' ? '正在触发电脑全屏截屏识题…' : '请在电脑端框选题目区域…');
    const res = await runRemote(() => mobileApi.captureScreen({ mode, sessionId: selectedSessionId }));
    if (res?.cancelled) showToast('截屏已取消');
  };

  const handleAudioControl = async (action: 'toggle' | 'stop' | 'self' | 'auto' | 'immediate') => {
    const res = await runRemote(() => mobileApi.controlAudio(action));
    if (res?.message) showToast(res.message);
    if (res && 'audioState' in res) {
      setAudioState(res.audioState);
    }
  };

  const handleUpdateFloating = async (patch: FloatingConfigPatch): Promise<boolean> => {
    const res = await runRemote(() => mobileApi.updateFloatingConfig(patch));
    if (res?.floating) {
      setFloatingState(res.floating);
      return true;
    }
    return false;
  };

  const handleResetFloating = async () => {
    const res = await runRemote(() => mobileApi.resetFloatingConfig(), '悬浮窗已恢复默认样式');
    if (res?.floating) {
      setFloatingState(res.floating);
    }
  };

  const handleScrollFloating = async (action: FloatingScrollAction) => {
    if (!floatingState?.visible) {
      showToast('请先打开电脑悬浮窗', 'error');
      return;
    }
    await runRemote(() => mobileApi.scrollFloating(action));
  };

  const handleCopyAnswer = async () => {
    if (!currentTurn?.answer) return;
    const ok = await copyTextSafe(currentTurn.answer);
    if (ok) {
      setCopiedAnswer(true);
      showToast('已复制回答内容');
      setTimeout(() => setCopiedAnswer(false), 1800);
    } else {
      showToast('复制失败，请长按文本手动复制', 'error');
    }
  };

  const handleLogout = async () => {
    setMenuOpen(false);
    try {
      await mobileApi.logout();
    } catch {
      // 退出登录时的网络异常无需阻断本地退回配对流程。
    }
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    setAuthState('unpaired');
  };

  const cycleFontScale = () => {
    const idx = FONT_CYCLE.indexOf(fontScale);
    const next = FONT_CYCLE[(idx + 1) % FONT_CYCLE.length];
    setFontScale(next);
    showToast(`字号：${FONT_LABEL[next]}`);
  };

  // 取实时音频流中的最新字幕，若为空则回退到最近一条非空历史字幕。
  const latestSubtitle = useMemo(() => {
    if (audioState?.text?.trim()) return audioState.text.trim();
    for (let i = transcripts.length - 1; i >= 0; i--) {
      if (transcripts[i].text?.trim()) return transcripts[i].text.trim();
    }
    return '';
  }, [audioState?.text, transcripts]);

  const currentImages = useMemo<LanImageRef[]>(() => {
    if (currentTurn?.options?.images?.length) return currentTurn.options.images;
    if (screenPreview && currentTurn?.status === 'streaming') return [screenPreview.image];
    return [];
  }, [currentTurn, screenPreview]);

  // 鉴权检查中的过渡界面。
  if (authState === 'checking') {
    return (
      <div className="h-[100dvh] w-screen bg-canvas text-label flex flex-col items-center justify-center gap-3">
        <Loader2 size={24} className="animate-spin text-accent" />
        <p className="text-[13px] text-label-2">正在连接电脑端…</p>
      </div>
    );
  }

  // 未配对时的 6 位配对码输入界面。
  if (authState === 'unpaired') {
    return (
      <div className="h-[100dvh] w-screen bg-canvas text-label flex flex-col items-center justify-center px-6">
        <div className="w-full max-w-[360px] rounded-2xl border border-separator bg-surface shadow-card p-6 space-y-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-[#0894ff] via-[#c959dd] to-[#ff9004] text-white flex items-center justify-center text-[12px] font-black">
                SB
              </div>
              <div>
                <h1 className="text-[16px] font-semibold text-label leading-tight">傻逼面试 · 手机联动</h1>
                <p className="text-[11.5px] text-label-2 mt-0.5">局域网实时同步与遥控</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setDarkMode(v => !v)}
              className="h-8 w-8 rounded-full bg-fill text-label-2 inline-flex items-center justify-center"
              title="切换深浅色"
            >
              {darkMode ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </div>

          <form onSubmit={handlePairSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-[12.5px] text-label-2 flex items-center gap-1.5">
                <Lock size={13} />
                <span>请输入电脑端显示的 6 位配对码</span>
              </label>
              <input
                type="tel"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={7}
                value={pairCodeInput}
                onChange={e => setPairCodeInput(e.target.value.replace(/[^\d\s]/g, '').slice(0, 7))}
                placeholder="例如：482915"
                className="w-full h-12 rounded-xl bg-fill border border-separator px-4 text-center font-mono text-[22px] tracking-[0.32em] text-label placeholder:text-[14px] placeholder:tracking-normal placeholder:text-label-3"
              />
            </div>

            {pairError && (
              <div className="rounded-xl bg-danger-soft text-danger px-3 py-2 text-[12.5px] leading-snug">
                {pairError}
              </div>
            )}

            <button
              type="submit"
              disabled={pairing}
              className="w-full h-11 rounded-xl bg-accent hover:bg-accent-hover text-white text-[14px] font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              {pairing && <Loader2 size={16} className="animate-spin" />}
              <span>连接电脑</span>
            </button>
          </form>

          <p className="text-[11.5px] text-label-3 text-center leading-relaxed">
            也可直接使用手机相机扫描电脑端“手机联动”二维码免密直连
          </p>
        </div>
      </div>
    );
  }

  const isStreaming = currentTurn?.status === 'streaming';
  const isListening = Boolean(audioState?.running);
  const isPaused = Boolean(audioState?.paused);
  const isSelfSpeaking = Boolean(audioState?.selfSpeaking);
  const queuedCount = turns.filter(t => t.status === 'queued').length;

  return (
    <div className={cx('h-[100dvh] w-screen flex flex-col bg-canvas text-label overflow-hidden', `mobile-font-${fontScale}`)}>
      {/* 1. 紧凑顶部状态栏 */}
      <header className="h-12 px-2.5 border-b border-separator bg-surface flex items-center gap-1.5 shrink-0">
        <div className="flex items-center gap-1.5 shrink-0" title={connState === 'connected' ? '已实时同步' : '重连中'}>
          <span
            className={cx(
              'h-2.5 w-2.5 rounded-full',
              connState === 'connected' ? 'bg-success' : 'bg-warning animate-pulse'
            )}
          />
        </div>

        {/* 会话选择器 */}
        <div className="flex-1 min-w-0">
          <select
            value={selectedSessionId || ''}
            disabled={!allowControl || sessions.length === 0}
            onChange={e => void handleSessionSelect(e.target.value)}
            aria-label="切换面试会话"
            className="w-full h-8 rounded-lg bg-fill border border-transparent px-2 text-[13px] font-semibold text-label truncate disabled:opacity-80"
          >
            {sessions.length === 0 ? (
              <option value="">暂无会话</option>
            ) : (
              <>
                {!selectedSessionId && <option value="">请选择面试会话…</option>}
                {sessions.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.targetRole ? `${s.title} · ${s.targetRole}` : s.title}
                  </option>
                ))}
              </>
            )}
          </select>
        </div>

        {/* 编程语言选择器 */}
        {selectedSessionId && (
          <select
            value={currentLanguage}
            disabled={!allowControl}
            onChange={e => void handleLanguageChange(e.target.value)}
            aria-label="编程语言"
            title="当前编程作答语言（与电脑端实时同步）"
            className="h-8 max-w-[82px] rounded-lg bg-accent-soft text-accent-text border border-transparent px-1.5 text-[11.5px] font-semibold shrink-0 disabled:opacity-80"
          >
            {SUPPORTED_PROGRAMMING_LANGUAGES.map(lang => (
              <option key={lang} value={lang} className="bg-elevated text-label">
                {lang}
              </option>
            ))}
          </select>
        )}

        {!allowControl && (
          <Badge tone="neutral">只读</Badge>
        )}

        <button
          type="button"
          onClick={() => setFloatingSheetOpen(true)}
          className={cx(
            'relative h-8 w-8 rounded-lg inline-flex items-center justify-center shrink-0 transition-colors',
            floatingState?.visible
              ? floatingState.mode === 'ghost'
                ? 'bg-accent-soft text-accent-text'
                : 'bg-success-soft text-success'
              : 'bg-fill text-label-2'
          )}
          title="控制电脑悬浮窗（隐身纯文字 / 调色 / 清晰度 / 翻页）"
          aria-label="悬浮窗控制"
        >
          <Ghost size={15} />
          {floatingState?.visible && (
            <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-current" />
          )}
        </button>

        <button
          type="button"
          onClick={cycleFontScale}
          className="h-8 px-2 rounded-lg bg-fill text-[12px] font-semibold text-label-2 shrink-0"
          title="切换字号大小"
        >
          Aa
        </button>

        <button
          type="button"
          onClick={() => setDarkMode(v => !v)}
          className="h-8 w-8 rounded-lg bg-fill text-label-2 inline-flex items-center justify-center shrink-0"
          title={darkMode ? '切到浅色' : '切到深色护眼'}
        >
          {darkMode ? <Sun size={15} /> : <Moon size={15} />}
        </button>

        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => setMenuOpen(v => !v)}
            className="h-8 w-8 rounded-lg bg-fill text-label-2 inline-flex items-center justify-center"
            aria-label="更多操作"
          >
            <MoreHorizontal size={16} />
          </button>
          {menuOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setMenuOpen(false)} />
              <div className="absolute right-0 top-10 z-40 w-44 rounded-xl border border-separator bg-elevated shadow-pop p-1.5 space-y-0.5 text-[12.5px]">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    void syncSnapshot(true).then(ok => ok && showToast('已与电脑同步最新状态'));
                  }}
                  className="w-full h-9 px-2.5 rounded-lg hover:bg-fill flex items-center gap-2 text-label"
                >
                  <RefreshCw size={14} />
                  <span>立即同步快照</span>
                </button>
                {allowControl && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        setComposerOpen(v => !v);
                      }}
                      className="w-full h-9 px-2.5 rounded-lg hover:bg-fill flex items-center gap-2 text-label"
                    >
                      {composerOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                      <span>{composerOpen ? '收起输入框' : '展开输入框'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        void handleCapture('interactive');
                      }}
                      className="w-full h-9 px-2.5 rounded-lg hover:bg-fill flex items-center gap-2 text-label"
                    >
                      <Camera size={14} />
                      <span>触发电脑选区截屏</span>
                    </button>
                    {isListening && (
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          void handleAudioControl('stop');
                        }}
                        className="w-full h-9 px-2.5 rounded-lg hover:bg-danger-soft text-danger flex items-center gap-2"
                      >
                        <MicOff size={14} />
                        <span>彻底停止收音</span>
                      </button>
                    )}
                  </>
                )}
                <div className="my-1 border-t border-separator" />
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="w-full h-9 px-2.5 rounded-lg hover:bg-danger-soft text-danger flex items-center gap-2"
                >
                  <LogOut size={14} />
                  <span>断开配对</span>
                </button>
              </div>
            </>
          )}
        </div>
      </header>

      {/* 2. 实时字幕状态条 */}
      <button
        type="button"
        onClick={() => {
          setDrawerTab('transcripts');
          setDrawerOpen(true);
        }}
        className="w-full min-h-[34px] px-3 py-1.5 border-b border-separator bg-fill/60 flex items-center gap-2 text-left shrink-0"
      >
        <span
          className={cx(
            'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10.5px] font-semibold shrink-0',
            isListening
              ? isSelfSpeaking
                ? 'bg-warning-soft text-warning'
                : isPaused
                  ? 'bg-fill-strong text-label-2'
                  : 'bg-danger-soft text-danger'
              : 'bg-fill-strong text-label-3'
          )}
        >
          {isListening && !isPaused && !isSelfSpeaking && <span className="h-1.5 w-1.5 rounded-full bg-current animate-ping" />}
          <span>
            {!isListening ? '未收音' : isSelfSpeaking ? '我说中' : isPaused ? '已暂停' : audioState?.phase || '收音中'}
          </span>
        </span>
        <span className="flex-1 min-w-0 truncate text-[12px] text-label-2">
          {screenBusy
            ? `📸 ${screenStage?.stage === 'captured' ? '已截屏，正在识题…' : '电脑正在截屏识题…'}`
            : latestSubtitle || (isListening ? '等待对方说话…' : '点击查看完整字幕记录')}
        </span>
        <span className="text-[11px] text-label-3 shrink-0">字幕 ▸</span>
      </button>

      {/* 3. 当前题目头部信息区 */}
      {currentTurn && (
        <div className="px-3.5 py-2.5 border-b border-separator bg-surface shrink-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-bold text-accent-text tabular-nums">
                Q{currentTurnIndex + 1}/{turns.length}
              </span>
              <Badge
                tone={
                  currentTurn.status === 'streaming'
                    ? 'accent'
                    : currentTurn.status === 'error'
                      ? 'danger'
                      : currentTurn.status === 'queued'
                        ? 'warning'
                        : currentTurn.status === 'cancelled'
                          ? 'neutral'
                          : 'success'
                }
              >
                {currentTurn.status === 'streaming' && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" />}
                {currentTurn.status === 'streaming'
                  ? '生成中'
                  : currentTurn.status === 'queued'
                    ? '排队中'
                    : currentTurn.status === 'error'
                      ? '失败'
                      : currentTurn.status === 'cancelled'
                        ? '已取消'
                        : '已完成'}
              </Badge>
              {currentTurn.timings?.thinking && (
                <Badge tone={currentTurn.timings.thinking.mode === 'deep' ? 'accent' : 'neutral'}>
                  {currentTurn.timings.thinking.mode === 'deep' ? '深度' : '快速'}
                </Badge>
              )}
              {currentTurn.timings?.usage?.cachedTokens && currentTurn.timings.usage.promptTokens > 0 ? (
                <Badge tone="success">
                  缓存 {Math.round((currentTurn.timings.usage.cachedTokens / currentTurn.timings.usage.promptTokens) * 100)}%
                </Badge>
              ) : currentTurn.timings?.usage?.savedChunkCount ? (
                <Badge tone="success">复用 {currentTurn.timings.usage.savedChunkCount} 段</Badge>
              ) : null}
              {queuedCount > 0 && <Badge tone="warning">待答 {queuedCount}</Badge>}
            </div>

            <button
              type="button"
              onClick={() => (followingLatest ? setFollowingLatest(false) : handleJumpLatest())}
              className={cx(
                'px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0',
                followingLatest ? 'bg-success-soft text-success' : 'bg-warning-soft text-warning'
              )}
            >
              {followingLatest ? '跟随最新' : '停留浏览'}
            </button>
          </div>

          <div
            onClick={() => setQuestionExpanded(v => !v)}
            className={cx(
              'text-[14px] font-semibold text-label leading-snug select-text',
              !questionExpanded && 'line-clamp-2'
            )}
          >
            {currentTurn.topic || currentTurn.question}
          </div>

          {currentImages.length > 0 && (
            <div className="flex items-center gap-1.5 pt-0.5 overflow-x-auto">
              {currentImages.map((img, i) => (
                <button
                  key={img.id}
                  type="button"
                  onClick={() => setLightboxImage(img)}
                  className="h-7 px-2.5 rounded-lg bg-accent-soft text-accent-text text-[11.5px] font-medium inline-flex items-center gap-1 shrink-0"
                >
                  <ImageIcon size={12} />
                  <span>查看截屏原图{currentImages.length > 1 ? ` #${i + 1}` : ''}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 4. 回答主阅读区 */}
      <div className="relative flex-1 min-h-0">
        <div
          ref={answerScrollRef}
          onScroll={handleScroll}
          className="h-full overflow-y-auto px-4 pt-3.5 pb-14 select-text"
        >
          {currentTurn ? (
            <div className="max-w-[760px] mx-auto space-y-4">
              {currentTurn.error && (
                <div className="rounded-xl bg-danger-soft text-danger px-3 py-2 text-[12.5px]">
                  {currentTurn.error}
                </div>
              )}
              {currentTurn.citationWarning && (
                <div className="rounded-xl bg-warning-soft text-warning px-3 py-2 text-[12px]">
                  {currentTurn.citationWarning}
                </div>
              )}

              {currentTurn.answer ? (
                <div className={cx(isStreaming && 'streaming-caret')}>
                  <AnswerContent text={currentTurn.answer} />
                </div>
              ) : isStreaming ? (
                <div className="py-10 flex items-center justify-center gap-2 text-[13.5px] text-label-2">
                  <Loader2 size={16} className="animate-spin text-accent" />
                  <span>正在生成回答…</span>
                </div>
              ) : (
                <div className="py-10 text-center text-[13px] text-label-3">等待生成回答…</div>
              )}

              {/* 可折叠引用资料入口条 */}
              {currentTurn.citations.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setDrawerTab('citations');
                    setDrawerOpen(true);
                  }}
                  className="w-full rounded-xl border border-separator bg-surface px-3.5 py-2.5 flex items-center justify-between text-[12.5px] text-label-2"
                >
                  <span className="inline-flex items-center gap-1.5 font-medium text-label">
                    <FileText size={14} className="text-accent-text" />
                    <span>引用了 {currentTurn.citations.length} 处知识库 / 简历资料</span>
                  </span>
                  <span className="text-accent-text font-medium">查看 ▸</span>
                </button>
              )}
            </div>
          ) : (
            <div className="h-full flex flex-col items-center justify-center text-center px-6 space-y-2">
              <div className="text-[15px] font-semibold text-label">
                {selectedSessionId ? '已与电脑同步，等待提问' : '请先在顶部选择一个面试会话'}
              </div>
              <p className="text-[12.5px] text-label-2 leading-relaxed">
                电脑端的语音转写、截屏识题与流式回答都会实时同步到这里；你也可以直接使用底部遥控栏操作电脑。
              </p>
            </div>
          )}
        </div>

        {/* 回到最新悬浮胶囊按钮 */}
        {(!followingLatest || !nearBottom || unreadCount > 0) && turns.length > 0 && (
          <button
            type="button"
            onClick={handleJumpLatest}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 h-8 px-3.5 rounded-full bg-accent text-white shadow-pop text-[12px] font-medium inline-flex items-center gap-1.5"
          >
            <ArrowDown size={13} />
            <span>{unreadCount > 0 ? `有 ${unreadCount} 条新回答 · 回到最新` : '回到底部 / 最新'}</span>
          </button>
        )}

        {/* 瞬态消息提示 */}
        {toast && (
          <div
            className={cx(
              'absolute top-2.5 left-1/2 -translate-x-1/2 z-30 max-w-[90vw] px-3.5 py-1.5 rounded-full text-[12px] font-medium shadow-pop whitespace-nowrap truncate',
              toast.tone === 'error' ? 'bg-danger text-white' : 'bg-label text-canvas'
            )}
          >
            {toast.text}
          </div>
        )}
      </div>

      {/* 5. 回答快捷操作栏 */}
      {currentTurn && (
        <div className="px-2.5 py-1.5 border-t border-separator bg-surface flex items-center gap-1.5 overflow-x-auto shrink-0">
          {isStreaming && allowControl ? (
            <button
              type="button"
              onClick={() => void handleCancel()}
              className="h-7 px-3 rounded-full bg-danger text-white text-[12px] font-medium inline-flex items-center gap-1.5 shrink-0"
            >
              <Square size={11} fill="currentColor" />
              <span>停止生成</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => void handleCopyAnswer()}
                className="h-7 px-2.5 rounded-full bg-fill text-[11.5px] text-label inline-flex items-center gap-1 shrink-0"
              >
                {copiedAnswer ? <Check size={12} className="text-success" /> : <Copy size={12} />}
                <span>{copiedAnswer ? '已复制' : '复制'}</span>
              </button>
              {allowControl && (
                <>
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => void handleQuickAction('shorten')}
                    className="h-7 px-2.5 rounded-full bg-fill text-[11.5px] text-label shrink-0 disabled:opacity-50"
                  >
                    更精简
                  </button>
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => void handleQuickAction('explain')}
                    className="h-7 px-2.5 rounded-full bg-fill text-[11.5px] text-label shrink-0 disabled:opacity-50"
                  >
                    讲详细
                  </button>
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => void handleQuickAction('retry')}
                    className="h-7 px-2.5 rounded-full bg-fill text-[11.5px] text-label inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                  >
                    <RotateCcw size={11} />
                    <span>重答</span>
                  </button>
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => void handleQuickAction('deep_retry')}
                    className="h-7 px-2.5 rounded-full bg-accent-soft text-accent-text text-[11.5px] font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                  >
                    <Brain size={11} />
                    <span>深入重答</span>
                  </button>
                  {floatingState?.visible && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleScrollFloating({ type: 'page', delta: -0.8 })}
                        className="h-7 px-2.5 rounded-full bg-fill text-[11.5px] text-label inline-flex items-center gap-0.5 shrink-0"
                        title="电脑悬浮窗上一页"
                      >
                        <ChevronUp size={12} />
                        <span>浮窗上页</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleScrollFloating({ type: 'page', delta: 0.8 })}
                        className="h-7 px-2.5 rounded-full bg-accent-soft text-accent-text text-[11.5px] font-medium inline-flex items-center gap-0.5 shrink-0"
                        title="电脑悬浮窗下一页"
                      >
                        <ChevronDown size={12} />
                        <span>
                          浮窗下页
                          {(floatingState.scroll?.totalPages || 1) > 1
                            ? ` ${floatingState.scroll.page}/${floatingState.scroll.totalPages}`
                            : ''}
                        </span>
                      </button>
                    </>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* 6. 底部拇指区遥控栏与输入框 */}
      <footer className="border-t border-separator bg-elevated px-2.5 pt-2 mobile-safe-bottom space-y-2 shrink-0">
        <div className="grid grid-cols-5 gap-1.5">
          <button
            type="button"
            disabled={!allowControl}
            onClick={() => void handleAudioControl('toggle')}
            className={cx(
              'h-11 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors disabled:opacity-40',
              isListening
                ? isPaused
                  ? 'bg-warning-soft text-warning'
                  : 'bg-danger-soft text-danger'
                : 'bg-fill text-label'
            )}
          >
            {isListening ? isPaused ? <Play size={15} /> : <Pause size={15} /> : <Mic size={15} />}
            <span>{!isListening ? '收音' : isPaused ? '继续' : '暂停'}</span>
          </button>

          <button
            type="button"
            disabled={!allowControl || !isListening}
            onClick={() => void handleAudioControl('self')}
            className={cx(
              'h-11 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors disabled:opacity-40',
              isSelfSpeaking ? 'bg-warning text-white' : 'bg-fill text-label'
            )}
          >
            <UserRound size={15} />
            <span>{isSelfSpeaking ? '我说中' : '我正在说'}</span>
          </button>

          <button
            type="button"
            disabled={!allowControl || !isListening}
            onClick={() => void handleAudioControl('immediate')}
            className="h-11 rounded-xl bg-accent-soft text-accent-text flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold disabled:opacity-40"
          >
            <Zap size={15} />
            <span>立即答</span>
          </button>

          <button
            type="button"
            disabled={!allowControl || screenBusy}
            onClick={() => void handleCapture('fullscreen')}
            className={cx(
              'h-11 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium disabled:opacity-40',
              screenBusy ? 'bg-accent text-white' : 'bg-fill text-label'
            )}
          >
            {screenBusy ? <Loader2 size={15} className="animate-spin" /> : <Camera size={15} />}
            <span>{screenBusy ? '识题中' : '截屏'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setDrawerTab('history');
              setDrawerOpen(true);
            }}
            className="relative h-11 rounded-xl bg-fill text-label flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium"
          >
            <BookOpen size={15} />
            <span>抽屉</span>
            {turns.length > 0 && (
              <span className="absolute top-1 right-1.5 min-w-[15px] h-[15px] px-1 rounded-full bg-accent text-white text-[9.5px] leading-[15px] text-center tabular-nums">
                {turns.length}
              </span>
            )}
          </button>
        </div>

        {/* 可折叠提问输入框 */}
        {allowControl && composerOpen && (
          <form
            onSubmit={e => {
              e.preventDefault();
              void handleAsk();
            }}
            className="flex items-center gap-1.5"
          >
            <input
              type="text"
              value={questionInput}
              onChange={e => setQuestionInput(e.target.value)}
              placeholder="输入问题或补充追问…"
              className="flex-1 min-w-0 h-10 rounded-xl bg-fill border border-separator px-3 text-[13.5px] text-label placeholder:text-label-3"
            />
            <select
              value={thinkingMode}
              onChange={e => setThinkingMode(e.target.value as ThinkingMode)}
              aria-label="思考深度"
              className="h-10 rounded-xl bg-fill border border-separator px-2 text-[12px] text-label-2 shrink-0"
            >
              <option value="auto">自动</option>
              <option value="fast">快速</option>
              <option value="deep">深度</option>
            </select>
            <button
              type="submit"
              disabled={!questionInput.trim() || sending || !selectedSessionId}
              className="h-10 w-10 rounded-xl bg-accent text-white inline-flex items-center justify-center shrink-0 disabled:opacity-40"
              aria-label="发送提问"
            >
              {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={15} />}
            </button>
          </form>
        )}
      </footer>

      {/* 底部四合一抽屉 */}
      <MobileDrawer
        open={drawerOpen}
        tab={drawerTab}
        onTabChange={setDrawerTab}
        onClose={() => setDrawerOpen(false)}
        allowControl={allowControl}
        sessionId={selectedSessionId}
        turns={turns}
        currentTurn={currentTurn}
        transcripts={transcripts}
        memory={memory}
        onSelectTurn={handleSelectHistoryTurn}
        onFillQuestion={text => {
          setComposerOpen(true);
          setQuestionInput(text);
        }}
        onAskDirectly={text => void handleAsk(text)}
        onMemoryChange={setMemory}
        onToast={showToast}
        onSyncNeeded={() => void syncSnapshot(true)}
      />

      {/* 悬浮窗隐身控制面板 */}
      <FloatingControlSheet
        open={floatingSheetOpen}
        onClose={() => setFloatingSheetOpen(false)}
        allowControl={allowControl}
        floatingState={floatingState}
        mirrorScroll={mirrorScroll}
        onToggleMirrorScroll={() => {
          setMirrorScroll(prev => {
            const next = !prev;
            showToast(next ? '已开启：手机滑动答案将同步滚动电脑悬浮窗' : '已关闭同步手机滚屏');
            return next;
          });
        }}
        onUpdateConfig={handleUpdateFloating}
        onResetConfig={handleResetFloating}
        onScrollFloating={handleScrollFloating}
      />

      {/* 全屏图片灯箱预览 */}
      {lightboxImage && (
        <div
          className="fixed inset-0 z-50 bg-black/90 flex flex-col items-center justify-center p-3"
          onClick={() => setLightboxImage(null)}
        >
          <button
            type="button"
            onClick={() => setLightboxImage(null)}
            className="absolute top-4 right-4 h-9 w-9 rounded-full bg-white/15 text-white inline-flex items-center justify-center"
            aria-label="关闭预览"
          >
            <X size={18} />
          </button>
          <img
            src={lightboxImage.url}
            alt="截屏原图"
            className="max-h-[85dvh] max-w-[95vw] rounded-xl object-contain"
            onClick={e => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
};
