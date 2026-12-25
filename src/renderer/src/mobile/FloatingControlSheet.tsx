/** @fileoverview 手机端控制电脑悬浮窗隐身样式、主题预设与翻页滚动的底部面板。 */

import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Eye,
  EyeOff,
  Ghost,
  Lock,
  Unlock,
  ChevronUp,
  ChevronDown,
  Code2,
  ArrowUpToLine,
  ArrowDownToLine,
  RotateCcw,
  Sun,
  Moon,
  Link2
} from 'lucide-react';
import {
  DEFAULT_FLOATING_CONFIG,
  DEFAULT_FLOATING_SCROLL,
  FLOATING_PRESETS,
  shiftHexBrightness,
  type FloatingConfigPatch,
  type FloatingScrollAction,
  type FloatingState
} from '../../../shared/floating';
import { cx } from '../components/ui';

/** `FloatingControlSheet` 组件的输入属性。 */
interface FloatingControlSheetProps {
  open: boolean;
  onClose: () => void;
  allowControl: boolean;
  floatingState: FloatingState | null;
  mirrorScroll: boolean;
  onToggleMirrorScroll: () => void;
  onUpdateConfig: (patch: FloatingConfigPatch) => Promise<boolean | void>;
  onResetConfig: () => Promise<void>;
  onScrollFloating: (action: FloatingScrollAction) => Promise<void>;
}

/** 隐身效果实时预览区支持的编辑器背景色板。 */
const PREVIEW_BACKGROUNDS = [
  { id: 'dark-plus', label: 'Dark+', color: '#1e1e1e' },
  { id: 'one-dark', label: 'OneDark', color: '#282c34' },
  { id: 'gh-dark', label: 'GH Dark', color: '#0d1117' },
  { id: 'light', label: '浅色', color: '#f5f5f7' }
] as const;

/** 尚未收到电脑端推送状态时使用的默认悬浮窗回退状态。 */
const FALLBACK_STATE: FloatingState = {
  ...DEFAULT_FLOATING_CONFIG,
  opacity: DEFAULT_FLOATING_CONFIG.cardOpacity,
  visible: false,
  clickThrough: false,
  scroll: { ...DEFAULT_FLOATING_SCROLL }
};

