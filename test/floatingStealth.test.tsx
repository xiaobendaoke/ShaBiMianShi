/** @fileoverview 验证隐身悬浮窗配置清洗、滚动指标校验、纯代码提取、窗口状态机及 ghost 变体渲染。 */

import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_FLOATING_CONFIG,
  extractCodeOnlyMarkdown,
  isValidHexColor,
  sanitizeFloatingBounds,
  sanitizeFloatingConfig,
  sanitizeScrollAction,
  sanitizeScrollMetrics,
  shiftHexBrightness
} from '../src/shared/floating';
import { WindowManager } from '../src/main/windows/windowManager';
import { AnswerContent } from '../src/renderer/src/components/AnswerContent';

// 1. 共享参数清洗与上下界钳制。
assert.equal(isValidHexColor('#6a9955'), true);
assert.equal(isValidHexColor('#FFF'), false);
assert.equal(isValidHexColor('red;position:fixed'), false);

const clampedGhost = sanitizeFloatingConfig({
  mode: 'ghost',
  opacity: 0.01,
  textColor: '#6A9955',
  fontSize: 99,
  blur: 5,
  monoFont: false,
  codeOnly: true
});
assert.equal(clampedGhost.mode, 'ghost');
assert.equal(clampedGhost.ghostOpacity, 0.05);
assert.equal(clampedGhost.cardOpacity, DEFAULT_FLOATING_CONFIG.cardOpacity);
assert.equal(clampedGhost.textColor, '#6a9955');
assert.equal(clampedGhost.fontSize, 24);
assert.equal(clampedGhost.blur, 2);
assert.equal(clampedGhost.monoFont, false);
assert.equal(clampedGhost.codeOnly, true);

const clampedCard = sanitizeFloatingConfig({ mode: 'card', opacity: 0.05 });
assert.equal(clampedCard.cardOpacity, 0.25);

assert.equal(shiftHexBrightness('#303030', 16), '#404040');
assert.equal(shiftHexBrightness('#050505', -20), '#000000');
assert.equal(shiftHexBrightness('#fafafa', 20), '#ffffff');

assert.deepEqual(sanitizeFloatingBounds({ x: 100.4, y: 200.6, width: 420, height: 300 }), {
  x: 100,
  y: 201,
  width: 420,
  height: 300
});
assert.equal(sanitizeFloatingBounds({ x: 0, y: 0, width: 100, height: 50 }), null);

// 2. 滚动指标计算与远程滚动指令校验。
const metrics = sanitizeScrollMetrics({ scrollTop: 320, scrollHeight: 1200, clientHeight: 400 });
assert.equal(metrics.progress, 0.4);
assert.equal(metrics.totalPages, 4);
assert.equal(metrics.page, 2);

const metricsBottom = sanitizeScrollMetrics({ scrollTop: 800, scrollHeight: 1200, clientHeight: 400 });
assert.equal(metricsBottom.page, metricsBottom.totalPages);

assert.deepEqual(sanitizeScrollAction({ type: 'page', delta: 0.8 }), { type: 'page', delta: 0.8 });
assert.deepEqual(sanitizeScrollAction({ type: 'ratio', value: 1.5 }), { type: 'ratio', value: 1 });
assert.deepEqual(sanitizeScrollAction({ type: 'code' }), { type: 'code' });
assert.equal(sanitizeScrollAction({ type: 'page', delta: 0 }), null);
assert.equal(sanitizeScrollAction({ type: 'evil' }), null);

// 3. 仅代码提取（闭合代码块、流式未闭合代码块及无代码回退）。
const fullAnswer =
  '题目理解：两数之和。\n\n思路：使用哈希表。\n\n```cpp\nvector<int> twoSum(vector<int>& nums, int target) {\n  return {0, 1};\n}\n```\n\n复杂度：O(n)。';
const extracted = extractCodeOnlyMarkdown(fullAnswer);
assert.equal(extracted.hasCode, true);
assert.ok(extracted.text.includes('vector<int> twoSum'));
assert.ok(!extracted.text.includes('题目理解'));
assert.ok(!extracted.text.includes('复杂度'));

const streamingCode = '思路省略。\n\n```python\ndef solve(nums):\n    seen = {}';
const extractedStream = extractCodeOnlyMarkdown(streamingCode);
assert.equal(extractedStream.hasCode, true);
assert.ok(extractedStream.text.includes('def solve(nums):'));

