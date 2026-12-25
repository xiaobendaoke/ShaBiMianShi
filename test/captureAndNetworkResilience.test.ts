/** @fileoverview 验证截图压缩降采样、网络瞬断单次重试、解题提示词模板及主题提取逻辑。 */

import assert from 'node:assert/strict';
import { optimizeCapturedImage, type CaptureImageLike } from '../src/main/services/screenCapture';
import { answerPolicy, extractImageTurnTopic } from '../src/shared/interview';
import {
  ProviderService,
  formatProviderNetworkError,
  isTransientNetworkError
} from '../src/main/services/providerService';
import type { ProviderProfile } from '../src/main/types';

/** 构造可模拟不同 PNG/JPEG 输出体积与缩放行为的假图片对象。 */
function makeMockImage(width: number, height: number, pngSize: number, jpeg86Size: number, jpeg76Size = jpeg86Size): CaptureImageLike {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: ({ width: rw, height: rh }) =>
      makeMockImage(
        rw || width,
        rh || height,
        Math.round(pngSize * 0.6),
        Math.round(jpeg86Size * 0.6),
        Math.round(jpeg76Size * 0.6)
      ),
    toBitmap: () => Buffer.alloc(16),
    toPNG: () => Buffer.alloc(pngSize, 0x11),
    toJPEG: (q: number) => Buffer.alloc(q <= 76 ? jpeg76Size : jpeg86Size, 0x22)
  };
}

