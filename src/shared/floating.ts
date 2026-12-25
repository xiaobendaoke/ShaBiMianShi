/** @fileoverview 悬浮窗模式、样式配置、滚动同步与 Markdown 代码提取工具。 */

/** 悬浮窗显示模式：卡片模式（card）或透明幽灵模式（ghost）。 */
export type FloatingMode = 'card' | 'ghost';

/** 悬浮窗在屏幕上的位置与尺寸边界。 */
export interface FloatingBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 悬浮窗可持久化的外观与交互配置。 */
export interface FloatingConfig {
  mode: FloatingMode;
  cardOpacity: number;
  ghostOpacity: number;
  textColor: string;
  fontSize: number;
  blur: number;
  monoFont: boolean;
  codeOnly: boolean;
  autoScroll: boolean;
}

/** 悬浮窗内容区的滚动位置与分页度量信息。 */
export interface FloatingScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  progress: number;
  page: number;
  totalPages: number;
}

/** 悬浮窗完整运行时状态（含持久化配置与瞬时窗口状态）。 */
export interface FloatingState extends FloatingConfig {
  /** 当前模式生效的不透明度（幽灵模式取 ghostOpacity，卡片模式取 cardOpacity）。 */
  opacity: number;
  visible: boolean;
  clickThrough: boolean;
  scroll: FloatingScrollMetrics;
}

/** 悬浮窗配置与窗口状态的局部更新补丁。 */
export type FloatingConfigPatch = Partial<FloatingConfig> & {
  opacity?: number;
  visible?: boolean;
  clickThrough?: boolean;
};

/** 远程或主进程下发给悬浮窗的滚动指令。 */
export type FloatingScrollAction =
  | { type: 'page'; delta: number }
  | { type: 'ratio'; value: number }
  | { type: 'code' }
  | { type: 'top' }
  | { type: 'bottom' };

/** 悬浮窗内置视觉预设方案。 */
export interface FloatingPreset {
  id: string;
  name: string;
  desc: string;
  previewBg: string;
  patch: Pick<FloatingConfig, 'textColor' | 'ghostOpacity' | 'blur' | 'monoFont'>;
}

/** 悬浮窗默认配置。 */
export const DEFAULT_FLOATING_CONFIG: FloatingConfig = {
  mode: 'card',
  cardOpacity: 0.92,
  ghostOpacity: 0.42,
  textColor: '#7a7f88',
  fontSize: 13,
  blur: 0,
  monoFont: true,
  codeOnly: false,
  autoScroll: false
};

/** 悬浮窗默认滚动度量。 */
export const DEFAULT_FLOATING_SCROLL: FloatingScrollMetrics = {
  scrollTop: 0,
  scrollHeight: 0,
  clientHeight: 0,
  progress: 0,
  page: 1,
  totalPages: 1
};

/** 悬浮窗预设配色与隐身效果列表。 */
export const FLOATING_PRESETS: FloatingPreset[] = [
  {
    id: 'vscode-ghost',
    name: 'Dark+ 幽灵灰',
    desc: '融入 VS Code Dark+，类似幽灵代码补全',
    previewBg: '#1e1e1e',
    patch: { textColor: '#7a7f88', ghostOpacity: 0.42, blur: 0, monoFont: true }
  },
  {
    id: 'vscode-comment',
    name: 'VS Code 注释绿',
    desc: '伪装成暗色主题注释，余光难以察觉',
    previewBg: '#1e1e1e',
    patch: { textColor: '#6a9955', ghostOpacity: 0.42, blur: 0, monoFont: true }
  },
  {
    id: 'onedark-slate',
    name: 'One Dark 蓝灰',
    desc: '贴合 One Dark Pro 主题暗灰蓝',
    previewBg: '#282c34',
    patch: { textColor: '#677696', ghostOpacity: 0.44, blur: 0, monoFont: true }
  },
  {
    id: 'ultra-stealth',
    name: '极暗隐身',
    desc: '超低对比度，仅正视贴近可辨',
    previewBg: '#1e1e1e',
    patch: { textColor: '#52565e', ghostOpacity: 0.28, blur: 0.2, monoFont: true }
  },
  {
    id: 'dark-clear',
    name: '暗底清晰读',
    desc: '高对比清晰模式，适合快速看代码',
    previewBg: '#1e1e1e',
    patch: { textColor: '#d4d4d4', ghostOpacity: 0.78, blur: 0, monoFont: true }
  },
  {
    id: 'light-subtle',
    name: '浅底淡灰',
    desc: '适配浅色编辑器或网页背景',
    previewBg: '#f5f5f7',
    patch: { textColor: '#4a4a50', ghostOpacity: 0.34, blur: 0, monoFont: false }
  }
];

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function clampNumber(value: unknown, min: number, max: number, fallback: number, decimals = 2): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(min, Math.min(max, num));
  const factor = Math.pow(10, decimals);
  return Math.round(clamped * factor) / factor;
}

