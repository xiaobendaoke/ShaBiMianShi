/** @fileoverview 悬浮辅助窗口视图，支持标准卡片与无边框纯文字隐身两种显示模式。 */

import { AnswerContent } from './AnswerContent';
import React, { useState, useEffect, useRef } from 'react';
import { Pin, PinOff, X, Eye, FileText, MousePointer, Crop, Loader2, Ghost, LayoutPanelTop, Lock } from 'lucide-react';
import { TurnRecord } from '../../../main/types';
import {
  DEFAULT_FLOATING_CONFIG,
  DEFAULT_FLOATING_SCROLL,
  extractCodeOnlyMarkdown,
  sanitizeScrollMetrics,
  type FloatingScrollAction,
  type FloatingState
} from '../../../shared/floating';
import { Badge, Kbd, cx, formatShortcut, isMacPlatform } from './ui';

const INITIAL_FLOATING_STATE: FloatingState = {
  ...DEFAULT_FLOATING_CONFIG,
  opacity: DEFAULT_FLOATING_CONFIG.cardOpacity,
  visible: true,
  clickThrough: false,
  scroll: { ...DEFAULT_FLOATING_SCROLL }
};

/** 独立悬浮窗视图，同步当前问答流、鼠标穿透锁定状态与远端滚动控制。 */
export const FloatingWindowView: React.FC = () => {
  // 保持 slots[0]=currentTurn 且 slots[1]=pinnedTurn，以兼容 componentContracts.cjs 的 hook 槽位断言。
  const [currentTurn, setCurrentTurn] = useState<TurnRecord | null>(null);
  const [pinnedTurn, setPinnedTurn] = useState<TurnRecord | null>(null);
  const [floatingState, setFloatingState] = useState<FloatingState>(INITIAL_FLOATING_STATE);
  const [showCitations, setShowCitations] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const [isClickThrough, setIsClickThrough] = useState(false);
  const [isCapturing, setIsCapturing] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const scrollRef = useRef<HTMLDivElement>(null);
  // 维护最新轮次与会话切换版本号，避免初始异步 getActiveTurn 晚到时覆盖已切换的会话或新流。
  const latestTurnRef = useRef<TurnRecord | null>(null);
  const selectedSessionRef = useRef<string | null>(null);
  const selectionVersionRef = useRef(0);
  // 节流上报滚动位置与尺寸，防止高频滚动拖慢 IPC。
  const scrollReportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 同步最新悬浮配置供流式更新 effect 读取，避免因配置变化触发不必要的依赖重跑。
  const floatingStateRef = useRef<FloatingState>(INITIAL_FLOATING_STATE);
  floatingStateRef.current = floatingState;

  const reportScrollNow = () => {
    const el = scrollRef.current;
    if (!el) return;
    const metrics = sanitizeScrollMetrics({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight
    });
    (window as any).api.reportFloatingScroll?.(metrics);
  };

  const scheduleReportScroll = () => {
    if (scrollReportTimerRef.current) return;
    scrollReportTimerRef.current = setTimeout(() => {
      scrollReportTimerRef.current = null;
      reportScrollNow();
    }, 100);
  };

  const applyScrollAction = (action: FloatingScrollAction) => {
    const el = scrollRef.current;
    if (!el || !action) return;
    if (action.type === 'top') {
      el.scrollTo?.({ top: 0, behavior: 'smooth' });
      if (!el.scrollTo) el.scrollTop = 0;
    } else if (action.type === 'bottom') {
      el.scrollTo?.({ top: el.scrollHeight, behavior: 'smooth' });
      if (!el.scrollTo) el.scrollTop = el.scrollHeight;
    } else if (action.type === 'page') {
      const step = Math.max(120, Math.round(el.clientHeight * Math.abs(action.delta)));
      const offset = action.delta >= 0 ? step : -step;
      if (el.scrollBy) {
        el.scrollBy({ top: offset, behavior: 'smooth' });
      } else {
        el.scrollTop = Math.max(0, el.scrollTop + offset);
      }
    } else if (action.type === 'ratio') {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.round(action.value * maxScroll);
    } else if (action.type === 'code') {
      const target = el.querySelector?.('[data-code-block="true"]') as HTMLElement | null;
      if (target) {
        const containerRect = el.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const nextTop = Math.max(0, el.scrollTop + (targetRect.top - containerRect.top) - 4);
        if (el.scrollTo) {
          el.scrollTo({ top: nextTop, behavior: 'smooth' });
        } else {
          el.scrollTop = nextTop;
        }
      }
    }
    // 平滑滚动动画结束后补报一次精确落点，同时立即触发节流上报。
    setTimeout(reportScrollNow, 260);
    scheduleReportScroll();
  };

  useEffect(() => {
    let mounted = true;
    const version = selectionVersionRef.current;
    void (window as any).api.getActiveTurn?.().then(async (turn: TurnRecord | null) => {
      if (!mounted || version !== selectionVersionRef.current || latestTurnRef.current) return;
      if (turn) {
        latestTurnRef.current = turn;
        selectedSessionRef.current = turn.sessionId;
        setCurrentTurn(turn);
        return;
      }
      setCurrentTurn(null);
      const sid = await Promise.resolve((window as any).api.getSelectedSession?.()).catch(() => null);
      if (!mounted || version !== selectionVersionRef.current || latestTurnRef.current) return;
      selectedSessionRef.current = sid ?? null;
    });
    const show = (turn: TurnRecord | null) => {
      latestTurnRef.current = turn;
      setCurrentTurn(turn);
    };
    const unsubSession = (window as any).api.onChatSessionSelected?.((payload: any) => {
      setErrorMessage('');
      selectionVersionRef.current++;
      selectedSessionRef.current = payload.sessionId;
      show(payload.turn ?? null);
    });
    const unsubStart = (window as any).api.onChatStreamStart?.((payload: any) => {
      if (selectedSessionRef.current && selectedSessionRef.current !== payload.sessionId) return;
      setErrorMessage('');
      selectionVersionRef.current++;
      selectedSessionRef.current = payload.sessionId;
      show({
        id: payload.turnId,
        sessionId: payload.sessionId,
        question: payload.question,
        role: 'assistant',
        answer: '',
        status: 'streaming',
        citations: [],
        createdAt: payload.createdAt
      });
    });
    const matches = (payload: any) => {
      const turn = latestTurnRef.current;
      return (
        !!turn &&
        turn.id === payload?.turnId &&
        turn.sessionId === payload?.sessionId &&
        selectedSessionRef.current === payload.sessionId &&
        turn.status === 'streaming'
      );
    };
    const offReset = (window as any).api.onChatReset?.((payload: any) => {
      if (matches(payload)) show({ ...latestTurnRef.current!, answer: '' });
    });
    const unsubToken = (window as any).api.onChatStreamToken((payload: any) => {
      if (!matches(payload) || typeof payload.token !== 'string') return;
      show({ ...latestTurnRef.current!, answer: latestTurnRef.current!.answer + payload.token });
    });
    const unsubComplete = (window as any).api.onChatStreamComplete((payload: any) => {
      if (!matches(payload) || payload.turn?.id !== payload.turnId) return;
      show({ ...payload.turn, citations: payload.turn.citations ?? [] });
    });
    const unsubError = (window as any).api.onChatStreamError((payload: any) => {
      if (!matches(payload)) return;
      if (payload.status !== 'cancelled') setErrorMessage(payload.error);
      show({ ...latestTurnRef.current!, status: payload.status === 'cancelled' ? 'cancelled' : 'error' });
    });

    void (window as any).api.getClickThrough?.().then((enabled: boolean) => {
      if (mounted) setIsClickThrough(enabled);
    });
    void (window as any).api.getFloatingState?.().then((state: FloatingState) => {
      if (!mounted || !state) return;
      setFloatingState(state);
      setIsClickThrough(Boolean(state.clickThrough));
    });

    const unsubClickThrough = (window as any).api.onClickThroughChanged?.((enabled: boolean) => {
      setIsClickThrough(enabled);
    });
    const unsubFloatingState = (window as any).api.onFloatingStateChanged?.((state: FloatingState) => {
      if (!state) return;
      setFloatingState(state);
      setIsClickThrough(Boolean(state.clickThrough));
    });
    const unsubFloatingScroll = (window as any).api.onFloatingScroll?.((action: FloatingScrollAction) => {
      applyScrollAction(action);
    });
    const unsubCommand = (window as any).api.onInterviewCommand?.((command: string) => {
      if (command === 'scroll-up') {
        applyScrollAction({ type: 'page', delta: -0.8 });
      } else if (command === 'scroll-down') {
        applyScrollAction({ type: 'page', delta: 0.8 });
      }
    });

    const onResize = () => scheduleReportScroll();
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('resize', onResize);
    }

    return () => {
      mounted = false;
      if (scrollReportTimerRef.current) {
        clearTimeout(scrollReportTimerRef.current);
        scrollReportTimerRef.current = null;
      }
      if (typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('resize', onResize);
      }
      unsubSession?.();
      unsubStart?.();
      offReset?.();
      unsubToken();
      unsubComplete();
      unsubError();
      unsubClickThrough?.();
      unsubFloatingState?.();
      unsubFloatingScroll?.();
      unsubCommand?.();
    };
  }, []);

  const displayedTurn = isPinned ? pinnedTurn : currentTurn;
  const isGhost = floatingState.mode === 'ghost';

  // 切换题目或显示模式时重置到顶部，确保长代码始终从第一行开始阅读。
  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = 0;
    }
    scheduleReportScroll();
  }, [displayedTurn?.id, isGhost, floatingState.codeOnly]);

  // 仅在显式开启自动滚动时跟随流式输出尾部；同时始终节流上报最新滚动尺寸以同步手机端控制。
  useEffect(() => {
    const el = scrollRef.current;
    if (el && displayedTurn?.status === 'streaming' && floatingStateRef.current.autoScroll) {
      el.scrollTop = el.scrollHeight;
    }
    scheduleReportScroll();
  }, [displayedTurn?.answer, floatingState.fontSize]);

  const handleToggleClickThrough = async () => {
    const next = await (window as any).api.toggleClickThrough?.();
    if (typeof next === 'boolean') setIsClickThrough(next);
  };

  const handleCaptureScreen = async (mode: 'interactive' | 'fullscreen' = 'interactive') => {
    if (isCapturing) return;
    setErrorMessage('');
    setIsCapturing(true);
    try {
      await (window as any).api.captureAndAsk(mode, selectedSessionRef.current || undefined);
    } catch (err: any) {
      setErrorMessage(err.message || '截图失败');
    } finally {
      setIsCapturing(false);
    }
  };

  const handleTogglePin = () => {
    if (isPinned) {
      setIsPinned(false);
      setPinnedTurn(null);
    } else {
      setIsPinned(true);
      setPinnedTurn(latestTurnRef.current);
    }
  };

  const handleOpacityChange = (val: number) => {
    setFloatingState(prev => ({ ...prev, cardOpacity: val, opacity: val }));
    void (window as any).api.updateFloatingConfig?.({ opacity: val });
    if (!(window as any).api.updateFloatingConfig) {
      (window as any).api.setFloatingOpacity?.(val);
    }
  };

  const handleSwitchMode = (mode: 'card' | 'ghost') => {
    void (window as any).api.updateFloatingConfig?.({ mode });
  };

  const handleClose = () => {
    (window as any).api.toggleFloatingWindow();
  };

  const hudButton = (active = false) =>
    cx(
      'h-6 w-6 inline-flex items-center justify-center rounded-md transition-colors',
      active ? 'bg-accent-soft text-accent-text' : 'text-label-2 hover:bg-fill hover:text-label'
    );

  const rawAnswerText = displayedTurn?.answer || '';
  const ghostText = isGhost && floatingState.codeOnly && rawAnswerText
    ? extractCodeOnlyMarkdown(rawAnswerText).text
    : rawAnswerText;

  const ghostTextStyle: React.CSSProperties = {
    color: floatingState.textColor,
    opacity: floatingState.ghostOpacity,
    fontSize: `${floatingState.fontSize}px`,
    filter: floatingState.blur > 0 ? `blur(${floatingState.blur}px)` : undefined
  };

  return (
    <div
      style={isGhost ? undefined : { opacity: floatingState.cardOpacity }}
      className={cx(
        'h-screen w-screen flex flex-col bg-transparent select-none overflow-hidden',
        !isGhost && 'text-label',
        (!isGhost && !isMacPlatform) || (isGhost && !isClickThrough) ? 'p-1.5' : ''
      )}
    >
      {isGhost ? (
        <div
          className={cx(
            'flex-1 min-h-0 flex flex-col overflow-hidden transition-colors',
            !isClickThrough && 'rounded-xl border border-dashed border-white/35 bg-black/25'
          )}
        >
          {/* 仅在未锁定鼠标穿透时显示拖动定位辅助条，锁定后实现无边框隐身 */}
          {!isClickThrough && (
            <div className="titlebar-drag h-7 px-2.5 flex items-center justify-between gap-2 bg-black/55 text-white/85 text-[11px] shrink-0">
              <span className="truncate">
                拖动定位 / 边缘调尺寸 · {formatShortcut('⇧⌘P', 'Ctrl+Shift+P')} 锁定隐身
              </span>
              <div className="no-drag flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => void (window as any).api.setClickThrough?.(true)}
                  className="h-5 px-2 rounded bg-white/15 hover:bg-white/25 text-white inline-flex items-center gap-1 text-[10.5px]"
                  title="锁定并开启鼠标穿透（隐藏边框）"
                >
                  <Lock size={10} />
                  <span>锁定</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchMode('card')}
                  className="h-5 px-2 rounded bg-white/15 hover:bg-white/25 text-white inline-flex items-center gap-1 text-[10.5px]"
                  title="切回标准卡片模式"
                >
                  <LayoutPanelTop size={10} />
                  <span>卡片</span>
                </button>
              </div>
            </div>
          )}

          {/* 纯文字回答表面（锁定穿透后零界面装饰） */}
          <div
            ref={scrollRef}
            onScroll={scheduleReportScroll}
            style={ghostTextStyle}
            className={cx(
              'flex-1 min-h-0 overflow-y-auto ghost-scroll-hidden ghost-text-surface px-2 py-1.5',
              !isClickThrough && 'titlebar-drag'
            )}
          >
            {ghostText ? (
              <AnswerContent text={ghostText} variant="ghost" monoFont={floatingState.monoFont} />
            ) : !isClickThrough ? (
              <div className="h-full flex items-center justify-center text-center opacity-80 px-3">
                纯文字隐身区：把这里拖到 VS Code 暗色空白处，再按 {formatShortcut('⇧⌘P', 'Ctrl+Shift+P')} 或手机点「鼠标穿透」锁定隐身
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        <div
          className={cx(
            'flex-1 min-h-0 flex flex-col bg-elevated/90 backdrop-blur-2xl border border-separator rounded-2xl overflow-hidden',
            !isMacPlatform && 'shadow-pop'
          )}
        >
          {/* 可拖动标题栏 */}
          <div className="titlebar-drag h-9 px-3 flex items-center justify-between shrink-0 border-b border-separator">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={cx(
                  'h-2 w-2 rounded-full shrink-0',
                  displayedTurn?.status === 'streaming' ? 'bg-accent animate-pulse' : 'bg-success'
                )}
              />
              <span className="text-[12px] font-semibold text-label truncate">傻逼面试 · 悬浮辅助</span>
              {isPinned && <Badge tone="warning">已固定</Badge>}
            </div>

            <div className="no-drag flex items-center gap-0.5">
              <button
                onClick={() => handleSwitchMode('ghost')}
                className={hudButton()}
                title="切换为极简纯文字隐身模式（无边框、默认穿透、可手机调色）"
              >
                <Ghost size={13} />
              </button>
              <button
                onClick={() => handleCaptureScreen('interactive')}
                disabled={isCapturing}
                className={hudButton()}
                title={`选区截屏识题 (快捷键: ${formatShortcut('Cmd+Alt+X', 'Ctrl+Alt+X')})`}
              >
                {isCapturing ? <Loader2 size={13} className="animate-spin text-accent" /> : <Crop size={13} />}
              </button>
              <button
                onClick={handleToggleClickThrough}
                className={hudButton(isClickThrough)}
                title={
                  isClickThrough
                    ? `退出鼠标穿透 (快捷键: ${formatShortcut('Cmd+Shift+P', 'Ctrl+Shift+P')})`
                    : `开启鼠标穿透 (点击穿透至后方应用，快捷键: ${formatShortcut('Cmd+Shift+P', 'Ctrl+Shift+P')})`
                }
              >
                <MousePointer size={13} />
              </button>
              <div className="flex items-center gap-1 px-1" title="调节透明度">
                <Eye size={12} className="text-label-3" />
                <input
                  type="range"
                  min="0.25"
                  max="1.0"
                  step="0.05"
                  value={floatingState.cardOpacity}
                  onChange={e => handleOpacityChange(parseFloat(e.target.value))}
                  className="w-14 h-1 accent-[var(--accent)]"
                />
              </div>
              <button
                onClick={handleTogglePin}
                className={hudButton(isPinned)}
                title={isPinned ? '取消固定回答' : '固定当前回答'}
              >
                {isPinned ? <PinOff size={13} /> : <Pin size={13} />}
              </button>
              <button onClick={handleClose} className={cx(hudButton(), 'hover:text-danger')} title="关闭悬浮窗">
                <X size={13} />
              </button>
            </div>
          </div>

          {/* 鼠标穿透生效提示条 */}
          {isClickThrough && (
            <div className="bg-accent-soft px-3 py-1 text-[11px] text-accent-text flex items-center justify-between shrink-0">
              <span>穿透模式已生效：鼠标点击将穿透至后方应用</span>
              <Kbd>{formatShortcut('⇧⌘P', 'Ctrl+Shift+P')} 退出</Kbd>
            </div>
          )}

          {errorMessage && (
            <div className="text-[12px] text-danger px-3 py-1.5 bg-danger-soft flex items-center justify-between gap-2 shrink-0" role="alert">
              <span className="min-w-0 break-words">{errorMessage}</span>
              <button
                type="button"
                onClick={() => setErrorMessage('')}
                className="h-5 w-5 shrink-0 inline-flex items-center justify-center rounded hover:bg-danger/15 text-danger"
                title="关闭提示"
                aria-label="关闭提示"
              >
                <X size={12} />
              </button>
            </div>
          )}

          {/* 主体区域：问题与回答 */}
          <div className="flex-1 flex flex-col px-4 pt-3 pb-3 overflow-hidden">
            {displayedTurn ? (
              <>
                <div className="text-[13px] font-semibold text-label leading-snug line-clamp-2 shrink-0">
                  {displayedTurn.question}
                </div>

                <div ref={scrollRef} onScroll={scheduleReportScroll} className="flex-1 overflow-y-auto pt-2 pr-1 select-text">
                  <AnswerContent text={displayedTurn.answer || '等待生成...'} />
                </div>

                {displayedTurn.citationWarning && (
                  <div className="mt-2 rounded-lg bg-warning-soft px-2.5 py-1.5 text-[11px] text-warning shrink-0">
                    {displayedTurn.citationWarning}
                  </div>
                )}

                {/* 引用资料展开条 */}
                {(displayedTurn.citations || []).length > 0 && (
                  <div className="pt-2 mt-2 border-t border-separator flex items-center shrink-0">
                    <button
                      onClick={() => setShowCitations(!showCitations)}
                      className="text-[11px] text-accent-text hover:underline flex items-center gap-1"
                    >
                      <FileText size={11} />
                      <span>
                        {showCitations ? '隐藏引用' : `展开 ${(displayedTurn.citations || []).length} 处引用资料`}
                      </span>
                    </button>
                  </div>
                )}

                {showCitations && (displayedTurn.citations || []).length > 0 && (
                  <div className="max-h-24 overflow-y-auto mt-1.5 rounded-lg bg-fill px-2.5 py-2 text-[11px] text-label-2 space-y-1">
                    {(displayedTurn.citations || []).map(c => (
                      <div key={c.id} className="truncate">
                        <strong className="text-accent-text font-medium">资料{c.citationIndex}</strong> {c.fileName} (
                        {c.sectionPath}): {c.snippet}
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="flex-1 flex items-center justify-center text-[12px] text-label-3">
                暂无回答，在主窗口输入问题开始辅导
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
