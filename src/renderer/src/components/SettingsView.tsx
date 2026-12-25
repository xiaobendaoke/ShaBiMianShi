/** @fileoverview 面试辅导策略、悬浮窗隐身形态与全局热键配置视图。 */

import React from 'react';
import { Check, Ghost, LayoutPanelTop, RotateCcw } from 'lucide-react';
import { AnsweringStrategy, SessionRecord } from '../../../main/types';
import {
  DEFAULT_FLOATING_CONFIG,
  FLOATING_PRESETS,
  type FloatingConfigPatch,
  type FloatingState
} from '../../../shared/floating';
import { button, Group, Kbd, PageHeader, Row, selectField, Switch, Toolbar, cx, isMacPlatform } from './ui';

interface SettingsViewProps {
  currentSession: SessionRecord | null;
  onUpdateSession: (updated: Partial<SessionRecord>) => void;
  floatingState?: FloatingState | null;
  onUpdateFloating?: (patch: FloatingConfigPatch) => void;
  onResetFloating?: () => void;
  onToggleFloating?: () => void;
}

const strategies: { id: AnsweringStrategy; title: string; desc: string }[] = [
  {
    id: 'docs_and_general',
    title: '资料 ＋ 通用知识 (默认推荐)',
    desc: '以候选人资料和技术文档为主。当资料未详细展开底层原理时，补充行业通用标准技术方案，并明确区分两者的来源。'
  },
  {
    id: 'experience_first',
    title: '个人经历优先',
    desc: '关于候选人经历、项目分工、性能优化与商业成果严格以简历与项目文档为准。严禁无中生有编造公司背景、职级与数字。'
  },
  {
    id: 'docs_only',
    title: '仅依据资料 (零幻觉)',
    desc: '严格依据所选知识库文档作答。若参考文档未提供相关信息，直接明确声明“资料中未包含此项”，严禁自由发挥或推测。'
  }
];

const styles = [
  { id: 'standard', name: '标准模式', desc: '结构清晰，分条论述要点与方案' },
  { id: 'concise', name: '精简速记', desc: '提取核心关键词与架构短句，便于快速作答' },
  { id: 'detailed', name: '深度详述', desc: '包含完整技术背景、源码解析与边缘故障应对' },
  { id: 'algorithm', name: '算法题解', desc: '时空复杂度分析、思路伪代码与边界条件' },
  { id: 'system_design', name: '系统设计', desc: '容量估算、高可用选型、分库分表与降级方案' }
] as const;

const modKey = isMacPlatform ? '⌘' : 'Ctrl';
const altKey = isMacPlatform ? '⌥' : 'Alt';
const shiftKey = isMacPlatform ? '⇧' : 'Shift';
const enterKey = isMacPlatform ? '↩' : 'Enter';

const shortcuts: Array<[string, string[]]> = [
  ['呼出 / 隐藏独立悬浮窗', [modKey, shiftKey, 'Space']],
  ['切换悬浮窗鼠标穿透模式', [modKey, shiftKey, 'P']],
  ['全屏截屏识题并作答', [modKey, shiftKey, 'S']],
  ['选区截屏识题并作答', [modKey, altKey, 'X']],
  ['开始 / 暂停 / 继续监听', [modKey, shiftKey, 'G']],
  ['立即回答语音问题', [modKey, shiftKey, enterKey]],
  ['切换本人回答状态', [modKey, shiftKey, 'M']],
  ['上一题 / 下一题', [modKey, altKey, '← / →']],
  ['答案滚动 / 悬浮窗整页盲翻', [modKey, '↑ / ↓']],
  ['快速发送当前问题', ['Enter']]
];