/**
 * 校验给定值是否为合法的 6 位十六进制颜色字符串（#RRGGBB）。
 *
 * @param value 待校验值。
 * @returns 若格式合法则返回 true。
 */
export function isValidHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.trim());
}

/**
 * 清洗并规范化十六进制颜色字符串为小写形式，非法时回退到默认值。
 *
 * @param value 原始颜色值。
 * @param fallback 校验失败时的回退颜色。
 * @returns 合法的小写 #RRGGBB 颜色字符串。
 */
export function sanitizeHexColor(value: unknown, fallback = DEFAULT_FLOATING_CONFIG.textColor): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : fallback;
}

/**
 * 对外部传入的悬浮窗配置进行类型校验与边界钳制，缺省字段沿用 base。
 *
 * @param raw 原始配置对象。
 * @param base 基准配置。
 * @returns 清洗后的完整悬浮窗配置。
 */
export function sanitizeFloatingConfig(raw: unknown, base: FloatingConfig = DEFAULT_FLOATING_CONFIG): FloatingConfig {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const mode: FloatingMode = input.mode === 'ghost' || input.mode === 'card' ? input.mode : base.mode;

  let cardOpacity =
    input.cardOpacity !== undefined
      ? clampNumber(input.cardOpacity, 0.25, 1, base.cardOpacity, 2)
      : base.cardOpacity;
  let ghostOpacity =
    input.ghostOpacity !== undefined
      ? clampNumber(input.ghostOpacity, 0.05, 1, base.ghostOpacity, 2)
      : base.ghostOpacity;

  if (input.opacity !== undefined) {
    if (mode === 'ghost') {
      ghostOpacity = clampNumber(input.opacity, 0.05, 1, ghostOpacity, 2);
    } else {
      cardOpacity = clampNumber(input.opacity, 0.25, 1, cardOpacity, 2);
    }
  }

  return {
    mode,
    cardOpacity,
    ghostOpacity,
    textColor: input.textColor !== undefined ? sanitizeHexColor(input.textColor, base.textColor) : base.textColor,
    fontSize: input.fontSize !== undefined ? clampNumber(input.fontSize, 11, 24, base.fontSize, 0) : base.fontSize,
    blur: input.blur !== undefined ? clampNumber(input.blur, 0, 2, base.blur, 1) : base.blur,
    monoFont: typeof input.monoFont === 'boolean' ? input.monoFont : base.monoFont,
    codeOnly: typeof input.codeOnly === 'boolean' ? input.codeOnly : base.codeOnly,
    autoScroll: typeof input.autoScroll === 'boolean' ? input.autoScroll : base.autoScroll
  };
}

/**
 * 校验并取整悬浮窗边界，过滤掉过小、过大或非有限数值的异常持久化数据。
 *
 * @param raw 原始边界对象。
 * @returns 合法的窗口边界，非法时返回 null。
 */
export function sanitizeFloatingBounds(raw: unknown): FloatingBounds | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const x = Number(obj.x);
  const y = Number(obj.y);
  const width = Number(obj.width);
  const height = Number(obj.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < 220 || height < 120 || width > 4000 || height > 3000) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height)
  };
}

/**
 * 清洗并重算悬浮窗滚动进度与分页信息。
 *
 * @param raw 渲染层上报的原始滚动度量。
 * @returns 规范化后的滚动度量对象。
 */
