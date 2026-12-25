/** @fileoverview 手机联动端底部抽屉组件，聚合历史题、字幕、会话记忆与引用上下文四个页签。 */

import React, { useEffect, useState } from 'react';
import {
  X,
  History,
  Captions,
  Brain,
  FileText,
  Image as ImageIcon,
  Send,
  PenLine,
  Trash2,
  RotateCcw,
  Loader2,
  ChevronDown,
  ChevronUp
} from 'lucide-react';
import type { ChunkRecord, SessionMemory, TranscriptRecord } from '../../../main/types';
import type { LanTurnRecord } from '../../../shared/lanSync';
import { Badge, cx } from '../components/ui';
import { mobileApi } from './api';

/** 手机端底部抽屉支持的页签标识。 */
export type DrawerTab = 'history' | 'transcripts' | 'memory' | 'citations';

/** `MobileDrawer` 组件的输入属性。 */
interface MobileDrawerProps {
  open: boolean;
  tab: DrawerTab;
  onTabChange: (tab: DrawerTab) => void;
  onClose: () => void;
  allowControl: boolean;
  sessionId: string | null;
  turns: LanTurnRecord[];
  currentTurn: LanTurnRecord | null;
  transcripts: TranscriptRecord[];
  memory: SessionMemory | null;
  onSelectTurn: (turn: LanTurnRecord) => void;
  onFillQuestion: (text: string) => void;
  onAskDirectly: (text: string) => void;
  onMemoryChange: (memory: SessionMemory) => void;
  onToast: (message: string, tone?: 'info' | 'error') => void;
  onSyncNeeded: () => void;
}