/** 管理当前会话回答策略、回答风格预设、悬浮窗显示模式及全局快捷键说明。 */
export const SettingsView: React.FC<SettingsViewProps> = ({
  currentSession,
  onUpdateSession,
  floatingState,
  onUpdateFloating,
  onResetFloating,
  onToggleFloating
}) => {
  const fMode = floatingState?.mode ?? DEFAULT_FLOATING_CONFIG.mode;
  const fGhostOpacity = floatingState?.ghostOpacity ?? DEFAULT_FLOATING_CONFIG.ghostOpacity;
  const fTextColor = floatingState?.textColor ?? DEFAULT_FLOATING_CONFIG.textColor;
  const fFontSize = floatingState?.fontSize ?? DEFAULT_FLOATING_CONFIG.fontSize;
  const fCodeOnly = floatingState?.codeOnly ?? DEFAULT_FLOATING_CONFIG.codeOnly;
  const fVisible = Boolean(floatingState?.visible);
  const fClickThrough = Boolean(floatingState?.clickThrough);
  return (
    <div className="flex-1 min-w-0 flex flex-col aurora">
      <Toolbar />
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-[760px] mx-auto px-10 pt-9 pb-14 space-y-8">
          <PageHeader
            title="面试辅导策略与应用配置"
            subtitle={<>配置知识库引用约束、悬浮窗隐身形态与快捷键（窗口防录屏保护默认开启）。{currentSession ? <>策略与风格作用于当前会话「{currentSession.title}」。</> : '请先新建一场面试。'}</>}
          />

          <Group title="AI 回答与知识库约束策略">
            {strategies.map(s => {
              const isSelected = currentSession?.strategy === s.id;
              return (
                <button key={s.id} role="radio" aria-checked={isSelected} disabled={!currentSession} onClick={() => onUpdateSession({ strategy: s.id })}
                  className="w-full text-left flex items-start gap-3 px-4 py-3 hover:bg-fill transition-colors disabled:opacity-50">
                  <span className={cx('mt-0.5 h-[18px] w-[18px] rounded-full shrink-0 flex items-center justify-center', isSelected ? 'bg-accent text-white' : 'border-[1.5px] border-label-3')}>
                    {isSelected && <span className="h-[7px] w-[7px] rounded-full bg-white" />}
                  </span>
                  <span className="min-w-0">
                    <span className="flex items-center gap-2 text-[13px] font-medium text-label">{s.title}{isSelected && <span className="text-[11px] font-normal text-accent-text">当前生效</span>}</span>
                    <span className="block mt-0.5 text-[12px] leading-relaxed text-label-2">{s.desc}</span>
                  </span>
                </button>
              );
            })}
          </Group>

          <section className="space-y-1.5">
            <h2 className="px-1 text-[13px] font-semibold text-label">回答风格与提示词预设</h2>
            <div className="grid grid-cols-2 lg:grid-cols-3 gap-2">
              {styles.map(st => {
                const isSelected = currentSession?.promptStyle === st.id;
                return (
                  <button key={st.id} disabled={!currentSession} onClick={() => onUpdateSession({ promptStyle: st.id })} aria-pressed={isSelected}
                    className={cx('relative text-left rounded-xl p-3.5 transition-all disabled:opacity-50', isSelected ? 'bg-surface ring-2 ring-accent shadow-card' : 'bg-surface shadow-card hover:-translate-y-0.5')}>
                    {isSelected && <span className="absolute top-3 right-3 h-4 w-4 rounded-full bg-accent text-white flex items-center justify-center"><Check size={10} strokeWidth={3} /></span>}
                    <div className="text-[13px] font-medium text-label">{st.name}</div>
                    <div className="mt-1 text-[12px] leading-relaxed text-label-2 pr-4">{st.desc}</div>
                  </button>
                );
              })}
            </div>
          </section>

          <Group
            title="悬浮窗形态与隐身显示"
            footer="切入“极简纯文字”将隐藏所有边框与按钮并默认开启鼠标穿透，按 Ctrl/Cmd+Shift+P 或在手机端点击“解锁拖位置”可出现虚线定位框自由调整大小与位置；若颜色调太暗找不到，点此处的“恢复默认样式”即可复原。"
          >
            <Row
              label="悬浮窗形态"
              detail="可选标准卡片（含完整工具栏）或极简纯文字（无界面、融入 VS Code 暗色背景，支持手机实时调色与翻页）。"
            >
              <div className="inline-flex rounded-lg bg-fill p-0.5 gap-0.5">
                <button
                  type="button"
                  onClick={() => onUpdateFloating?.({ mode: 'card' })}
                  className={cx(
                    'h-7 px-2.5 rounded-md text-[12px] font-medium inline-flex items-center gap-1 transition-colors',
                    fMode === 'card' ? 'bg-surface text-label shadow-card' : 'text-label-2 hover:text-label'
                  )}
                >
                  <LayoutPanelTop size={13} />
                  <span>标准卡片</span>
                </button>
                <button
                  type="button"
                  onClick={() => onUpdateFloating?.({ mode: 'ghost', visible: true })}
                  className={cx(
                    'h-7 px-2.5 rounded-md text-[12px] font-medium inline-flex items-center gap-1 transition-colors',
                    fMode === 'ghost' ? 'bg-surface text-accent-text shadow-card' : 'text-label-2 hover:text-label'
                  )}
                >
                  <Ghost size={13} />
                  <span>极简纯文字</span>
                </button>
              </div>
            </Row>

            <Row
              label="悬浮窗状态与定位"
              detail={fVisible ? (fClickThrough ? '当前已显示且处于鼠标穿透锁定态' : '当前已显示，可直接拖拽移动与拉伸边框') : '当前悬浮窗已隐藏'}
            >
              <div className="flex items-center gap-2">
                {fVisible && (
                  <button
                    type="button"
                    className={button.secondary}
                    onClick={() => onUpdateFloating?.({ clickThrough: !fClickThrough })}
                  >
                    {fClickThrough ? '解锁定位框' : '锁定穿透'}
                  </button>
                )}
                <button type="button" className={button.secondary} onClick={() => onToggleFloating?.()}>
                  {fVisible ? '隐藏悬浮窗' : '打开悬浮窗'}
                </button>
                <button
                  type="button"
                  className={button.plain}
                  onClick={() => onResetFloating?.()}
                  title="恢复为默认卡片样式并解除穿透"
                >
                  <RotateCcw size={13} />
                  <span>恢复默认</span>
                </button>
              </div>
            </Row>

            <Row label="纯文字隐身预设（适配 VS Code 暗色主题）" detail="也可在手机端打开悬浮窗按钮实时拖动调色、清晰度与远程翻页。">
              <div className="flex items-center gap-1.5 flex-wrap justify-end max-w-[420px]">
                {FLOATING_PRESETS.map(preset => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => onUpdateFloating?.({ mode: 'ghost', visible: true, ...preset.patch })}
                    className="h-7 px-2 rounded-lg border border-separator bg-surface hover:bg-fill text-[11.5px] text-label inline-flex items-center gap-1.5"
                    title={preset.desc}
                  >
                    <span
                      className="h-3 w-3 rounded-full border border-black/15 inline-flex items-center justify-center"
                      style={{ backgroundColor: preset.previewBg }}
                    >
                      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: preset.patch.textColor }} />
                    </span>
                    <span>{preset.name}</span>
                  </button>
                ))}
              </div>
            </Row>

            <Row label="纯文字清晰度 / 颜色 / 字号" detail="支持 5%~100% 精细透明度与自定义十六进制颜色，实时同步手机端。">
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-1.5 text-[12px] text-label-2">
                  <span>清晰度</span>
                  <input
                    type="range"
                    min={0.05}
                    max={1}
                    step={0.01}
                    value={fGhostOpacity}
                    onChange={e => onUpdateFloating?.({ ghostOpacity: parseFloat(e.target.value) })}
                    className="w-20 accent-[var(--accent)]"
                  />
                  <span className="font-mono text-[11.5px] w-8 text-right tabular-nums">{Math.round(fGhostOpacity * 100)}%</span>
                </label>
                <label className="flex items-center gap-1 text-[12px] text-label-2">
                  <input
                    type="color"
                    value={fTextColor}
                    onChange={e => onUpdateFloating?.({ textColor: e.target.value })}
                    className="h-6 w-6 rounded border border-separator bg-transparent p-0.5 cursor-pointer"
                  />
                </label>
                <label className="flex items-center gap-1 text-[12px] text-label-2">
                  <select
                    value={fFontSize}
                    onChange={e => onUpdateFloating?.({ fontSize: parseInt(e.target.value, 10) })}
                    className={selectField}
                  >
                    {[11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24].map(sz => (
                      <option key={sz} value={sz}>{sz}px</option>
                    ))}
                  </select>
                </label>
              </div>
            </Row>

            <Row label="纯文字仅显示代码块" detail="写代码题时自动过滤“题目理解/思路”，只保留代码块以减少翻页（无代码块时自动回退显示全文）。">
              <Switch
                checked={fCodeOnly}
                onChange={() => onUpdateFloating?.({ codeOnly: !fCodeOnly })}
                label="纯文字仅显示代码块"
              />
            </Row>
          </Group>

          <Group title="全局热键说明" footer="快捷键冲突时，面试辅助页会提示，也可以使用界面按钮。">
            {shortcuts.map(([label, keys]) => (
              <Row key={label} label={label} className="min-h-10">
                <span className="flex items-center gap-1">{keys.map(key => <Kbd key={key}>{key}</Kbd>)}</span>
              </Row>
            ))}
          </Group>
        </div>
      </div>
    </div>
  );
};