async function run() {
  // 1. 小尺寸裁剪截图保持无损 PNG，不做缩放。
  const smallPng = Buffer.alloc(42 * 1024, 0x11);
  const smallRes = optimizeCapturedImage(makeMockImage(400, 199, smallPng.length, 30 * 1024), smallPng, 400, 199);
  assert.equal(smallRes.mimeType, 'image/png');
  assert.equal(smallRes.width, 400);
  assert.equal(smallRes.height, 199);
  assert.equal(Buffer.from(smallRes.base64, 'base64').length, smallPng.length);

  // 2. 2.5K 全屏截图长边等比缩小至不超过 1920，并切换为 JPEG。
  const bigPng = Buffer.alloc(1_100 * 1024, 0x11);
  const bigRes = optimizeCapturedImage(makeMockImage(2561, 1601, bigPng.length, 280 * 1024), bigPng, 2561, 1601);
  assert.equal(bigRes.width, 1920);
  assert.equal(bigRes.height, 1200);
  assert.equal(bigRes.mimeType, 'image/jpeg');
  assert.ok(Buffer.from(bigRes.base64, 'base64').length < 200 * 1024);

  // 3. 高噪声超大体积全屏截图回退至更紧凑的 JPEG 质量 76。
  const hugePng = Buffer.alloc(2_500 * 1024, 0x11);
  const hugeRes = optimizeCapturedImage(
    makeMockImage(1920, 1080, hugePng.length, 950 * 1024, 420 * 1024),
    hugePng,
    1920,
    1080
  );
  assert.equal(hugeRes.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(hugeRes.base64, 'base64').length, 420 * 1024);

  // 4. 若 JPEG 相比 PNG 节省空间不足 15%，保留清晰度更高的 PNG。
  const textPng = Buffer.alloc(360 * 1024, 0x11);
  const textRes = optimizeCapturedImage(makeMockImage(1600, 900, textPng.length, 340 * 1024), textPng, 1600, 900);
  assert.equal(textRes.mimeType, 'image/png');

  // 5. 网络错误分类与可读中文报错文案。
  const resetErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
  });
  const timeoutErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
  });
  const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });

  assert.equal(isTransientNetworkError(resetErr), true);
  assert.equal(isTransientNetworkError(timeoutErr), true);
  assert.equal(isTransientNetworkError(abortErr), false);
  assert.equal(isTransientNetworkError(new Error('API 返回 401')), false);

  assert.ok(formatProviderNetworkError(resetErr).includes('ECONNRESET'));
  assert.ok(formatProviderNetworkError(timeoutErr).includes('超时'));
  assert.ok(formatProviderNetworkError(timeoutErr).includes('UND_ERR_CONNECT_TIMEOUT'));
  assert.equal(formatProviderNetworkError(new Error('普通业务报错')), '普通业务报错');

  // 6. 图片流式请求遇到瞬时网络断连时，ProviderService.streamChat 自动重试一次。
  const fakeVault = { getKey: () => 'sk-test-key' } as any;
  const service = new ProviderService(fakeVault);
  const profile: ProviderProfile = {
    id: 'p1',
    name: 'Test Chat',
    protocol: 'openai',
    baseUrl: 'https://example.invalid/v1',
    hasKey: true,
    modelChat: 'deepseek-flash',
    modelEmbed: 'bge',
    modelVision: 'gpt-4o',
    modelAsr: 'whisper-1',
    timeoutMs: 15000,
    isActive: true,
    createdAt: Date.now()
  };

  const originalFetch = globalThis.fetch;
  try {
    let callCount = 0;
    globalThis.fetch = (async () => {
      callCount++;
      if (callCount === 1) throw resetErr;
      const sse =
        'data: {"choices":[{"delta":{"content":"这道题可以用哈希表在 O(n) 时间解决。"}}]}\n\n' +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    let completed = '';
    let reportedAttempts = 0;
    let streamError: Error | null = null;
    await service.streamChat(
      profile,
      '请解答截图中的题目',
      [],
      'docs_and_general',
      [],
      {
        onResponse: v => {
          reportedAttempts = v.attempts;
        },
        onToken: () => {},
        onComplete: ans => {
          completed = ans;
        },
        onError: err => {
          streamError = err;
        }
      },
      'standard',
      undefined,
      { images: [{ id: 'img1', mimeType: 'image/jpeg', base64: 'AA==' }] }
    );

    assert.equal(streamError, null);
    assert.equal(callCount, 2, 'should retry once on transient fetch error');
    assert.equal(reportedAttempts, 2);
    assert.ok(completed.includes('哈希表'));

    // 7. 连续三次瞬时网络失败后在 2 次自动重试内终止，绝不无限重试，并上报可读错误原因。
    let failCount = 0;
    globalThis.fetch = (async () => {
      failCount++;
      throw timeoutErr;
    }) as typeof fetch;

    let finalError: Error | null = null;
    await service.streamChat(
      profile,
      '请解答截图中的题目',
      [],
      'docs_and_general',
      [],
      {
        onToken: () => {},
        onComplete: () => {},
        onError: err => {
          finalError = err;
        }
      },
      'standard',
      undefined,
      { images: [{ id: 'img1', mimeType: 'image/jpeg', base64: 'AA==' }] }
    );

    assert.equal(failCount, 3, 'must stop after 2 retries (3 total attempts) and never retry infinitely');
    assert.ok(finalError);
    assert.ok((finalError as Error).message.includes('UND_ERR_CONNECT_TIMEOUT'));
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 8. 四段式结构化编程提示词锁定用户选择的 C17，防止网页默认 C++ 模板覆盖。
  const cPolicy = answerPolicy('请解答截图中的题目', 'standard', {
    images: [{ id: 'img1', mimeType: 'image/jpeg', base64: 'AA==' }],
    language: 'C17'
  });
  assert.equal(cPolicy.coding, true);
  assert.ok(cPolicy.prompt.includes('## 题目理解'));
  assert.ok(cPolicy.prompt.includes('## 解题思路'));
  assert.ok(cPolicy.prompt.includes('## 完整代码（C17）'));
  assert.ok(cPolicy.prompt.includes('## 复杂度与追问注意点'));
  assert.ok(cPolicy.prompt.includes('严禁用它覆盖用户选定的「C17」'));
  assert.ok(cPolicy.prompt.includes('纯 C17 铁律'));

  // 9. 主题提取器从「## 题目理解」小节下抓取题目标题。
  const sampleAnswer = `## 题目理解\n**1. 两数之和**：给定整数数组 nums 和 target，返回和为 target 的两个下标。\n\n## 解题思路\n先用暴力再优化。\n\`\`\`c\nint main(void) { return 0; }\n\`\`\``;
  const extractedTopic = extractImageTurnTopic(sampleAnswer, 'fallback');
  assert.equal(extractedTopic, '1. 两数之和：给定整数数组 nums 和 target，返回和为 target 的两个下标。');

  console.log('ALL CAPTURE, PROMPT & NETWORK RESILIENCE TESTS PASSED (9/9 scenarios)');
}

run().catch(err => {
  console.error('CAPTURE & NETWORK TEST FAILED:', err);
  process.exit(1);
});