/** 渲染手机端历史题、实时字幕、会话记忆与资料引用四合一底部抽屉。 */
export const MobileDrawer: React.FC<MobileDrawerProps> = ({
  open,
  tab,
  onTabChange,
  onClose,
  allowControl,
  sessionId,
  turns,
  currentTurn,
  transcripts,
  memory,
  onSelectTurn,
  onFillQuestion,
  onAskDirectly,
  onMemoryChange,
  onToast,
  onSyncNeeded
}) => {
  const [projectInput, setProjectInput] = useState(memory?.currentProject || '');
  const [factInput, setFactInput] = useState('');
  const [savingMemory, setSavingMemory] = useState(false);

  const [expandedCiteId, setExpandedCiteId] = useState<string | null>(null);
  const [neighborsByChunk, setNeighborsByChunk] = useState<Record<string, ChunkRecord[]>>({});
  const [loadingChunk, setLoadingChunk] = useState<string | null>(null);

  useEffect(() => {
    setProjectInput(memory?.currentProject || '');
  }, [memory?.currentProject, memory?.revision]);

  if (!open) return null;

  const citations = currentTurn?.citations || [];

  /** 保存当前聚焦项目、新增事实或移除指定记忆条目，携带修订号防止并发覆盖。 */
  const handleSaveMemory = async (removeId?: string) => {
    if (!memory || !sessionId || savingMemory) return;
    setSavingMemory(true);
    try {
      const res = await mobileApi.updateMemory({
        sessionId,
        expectedRevision: memory.revision,
        currentProject: projectInput,
        text: removeId ? undefined : factInput,
        removeId
      });
      onMemoryChange(res.memory);
      if (!removeId) setFactInput('');
      onToast(removeId ? '已移除记忆条目' : '已保存会话记忆');
    } catch (err: any) {
      onToast(err?.message || '保存记忆失败', 'error');
      // 修订号冲突或远端已更新时，通知父组件重新拉取快照对齐状态。
      onSyncNeeded();
    } finally {
      setSavingMemory(false);
    }
  };

  /** 重置当前会话的记忆条目，冲突时回滚同步远端快照。 */
  const handleResetMemory = async () => {
    if (!memory || !sessionId || savingMemory) return;
    setSavingMemory(true);
    try {
      const res = await mobileApi.resetMemory({ sessionId, expectedRevision: memory.revision });
      onMemoryChange(res.memory);
      setFactInput('');
      onToast('已重置本场会话记忆');
    } catch (err: any) {
      onToast(err?.message || '重置失败', 'error');
      onSyncNeeded();
    } finally {
      setSavingMemory(false);
    }
  };

  /** 切换引用卡片的上下文展开状态，并按 `chunkId` 缓存在本地避免重复请求。 */
  const handleToggleCitation = async (citeId: string, chunkId: string) => {
    if (expandedCiteId === citeId) {
      setExpandedCiteId(null);
      return;
    }
    setExpandedCiteId(citeId);
    if (neighborsByChunk[chunkId]) return;
    setLoadingChunk(chunkId);
    try {
      const res = await mobileApi.getCitationNeighbors(chunkId);
      setNeighborsByChunk(prev => ({ ...prev, [chunkId]: res.chunks }));
    } catch (err: any) {
      onToast(err?.message || '无法加载原文上下文', 'error');
    } finally {
      setLoadingChunk(prev => (prev === chunkId ? null : prev));
    }
  };

  const tabs: { id: DrawerTab; label: string; count?: number; icon: React.ReactNode }[] = [
    { id: 'history', label: '历史题', count: turns.length, icon: <History size={14} /> },
    { id: 'transcripts', label: '字幕', count: transcripts.length, icon: <Captions size={14} /> },
    { id: 'memory', label: '记忆', count: memory?.entries.length || 0, icon: <Brain size={14} /> },
    { id: 'citations', label: '引用', count: citations.length, icon: <FileText size={14} /> }
  ];

  const turnStatusLabel = (status: LanTurnRecord['status']) => {
    if (status === 'streaming') return { text: '生成中', tone: 'accent' as const };
    if (status === 'queued') return { text: '排队中', tone: 'warning' as const };
    if (status === 'error') return { text: '失败', tone: 'danger' as const };
    if (status === 'cancelled') return { text: '已取消', tone: 'neutral' as const };
    return { text: '完成', tone: 'success' as const };
  };

  return (
    <div className="fixed inset-0 z-40 flex flex-col justify-end bg-black/45 backdrop-blur-[2px]" onClick={onClose}>
      <div
        className="w-full max-h-[78dvh] rounded-t-2xl bg-elevated border-t border-separator shadow-pop flex flex-col overflow-hidden animate-fade-up mobile-safe-bottom"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        {/* 拖拽手柄与关闭按钮 */}
        <div className="pt-2 pb-1 px-4 flex items-center justify-between shrink-0">
          <div className="w-7" />
          <div className="h-1 w-10 rounded-full bg-fill-strong" />
          <button
            type="button"
            onClick={onClose}
            className="h-7 w-7 inline-flex items-center justify-center rounded-full text-label-2 hover:bg-fill"
            aria-label="关闭抽屉"
          >
            <X size={16} />
          </button>
        </div>

        {/* 四个页签切换栏 */}
        <div className="px-3 pb-2 border-b border-separator grid grid-cols-4 gap-1 shrink-0">
          {tabs.map(item => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                className={cx(
                  'h-9 rounded-xl flex items-center justify-center gap-1 text-[12px] font-medium transition-colors',
                  active ? 'bg-accent-soft text-accent-text' : 'text-label-2 hover:bg-fill'
                )}
              >
                {item.icon}
                <span>{item.label}</span>
                {typeof item.count === 'number' && item.count > 0 && (
                  <span className="text-[10.5px] opacity-80 tabular-nums">({item.count})</span>
                )}
              </button>
            );
          })}
        </div>

        {/* 页签主体内容区 */}
        <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
          {tab === 'history' && (
            turns.length === 0 ? (
              <div className="py-12 text-center text-[13px] text-label-3">本场还没有提问记录</div>
            ) : (
              [...turns].reverse().map((turn, revIdx) => {
                const index = turns.length - revIdx;
                const active = currentTurn?.id === turn.id;
                const badge = turnStatusLabel(turn.status);
                return (
                  <button
                    key={turn.id}
                    type="button"
                    onClick={() => {
                      onSelectTurn(turn);
                      onClose();
                    }}
                    className={cx(
                      'w-full text-left rounded-xl border px-3 py-2.5 transition-colors space-y-1',
                      active ? 'border-accent bg-accent-soft/60' : 'border-separator bg-surface hover:bg-fill'
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-accent-text tabular-nums">Q{index}</span>
                        <Badge tone={badge.tone}>{badge.text}</Badge>
                        {!!turn.options?.images?.length && (
                          <span className="inline-flex items-center gap-0.5 text-label-2">
                            <ImageIcon size={11} />
                            {turn.options.images.length}
                          </span>
                        )}
                      </div>
                      <span className="text-label-3 tabular-nums">
                        {new Date(turn.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                      </span>
                    </div>
                    <div className="text-[13px] font-medium text-label line-clamp-2 leading-snug">
                      {turn.topic || turn.question}
                    </div>
                    {turn.answer && (
                      <div className="text-[11.5px] text-label-2 line-clamp-1">{turn.answer.replace(/\s+/g, ' ')}</div>
                    )}
                  </button>
                );
              })
            )
          )}

          {tab === 'transcripts' && (
            transcripts.length === 0 ? (
              <div className="py-12 text-center text-[13px] text-label-3">暂无实时语音字幕记录</div>
            ) : (
              [...transcripts].reverse().map(item => (
                <div
                  key={item.id}
                  className={cx(
                    'rounded-xl border border-separator bg-surface px-3 py-2.5 space-y-1.5',
                    item.ignored && 'opacity-65'
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] text-label-3">
                    <div className="flex items-center gap-1.5">
                      <Badge tone={item.source === 'system' ? 'accent' : 'neutral'}>
                        {item.source === 'system' ? '系统音' : '麦克风'}
                      </Badge>
                      {item.status === 'pending' && <Badge tone="warning">转写中</Badge>}
                      {item.status === 'error' && <Badge tone="danger">失败</Badge>}
                      {item.ignored && <Badge tone="neutral">已忽略</Badge>}
                    </div>
                    <span className="tabular-nums">
                      {new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </span>
                  </div>
                  <p className="text-[13px] text-label leading-relaxed select-text">
                    {item.text || item.error || '正在识别语音片段…'}
                  </p>
                  {allowControl && item.text.trim() && (
                    <div className="flex items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          onFillQuestion(item.text.trim());
                          onClose();
                        }}
                        className="h-7 px-2.5 rounded-lg bg-fill text-[11.5px] text-label-2 inline-flex items-center gap-1"
                      >
                        <PenLine size={11} />
                        <span>填入提问框</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onAskDirectly(item.text.trim());
                          onClose();
                        }}
                        className="h-7 px-2.5 rounded-lg bg-accent-soft text-[11.5px] text-accent-text inline-flex items-center gap-1 font-medium"
                      >
                        <Send size={11} />
                        <span>直接提问</span>
                      </button>
                    </div>
                  )}
                </div>
              ))
            )
          )}

          {tab === 'memory' && (
            !sessionId || !memory ? (
              <div className="py-12 text-center text-[13px] text-label-3">请先选择一个面试会话</div>
            ) : (
              <div className="space-y-3">
                <div className="rounded-xl border border-separator bg-surface p-3 space-y-2.5">
                  <div className="space-y-1">
                    <label className="text-[11.5px] font-medium text-label-2">当前聚焦项目</label>
                    <input
                      type="text"
                      value={projectInput}
                      disabled={!allowControl || savingMemory}
                      onChange={e => setProjectInput(e.target.value)}
                      placeholder="例如：实时面试助手"
                      className="w-full h-9 px-3 rounded-lg bg-fill border border-separator text-[13px] text-label placeholder:text-label-3"
                    />
                  </div>
                  {allowControl && (
                    <>
                      <div className="space-y-1">
                        <label className="text-[11.5px] font-medium text-label-2">补充 / 纠正事实</label>
                        <textarea
                          rows={2}
                          value={factInput}
                          disabled={savingMemory}
                          onChange={e => setFactInput(e.target.value)}
                          placeholder="例如：音频延迟优化是 30%，不是 40%"
                          className="w-full px-3 py-2 rounded-lg bg-fill border border-separator text-[13px] text-label placeholder:text-label-3 resize-none"
                        />
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={savingMemory}
                          onClick={() => void handleSaveMemory()}
                          className="h-8 px-3 rounded-lg bg-accent text-white text-[12px] font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
                        >
                          {savingMemory && <Loader2 size={12} className="animate-spin" />}
                          <span>保存项目 / 确认事实</span>
                        </button>
                        <button
                          type="button"
                          disabled={savingMemory || (memory.entries.length === 0 && !memory.currentProject)}
                          onClick={() => void handleResetMemory()}
                          className="h-8 px-2.5 rounded-lg bg-fill text-label-2 text-[12px] inline-flex items-center gap-1 disabled:opacity-40"
                        >
                          <RotateCcw size={12} />
                          <span>重置</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>

                {memory.entries.length === 0 ? (
                  <div className="py-6 text-center text-[12.5px] text-label-3">当前会话尚未提取记忆条目</div>
                ) : (
                  <div className="space-y-2">
                    {memory.entries.map(entry => (
                      <div key={entry.id} className="rounded-xl border border-separator bg-surface px-3 py-2.5 space-y-1">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className={entry.confirmed ? 'text-success font-medium' : 'text-warning font-medium'}>
                            {entry.confirmed ? '已确认事实' : '未确认'} · {entry.project || '未归类'}
                          </span>
                          {allowControl && (
                            <button
                              type="button"
                              disabled={savingMemory}
                              onClick={() => void handleSaveMemory(entry.id)}
                              className="text-label-3 hover:text-danger inline-flex items-center gap-0.5"
                            >
                              <Trash2 size={12} />
                              <span>移除</span>
                            </button>
                          )}
                        </div>
                        <p className="text-[13px] text-label leading-relaxed select-text">{entry.text}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          )}

          {tab === 'citations' && (
            citations.length === 0 ? (
              <div className="py-12 text-center text-[13px] text-label-3">当前回答未引用知识库资料</div>
            ) : (
              citations.map(cite => {
                const expanded = expandedCiteId === cite.id;
                const neighbors = neighborsByChunk[cite.chunkId];
                return (
                  <div key={cite.id} className="rounded-xl border border-separator bg-surface p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Badge tone={cite.isVerified ? 'success' : 'accent'}>资料{cite.citationIndex}</Badge>
                        <span className="text-[12.5px] font-medium text-label truncate">{cite.fileName}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleToggleCitation(cite.id, cite.chunkId)}
                        className="text-[11.5px] text-accent-text inline-flex items-center gap-0.5 shrink-0"
                      >
                        <span>{expanded ? '收起上下文' : '看上下文'}</span>
                        {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      </button>
                    </div>
                    {cite.sectionPath && (
                      <div className="text-[11px] text-label-3 truncate">
                        {cite.sectionPath}
                        {cite.page ? ` · 第 ${cite.page} 页` : ''}
                      </div>
                    )}
                    <p className="text-[12.5px] text-label-2 leading-relaxed whitespace-pre-wrap select-text">
                      {cite.snippet}
                    </p>
                    {expanded && (
                      <div className="mt-2 pt-2 border-t border-separator space-y-2">
                        {loadingChunk === cite.chunkId ? (
                          <div className="flex items-center gap-1.5 text-[12px] text-label-3">
                            <Loader2 size={13} className="animate-spin" />
                            <span>正在加载前后段落…</span>
                          </div>
                        ) : neighbors?.length ? (
                          neighbors.map(chunk => (
                            <div
                              key={chunk.id}
                              className={cx(
                                'rounded-lg px-2.5 py-2 text-[12px] leading-relaxed whitespace-pre-wrap select-text',
                                chunk.id === cite.chunkId ? 'bg-accent-soft/60 text-label' : 'bg-fill text-label-2'
                              )}
                            >
                              {chunk.text}
                            </div>
                          ))
                        ) : (
                          <div className="text-[12px] text-label-3">暂无更多上下文</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )
          )}
        </div>
      </div>
    </div>
  );
};