export function sanitizeScrollMetrics(raw: unknown): FloatingScrollMetrics {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_FLOATING_SCROLL };
  const obj = raw as Record<string, unknown>;
  const scrollHeight = Math.max(0, Math.round(Number(obj.scrollHeight) || 0));
  const clientHeight = Math.max(0, Math.round(Number(obj.clientHeight) || 0));
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  const scrollTop = Math.max(0, Math.min(maxScroll, Math.round(Number(obj.scrollTop) || 0)));
  const progress = maxScroll > 0 ? Math.round((scrollTop / maxScroll) * 1000) / 1000 : 0;
  const pageStep = Math.max(1, Math.round(clientHeight * 0.8));
  const totalPages = clientHeight > 0 && maxScroll > 8 ? Math.max(1, Math.ceil(maxScroll / pageStep) + 1) : 1;
  const page =
    totalPages <= 1
      ? 1
      : scrollTop >= maxScroll - 4
        ? totalPages
        : Math.min(totalPages, Math.floor(scrollTop / pageStep) + 1);
  return { scrollTop, scrollHeight, clientHeight, progress, page, totalPages };
}

/**
 * 校验并钳制来自 IPC 或局域网端的滚动指令，防止越界参数。
 *
 * @param raw 原始滚动指令。
 * @returns 合法的滚动指令，非法时返回 null。
 */
export function sanitizeScrollAction(raw: unknown): FloatingScrollAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'top' || obj.type === 'bottom' || obj.type === 'code') {
    return { type: obj.type };
  }
  if (obj.type === 'page') {
    const delta = Number(obj.delta);
    if (!Number.isFinite(delta) || delta === 0) return null;
    return { type: 'page', delta: Math.max(-2, Math.min(2, delta)) };
  }
  if (obj.type === 'ratio') {
    const value = Number(obj.value);
    if (!Number.isFinite(value)) return null;
    return { type: 'ratio', value: Math.max(0, Math.min(1, value)) };
  }
  return null;
}

/**
 * 返回当前悬浮窗模式下实际生效的不透明度。
 *
 * @param config 悬浮窗配置。
 * @returns 当前模式对应的不透明度数值。
 */
export function activeFloatingOpacity(config: FloatingConfig): number {
  return config.mode === 'ghost' ? config.ghostOpacity : config.cardOpacity;
}

/**
 * 按有符号偏移量（[-255, 255]）调整 #RRGGBB 颜色的 RGB 亮度。
 *
 * @param hex 原始十六进制颜色字符串。
 * @param delta 亮度调整增量，正数变亮、负数变暗。
 * @returns 调整后的小写 #RRGGBB 颜色字符串。
 */
export function shiftHexBrightness(hex: string, delta: number): string {
  const safe = sanitizeHexColor(hex);
  const r = Math.max(0, Math.min(255, parseInt(safe.slice(1, 3), 16) + delta));
  const g = Math.max(0, Math.min(255, parseInt(safe.slice(3, 5), 16) + delta));
  const b = Math.max(0, Math.min(255, parseInt(safe.slice(5, 7), 16) + delta));
  const toHex = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * 从 Markdown 文本中提取所有围栏代码块（支持流式输出中尚未闭合的代码块）。
 * 若当前尚无任何代码块，则回退返回原文本。
 *
 * @param text 原始 Markdown 文本。
 * @returns 提取后的文本及是否包含代码块的标记。
 */
export function extractCodeOnlyMarkdown(text: string): { text: string; hasCode: boolean } {
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let inBlock = false;
  let currentLang = '';
  let currentLines: string[] = [];

  for (const line of lines) {
    if (!inBlock) {
      const openMatch = line.match(/^\s*```(.*)$/);
      if (openMatch) {
        inBlock = true;
        currentLang = openMatch[1].trim();
        currentLines = [];
      }
    } else if (/^\s*```\s*$/.test(line)) {
      blocks.push('```' + currentLang + '\n' + currentLines.join('\n') + '\n```');
      inBlock = false;
      currentLang = '';
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }

  if (inBlock) {
    blocks.push('```' + currentLang + '\n' + currentLines.join('\n') + '\n```');
  }

  if (blocks.length === 0) {
    return { text, hasCode: false };
  }
  return { text: blocks.join('\n\n'), hasCode: true };
}