const proseOnly = '这道题的核心思想是双指针滑动窗口。';
const extractedProse = extractCodeOnlyMarkdown(proseOnly);
assert.equal(extractedProse.hasCode, false);
assert.equal(extractedProse.text, proseOnly);

// 4. WindowManager 状态机与持久化回调（脱离 Electron 环境安全执行）。
const wm = new WindowManager();
assert.equal(wm.getContentProtection(), true, 'contentProtection must be enabled by default');
const persisted: any[] = [];
const broadcasts: Array<{ channel: string; payload: any }> = [];
wm.onBroadcast((channel, args) => broadcasts.push({ channel, payload: args[0] }));
wm.initFloatingPersistence(
  { config: { mode: 'card', ghostOpacity: 0.36, textColor: '#6a9955' } },
  { onConfig: cfg => persisted.push(cfg) }
);
assert.equal(wm.getFloatingState().mode, 'card');
assert.equal(wm.getIsClickThrough(), false);

// 从 card 模式切换至 ghost 模式时自动开启鼠标穿透。
const ghostState = wm.updateFloatingConfig({ mode: 'ghost', opacity: 0.3 });
assert.equal(ghostState.mode, 'ghost');
assert.equal(ghostState.ghostOpacity, 0.3);
assert.equal(ghostState.opacity, 0.3);
assert.equal(ghostState.clickThrough, true);
assert.equal(wm.getIsClickThrough(), true);
assert.equal(persisted.length, 1);
assert.ok(broadcasts.some(b => b.channel === 'window:floating-state' && b.payload.mode === 'ghost'));

// 保持 ghost 模式的同时允许显式解锁鼠标穿透。
const unlockedGhost = wm.updateFloatingConfig({ clickThrough: false });
assert.equal(unlockedGhost.mode, 'ghost');
assert.equal(unlockedGhost.clickThrough, false);

// 上报滚动指标时更新状态，并对完全相同的指标做去重防止广播刷屏。
const countBeforeScroll = broadcasts.length;
wm.reportFloatingScroll({ scrollTop: 200, scrollHeight: 1000, clientHeight: 300, progress: 0, page: 1, totalPages: 1 });
assert.equal(broadcasts.length, countBeforeScroll + 1);
assert.equal(wm.getFloatingState().scroll.page, 1);
assert.ok(wm.getFloatingState().scroll.totalPages >= 3);
wm.reportFloatingScroll({ scrollTop: 200, scrollHeight: 1000, clientHeight: 300, progress: 0, page: 1, totalPages: 1 });
assert.equal(broadcasts.length, countBeforeScroll + 1, 'duplicate scroll metrics must not spam broadcasts');

// 重置配置后恢复 card 模式并关闭鼠标穿透。
const resetState = wm.resetFloatingConfig();
assert.equal(resetState.mode, 'card');
assert.equal(resetState.cardOpacity, DEFAULT_FLOATING_CONFIG.cardOpacity);
assert.equal(resetState.clickThrough, false);

// 5. AnswerContent 的 ghost 变体渲染（无边框、自动换行、XSS 转义安全）。
const ghostHtml = renderToStaticMarkup(
  <AnswerContent
    text={'思路：**哈希表**\n\n```cpp\nint very_long_variable_name = a + b + c; // <script>alert(1)</script>\n```'}
    variant="ghost"
    monoFont={true}
  />
);
assert.ok(!ghostHtml.includes('bg-code'), 'ghost mode must not render light code block background');
assert.ok(!ghostHtml.includes('复制'), 'ghost mode must not render copy button chrome');
assert.ok(ghostHtml.includes('whitespace-pre-wrap'), 'ghost mode code must wrap to avoid clipped horizontal lines');
assert.ok(ghostHtml.includes('data-code-block="true"'), 'code blocks must carry jump-to-code marker');
assert.ok(ghostHtml.includes('font-mono'), 'ghost monoFont toggle must apply monospace font');
assert.ok(!ghostHtml.includes('<script>'), 'ghost mode must keep HTML escaped');
assert.ok(ghostHtml.includes('&lt;script&gt;'), 'escaped script literal stays visible as text');

console.log('PASS floating stealth config, WindowManager state machine, code extraction & ghost AnswerContent');