/** 渲染电脑悬浮窗隐身参数调节与远程翻页控制的底部弹窗。 */
export const FloatingControlSheet: React.FC<FloatingControlSheetProps> = ({
  open,
  onClose,
  allowControl,
  floatingState,
  mirrorScroll,
  onToggleMirrorScroll,
  onUpdateConfig,
  onResetConfig,
  onScrollFloating
}) => {
  const remote = floatingState || FALLBACK_STATE;
  const [draft, setDraft] = useState<FloatingState>(remote);
  const [previewBg, setPreviewBg] = useState<string>('#1e1e1e');

  const draggingRef = useRef(false);
  const lastLocalEditAtRef = useRef(0);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPatchRef = useRef<FloatingConfigPatch | null>(null);
  const remoteRef = useRef<FloatingState>(remote);
  remoteRef.current = remote;

  // 用户未拖拽滑块且已过本地防抖窗口时用远端状态覆盖本地草稿；若仍在 260ms 保护窗内，则在保护窗结束后自动补对齐。
  useEffect(() => {
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    if (draggingRef.current) return;
    const elapsed = Date.now() - lastLocalEditAtRef.current;
    if (elapsed < 260) {
      syncTimerRef.current = setTimeout(() => {
        syncTimerRef.current = null;
        if (!draggingRef.current && Date.now() - lastLocalEditAtRef.current >= 260) {
          setDraft(remoteRef.current);
        }
      }, 260 - elapsed);
      return;
    }
    setDraft(remote);
  }, [remote]);

  useEffect(() => {
    if (!open) draggingRef.current = false;
  }, [open]);

  useEffect(() => {
    return () => {
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, []);

  if (!open) return null;

  const isGhost = draft.mode === 'ghost';
  const activeOpacity = isGhost ? draft.ghostOpacity : draft.cardOpacity;
  const minOpacity = isGhost ? 0.05 : 0.25;

  /** 向电脑端发送配置补丁；请求失败或被拒绝时回滚本地草稿至最新远端状态。 */
  const sendPatch = (patch: FloatingConfigPatch) => {
    void Promise.resolve(onUpdateConfig(patch))
      .then(result => {
        if (result === false) {
          lastLocalEditAtRef.current = 0;
          setDraft(remoteRef.current);
        }
      })
      .catch(() => {
        lastLocalEditAtRef.current = 0;
        setDraft(remoteRef.current);
      });
  };

  /** 立即刷新节流队列中尚未发送的悬浮窗配置补丁。 */
  const flushPendingPatch = () => {
    if (throttleTimerRef.current) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    const patch = pendingPatchRef.current;
    pendingPatchRef.current = null;
    if (patch) {
      sendPatch(patch);
    }
  };

  /** 先乐观更新本地草稿状态，再按需节流（60 ms）或立即向电脑端发送配置补丁。 */
  const applyLocalAndSend = (patch: FloatingConfigPatch, immediate = false) => {
    if (!allowControl) return;
    lastLocalEditAtRef.current = Date.now();

    setDraft(prev => {
      const nextMode = patch.mode ?? prev.mode;
      const nextCardOpacity =
        patch.cardOpacity !== undefined
          ? patch.cardOpacity
          : patch.opacity !== undefined && nextMode === 'card'
            ? patch.opacity
            : prev.cardOpacity;
      const nextGhostOpacity =
        patch.ghostOpacity !== undefined
          ? patch.ghostOpacity
          : patch.opacity !== undefined && nextMode === 'ghost'
            ? patch.opacity
            : prev.ghostOpacity;
      // 切换模式时若未显式指定穿透属性，则隐身模式默认开启鼠标穿透，卡片模式默认关闭。
      const nextClickThrough =
        patch.clickThrough !== undefined
          ? patch.clickThrough
          : patch.mode && patch.mode !== prev.mode
            ? patch.mode === 'ghost'
            : prev.clickThrough;
      return {
        ...prev,
        ...patch,
        mode: nextMode,
        cardOpacity: nextCardOpacity,
        ghostOpacity: nextGhostOpacity,
        opacity: nextMode === 'ghost' ? nextGhostOpacity : nextCardOpacity,
        clickThrough: nextClickThrough,
        visible: patch.visible !== undefined ? patch.visible : prev.visible
      };
    });

    if (immediate) {
      pendingPatchRef.current = null;
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      sendPatch(patch);
      return;
    }

    // 连续滑块拖动合并 patch 并按 60 ms 节流上报，减少局域网请求抖动。
    pendingPatchRef.current = { ...(pendingPatchRef.current || {}), ...patch };
    if (!throttleTimerRef.current) {
      throttleTimerRef.current = setTimeout(() => {
        throttleTimerRef.current = null;
        const queued = pendingPatchRef.current;
        pendingPatchRef.current = null;
        if (queued) sendPatch(queued);
      }, 60);
    }
  };

  const handleBrightnessShift = (delta: number) => {
    const nextColor = shiftHexBrightness(draft.textColor, delta);
    applyLocalAndSend({ textColor: nextColor }, true);
  };

  const handleOpacityStep = (delta: number) => {
    const next = Math.max(minOpacity, Math.min(1, Math.round((activeOpacity + delta) * 100) / 100));
    applyLocalAndSend(
      isGhost ? { ghostOpacity: next, opacity: next } : { cardOpacity: next, opacity: next },
      true
    );
  };

  const handleDragEnd = () => {
    draggingRef.current = false;
    flushPendingPatch();
  };

  const scrollInfo = remote.scroll || DEFAULT_FLOATING_SCROLL;
  const progressPct = Math.round((scrollInfo.progress || 0) * 100);

  return (
    <div className="fixed inset-0 z-40 flex flex-col justify-end bg-black/45 backdrop-blur-[2px]" onClick={onClose}>
      <div
        className="w-full max-h-[82dvh] rounded-t-2xl bg-elevated border-t border-separator shadow-pop flex flex-col overflow-hidden animate-fade-up mobile-safe-bottom"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="悬浮窗隐身控制"
      >
        {/* 顶部标题栏 */}
        <div className="px-4 pt-2.5 pb-2 border-b border-separator flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <Ghost size={16} className="text-accent-text" />
            <span className="text-[14px] font-semibold text-label">电脑悬浮窗 · 隐身调参</span>
            <span
              className={cx(
                'px-1.5 py-0.5 rounded-md text-[10.5px] font-medium',
                remote.visible
                  ? isGhost
                    ? 'bg-accent-soft text-accent-text'
                    : 'bg-success-soft text-success'
                  : 'bg-fill text-label-3'
              )}
            >
              {remote.visible ? (isGhost ? '隐身已开' : '已显示') : '已隐藏'}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-7 w-7 inline-flex items-center justify-center rounded-full text-label-2 hover:bg-fill"
            aria-label="关闭控制面板"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-3.5 py-3 space-y-3.5">
          {!allowControl && (
            <div className="rounded-xl bg-warning-soft text-warning px-3 py-2 text-[12px]">
              当前电脑端为只读模式，请在电脑端开启“允许手机远程遥控”后调节悬浮窗。
            </div>
          )}

          {/* 1. VS Code 深色背景实时隐身预览 */}
          <div className="rounded-xl border border-separator overflow-hidden">
            <div className="px-2.5 py-1.5 bg-surface border-b border-separator flex items-center justify-between gap-2 text-[11px]">
              <span className="text-label-2 font-medium">VS Code 背景隐身预览</span>
              <div className="flex items-center gap-1">
                {PREVIEW_BACKGROUNDS.map(bg => (
                  <button
                    key={bg.id}
                    type="button"
                    onClick={() => setPreviewBg(bg.color)}
                    className={cx(
                      'px-1.5 py-0.5 rounded text-[10px] font-medium border transition-colors',
                      previewBg === bg.color
                        ? 'border-accent text-accent-text bg-accent-soft'
                        : 'border-transparent text-label-3 hover:text-label'
                    )}
                  >
                    {bg.label}
                  </button>
                ))}
              </div>
            </div>
            <div
              style={{ backgroundColor: previewBg }}
              className="relative px-3 py-2.5 min-h-[68px] flex flex-col justify-center overflow-hidden"
            >
              <div
                style={{
                  color: draft.textColor,
                  opacity: activeOpacity,
                  fontSize: `${draft.fontSize}px`,
                  filter: draft.blur > 0 ? `blur(${draft.blur}px)` : undefined
                }}
                className={cx(
                  'leading-[1.45] ghost-text-surface select-none',
                  draft.monoFont ? 'font-mono' : 'font-sans'
                )}
              >
                <div>{'// O(n) 哈希表一次遍历，空间复杂度 O(n)'}</div>
                <div>{'for (int i = 0; i < nums.size(); ++i) { ... }'}</div>
              </div>
              {remote.visible && scrollInfo.totalPages > 1 && (
                <span className="absolute right-2 bottom-1 text-[10px] font-mono text-white/45 bg-black/35 px-1.5 py-0.5 rounded">
                  第 {scrollInfo.page}/{scrollInfo.totalPages} 页 · {progressPct}%
                </span>
              )}
            </div>
          </div>

          {/* 2. 主控开关：可见性、模式与鼠标穿透（固定标题，通过高亮与副文案表达状态） */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              disabled={!allowControl}
              onClick={() => applyLocalAndSend({ visible: !draft.visible }, true)}
              className={cx(
                'h-12 rounded-xl border flex flex-col items-center justify-center gap-0.5 transition-colors disabled:opacity-40',
                draft.visible
                  ? 'border-success/40 bg-success-soft text-success'
                  : 'border-separator bg-surface text-label-2'
              )}
            >
              <span className="inline-flex items-center gap-1 text-[12px] font-semibold">
                {draft.visible ? <Eye size={13} /> : <EyeOff size={13} />}
                <span>悬浮窗</span>
              </span>
              <span className="text-[10px] opacity-80">{draft.visible ? '已显示' : '已隐藏'}</span>
            </button>

            <button
              type="button"
              disabled={!allowControl}
              onClick={() =>
                applyLocalAndSend(
                  isGhost ? { mode: 'card' } : { mode: 'ghost', visible: true },
                  true
                )
              }
              className={cx(
                'h-12 rounded-xl border flex flex-col items-center justify-center gap-0.5 transition-colors disabled:opacity-40',
                isGhost
                  ? 'border-accent/40 bg-accent-soft text-accent-text'
                  : 'border-separator bg-surface text-label-2'
              )}
            >
              <span className="inline-flex items-center gap-1 text-[12px] font-semibold">
                <Ghost size={13} />
                <span>纯文字隐身</span>
              </span>
              <span className="text-[10px] opacity-80">{isGhost ? '已开启' : '未开启'}</span>
            </button>

            <button
              type="button"
              disabled={!allowControl}
              onClick={() => applyLocalAndSend({ clickThrough: !draft.clickThrough }, true)}
              className={cx(
                'h-12 rounded-xl border flex flex-col items-center justify-center gap-0.5 transition-colors disabled:opacity-40',
                draft.clickThrough
                  ? 'border-accent/40 bg-accent-soft text-accent-text'
                  : 'border-warning/40 bg-warning-soft text-warning'
              )}
            >
              <span className="inline-flex items-center gap-1 text-[12px] font-semibold">
                {draft.clickThrough ? <Lock size={13} /> : <Unlock size={13} />}
                <span>鼠标穿透</span>
              </span>
              <span className="text-[10px] opacity-80">{draft.clickThrough ? '已锁定' : '可拖动'}</span>
            </button>
          </div>

          {/* 3. 长代码远程翻页与滚屏控制 */}
          <div className="rounded-xl border border-separator bg-surface p-2.5 space-y-2">
            <div className="flex items-center justify-between text-[11.5px]">
              <span className="font-semibold text-label">长代码翻页遥控</span>
              <span className="text-label-3 tabular-nums">
                {remote.visible
                  ? scrollInfo.totalPages > 1
                    ? `第 ${scrollInfo.page} / ${scrollInfo.totalPages} 页 (${progressPct}%)`
                    : '当前一页已完整显示'
                  : '悬浮窗未显示'}
              </span>
            </div>

            <div className="grid grid-cols-5 gap-1.5">
              <button
                type="button"
                disabled={!allowControl}
                onClick={() => void onScrollFloating({ type: 'page', delta: -0.8 })}
                className="col-span-2 h-10 rounded-lg bg-fill active:bg-fill-strong text-label text-[12.5px] font-semibold inline-flex items-center justify-center gap-1 disabled:opacity-40"
              >
                <ChevronUp size={15} />
                <span>上一页</span>
              </button>
              <button
                type="button"
                disabled={!allowControl}
                onClick={() => void onScrollFloating({ type: 'page', delta: 0.8 })}
                className="col-span-2 h-10 rounded-lg bg-accent-soft active:bg-accent/25 text-accent-text text-[12.5px] font-semibold inline-flex items-center justify-center gap-1 disabled:opacity-40"
              >
                <ChevronDown size={15} />
                <span>下一页</span>
              </button>
              <button
                type="button"
                disabled={!allowControl}
                onClick={() => void onScrollFloating({ type: 'code' })}
                className="h-10 rounded-lg bg-fill active:bg-fill-strong text-label text-[11px] font-medium inline-flex flex-col items-center justify-center leading-tight disabled:opacity-40"
                title="直达首个代码块"
              >
                <Code2 size={13} />
                <span>代码</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                disabled={!allowControl}
                onClick={() => void onScrollFloating({ type: 'top' })}
                className="h-7 px-2.5 rounded-lg bg-fill text-[11.5px] text-label-2 inline-flex items-center gap-1 disabled:opacity-40"
              >
                <ArrowUpToLine size={12} />
                <span>回顶</span>
              </button>
              <button
                type="button"
                disabled={!allowControl}
                onClick={() => void onScrollFloating({ type: 'bottom' })}
                className="h-7 px-2.5 rounded-lg bg-fill text-[11.5px] text-label-2 inline-flex items-center gap-1 disabled:opacity-40"
              >
                <ArrowDownToLine size={12} />
                <span>到底</span>
              </button>
              <button
                type="button"
                disabled={!allowControl}
                onClick={() => applyLocalAndSend({ codeOnly: !draft.codeOnly }, true)}
                className={cx(
                  'h-7 px-2.5 rounded-lg text-[11.5px] font-medium inline-flex items-center gap-1 disabled:opacity-40',
                  draft.codeOnly ? 'bg-accent text-white' : 'bg-fill text-label-2'
                )}
              >
                <Code2 size={12} />
                <span>仅看代码</span>
              </button>
              <button
                type="button"
                disabled={!allowControl}
                onClick={onToggleMirrorScroll}
                className={cx(
                  'h-7 px-2.5 rounded-lg text-[11.5px] font-medium inline-flex items-center gap-1 disabled:opacity-40',
                  mirrorScroll ? 'bg-success text-white' : 'bg-fill text-label-2'
                )}
              >
                <Link2 size={12} />
                <span>同步手机滚屏</span>
              </button>
            </div>
          </div>

          {/* 4. VS Code 隐身主题预设 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11.5px]">
              <span className="font-semibold text-label">VS Code 隐身主题预设</span>
              <span className="text-label-3">点击自动启用纯文字模式</span>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {FLOATING_PRESETS.map(preset => {
                const selected =
                  isGhost &&
                  draft.textColor.toLowerCase() === preset.patch.textColor.toLowerCase() &&
                  Math.abs(draft.ghostOpacity - preset.patch.ghostOpacity) < 0.03;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={!allowControl}
                    onClick={() => {
                      setPreviewBg(preset.previewBg);
                      applyLocalAndSend(
                        {
                          mode: 'ghost',
                          visible: true,
                          ...preset.patch
                        },
                        true
                      );
                    }}
                    className={cx(
                      'rounded-xl border px-2 py-2 text-left transition-colors disabled:opacity-40',
                      selected
                        ? 'border-accent bg-accent-soft/70'
                        : 'border-separator bg-surface hover:bg-fill'
                    )}
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className="h-3.5 w-3.5 rounded-full border border-white/25 shrink-0 flex items-center justify-center"
                        style={{ backgroundColor: preset.previewBg }}
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: preset.patch.textColor }}
                        />
                      </span>
                      <span className="text-[11.5px] font-medium text-label truncate">{preset.name}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 5. 清晰度（透明度）、颜色、字号与虚化滑块 */}
          <div className="rounded-xl border border-separator bg-surface p-3 space-y-3">
            {/* 清晰度与透明度 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[12px]">
                <span className="font-medium text-label">清晰度（可见透明度）</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={!allowControl}
                    onClick={() => handleOpacityStep(-0.05)}
                    className="h-6 px-2 rounded bg-fill text-[11px] text-label-2 disabled:opacity-40"
                  >
                    -5%
                  </button>
                  <span className="font-mono text-[12px] font-semibold text-accent-text w-10 text-center tabular-nums">
                    {Math.round(activeOpacity * 100)}%
                  </span>
                  <button
                    type="button"
                    disabled={!allowControl}
                    onClick={() => handleOpacityStep(0.05)}
                    className="h-6 px-2 rounded bg-fill text-[11px] text-label-2 disabled:opacity-40"
                  >
                    +5%
                  </button>
                </div>
              </div>
              <input
                type="range"
                disabled={!allowControl}
                min={minOpacity}
                max={1}
                step={0.01}
                value={activeOpacity}
                onPointerDown={() => {
                  draggingRef.current = true;
                }}
                onPointerUp={handleDragEnd}
                onPointerCancel={handleDragEnd}
                onTouchEnd={handleDragEnd}
                onTouchCancel={handleDragEnd}
                onChange={e => {
                  const next = parseFloat(e.target.value);
                  applyLocalAndSend(
                    isGhost ? { ghostOpacity: next, opacity: next } : { cardOpacity: next, opacity: next }
                  );
                }}
                className="w-full accent-[var(--accent)]"
              />
            </div>

            {/* 颜色与明度调节 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[12px]">
                <span className="font-medium text-label">文字颜色与明度</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={!allowControl}
                    onClick={() => handleBrightnessShift(-14)}
                    className="h-7 px-2 rounded-lg bg-fill text-[11px] text-label-2 inline-flex items-center gap-1 disabled:opacity-40"
                    title="降低文字明度，更融入深色主题"
                  >
                    <Moon size={11} />
                    <span>更暗</span>
                  </button>
                  <button
                    type="button"
                    disabled={!allowControl}
                    onClick={() => handleBrightnessShift(14)}
                    className="h-7 px-2 rounded-lg bg-fill text-[11px] text-label-2 inline-flex items-center gap-1 disabled:opacity-40"
                    title="提高文字明度，更清晰可读"
                  >
                    <Sun size={11} />
                    <span>更亮</span>
                  </button>
                  <label className="h-7 px-2 rounded-lg bg-fill border border-separator inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="color"
                      disabled={!allowControl}
                      value={draft.textColor}
                      onInput={e => applyLocalAndSend({ textColor: (e.target as HTMLInputElement).value })}
                      onChange={e => applyLocalAndSend({ textColor: e.target.value }, true)}
                      className="h-4 w-4 rounded border-0 bg-transparent p-0"
                    />
                    <span className="font-mono text-[11px] text-label-2 uppercase">{draft.textColor}</span>
                  </label>
                </div>
              </div>
            </div>

            {/* 字号与轻微防窥虚化 */}
            <div className="grid grid-cols-2 gap-3 pt-0.5">
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11.5px]">
                  <span className="text-label-2">文字字号</span>
                  <span className="font-mono text-label tabular-nums">{draft.fontSize}px</span>
                </div>
                <input
                  type="range"
                  disabled={!allowControl}
                  min={11}
                  max={24}
                  step={1}
                  value={draft.fontSize}
                  onPointerDown={() => {
                    draggingRef.current = true;
                  }}
                  onPointerUp={handleDragEnd}
                  onPointerCancel={handleDragEnd}
                  onTouchEnd={handleDragEnd}
                  onTouchCancel={handleDragEnd}
                  onChange={e => applyLocalAndSend({ fontSize: parseInt(e.target.value, 10) })}
                  className="w-full accent-[var(--accent)]"
                />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11.5px]">
                  <span className="text-label-2">微虚化防窥</span>
                  <span className="font-mono text-label tabular-nums">{draft.blur.toFixed(1)}px</span>
                </div>
                <input
                  type="range"
                  disabled={!allowControl}
                  min={0}
                  max={2}
                  step={0.1}
                  value={draft.blur}
                  onPointerDown={() => {
                    draggingRef.current = true;
                  }}
                  onPointerUp={handleDragEnd}
                  onPointerCancel={handleDragEnd}
                  onTouchEnd={handleDragEnd}
                  onTouchCancel={handleDragEnd}
                  onChange={e => applyLocalAndSend({ blur: parseFloat(e.target.value) })}
                  className="w-full accent-[var(--accent)]"
                />
              </div>
            </div>

            {/* 附加开关与恢复默认 */}
            <div className="flex items-center justify-between gap-2 pt-1 border-t border-separator">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!allowControl}
                  onClick={() => applyLocalAndSend({ monoFont: !draft.monoFont }, true)}
                  className={cx(
                    'h-7 px-2.5 rounded-lg text-[11.5px] font-medium disabled:opacity-40',
                    draft.monoFont ? 'bg-accent-soft text-accent-text' : 'bg-fill text-label-2'
                  )}
                >
                  等宽代码体
                </button>
                <button
                  type="button"
                  disabled={!allowControl}
                  onClick={() => applyLocalAndSend({ autoScroll: !draft.autoScroll }, true)}
                  className={cx(
                    'h-7 px-2.5 rounded-lg text-[11.5px] font-medium disabled:opacity-40',
                    draft.autoScroll ? 'bg-accent-soft text-accent-text' : 'bg-fill text-label-2'
                  )}
                >
                  流式滚底
                </button>
              </div>
              <button
                type="button"
                disabled={!allowControl}
                onClick={() => {
                  if (throttleTimerRef.current) {
                    clearTimeout(throttleTimerRef.current);
                    throttleTimerRef.current = null;
                  }
                  pendingPatchRef.current = null;
                  lastLocalEditAtRef.current = 0;
                  void onResetConfig();
                }}
                className="h-7 px-2.5 rounded-lg bg-fill hover:bg-fill-strong text-[11.5px] text-label-2 inline-flex items-center gap-1 disabled:opacity-40"
              >
                <RotateCcw size={11} />
                <span>恢复默认</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
