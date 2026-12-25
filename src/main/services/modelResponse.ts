/**
 * @fileoverview 模型与中转网关响应解析工具，负责解包嵌套信封、校验业务成功状态、
 * 提取主流厂商 Token/缓存用量以及按 SSE 协议读取流式正文。
 */

import type { TokenUsage } from '../types';

/**
 * 归一化已知的中转网关响应信封，绝不将 HTTP 200 等同于业务成功。
 * 最多展开 4 层嵌套，防止异常响应导致死循环。
 */
export function unwrapResponse(input: any): any {
  let value = input;
  for (let n = 0; n < 4; n++) {
    if (typeof value === 'string') { try { value = JSON.parse(value); } catch { throw new Error('模型返回了无效JSON'); } }
    if (!value || typeof value !== 'object') throw new Error('模型响应格式无效');
    if (value.success === false || value.error) throw new Error(value.error?.message || value.message || String(value.error || '中转业务失败'));
    if ('data' in value && !Array.isArray(value.data) && !value.choices && value.text === undefined) { value = value.data; continue; }
    return value;
  }
  throw new Error('中转响应嵌套过深');
}

/**
 * 从响应对象中提取标准化 Token 用量，兼容 OpenAI、DeepSeek 与 Anthropic 兼容网关的缓存字段。
 */
export function extractTokenUsage(json: any): TokenUsage | undefined {
  const raw = json?.usage;
  if (!raw || typeof raw !== 'object') return undefined;
  const promptTokens = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0);
  const completionTokens = Number(raw.completion_tokens ?? raw.output_tokens ?? 0);
  const totalTokens = Number(raw.total_tokens ?? promptTokens + completionTokens);
  if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens) || (promptTokens <= 0 && completionTokens <= 0)) {
    return undefined;
  }
  const cachedRaw =
    raw.prompt_tokens_details?.cached_tokens ??
    raw.prompt_cache_hit_tokens ??
    raw.cache_read_input_tokens;
  const cachedTokens = Number.isFinite(Number(cachedRaw)) && Number(cachedRaw) > 0 ? Number(cachedRaw) : undefined;
  return {
    promptTokens: Math.max(0, Math.round(promptTokens)),
    completionTokens: Math.max(0, Math.round(completionTokens)),
    totalTokens: Math.max(0, Math.round(Number.isFinite(totalTokens) ? totalTokens : promptTokens + completionTokens)),
    ...(cachedTokens !== undefined ? { cachedTokens: Math.round(cachedTokens) } : {})
  };
}

/** 从非流式响应中提取正文文本，并拦截输出截断与空正文。 */
export function responseText(value: any): string {
  const json = unwrapResponse(value);
  const choice = json.choices?.[0];
  if (choice?.finish_reason === 'length') throw new Error('模型输出预算耗尽，内容不完整。请增加预算或拆分题目后重试。');
  const content = choice?.message?.content ?? json.text;
  const text = typeof content === 'string' ? content.trim() : Array.isArray(content) ? content.map((p: any) => p.text || '').join('').trim() : '';
  if (!text) throw new Error('模型返回空正文，请检查模型能力、思考设置和输出预算');
  return text;
}
/**
 * 读取对话接口的 JSON 或 SSE 流式响应，逐段回调增量文本并返回完整回答。
 * 会在流结束前校验截断状态、空正文以及连接是否异常中断，并在响应含 `usage` 时回调上报。
 */
export async function readChatResponse(
  res: Response,
  onToken: (token: string) => void,
  onUsage?: (usage: TokenUsage) => void,
  onActivity?: (kind: 'reasoning' | 'content') => void
): Promise<string> {
  if (!res.ok) {
    const err = new Error(`模型请求失败 (${res.status}): ${(await res.text()).slice(0, 180)}`) as Error & {
      status?: number;
      retryAfterMs?: number;
    };
    err.status = res.status;
    const retryAfter = res.headers.get('retry-after');
    if (retryAfter) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds > 0) {
        err.retryAfterMs = Math.min(Math.round(seconds * 1000), 4000);
      }
    }
    throw err;
  }
  if (!res.headers.get('content-type')?.includes('text/event-stream')) {
    const json = unwrapResponse(await res.json());
    const usage = extractTokenUsage(json);
    if (usage) onUsage?.(usage);
    const answer = responseText(json);
    onActivity?.('content');
    onToken(answer);
    return answer;
  }
  if (!res.body) throw new Error('未接收到响应正文');
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let buffer = '', answer = '', finish = '', ended = false;
  const event = (block: string) => {
    const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data.trim() === '[DONE]') { ended = true; return; }
    const json = unwrapResponse(JSON.parse(data));
    const usage = extractTokenUsage(json);
    if (usage) onUsage?.(usage);
    const choice = json.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    const reasoningToken = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? '';
    if (typeof reasoningToken === 'string' && reasoningToken) {
      onActivity?.('reasoning');
    }
    const token = choice?.delta?.content ?? choice?.message?.content ?? '';
    if (typeof token === 'string' && token) {
      onActivity?.('content');
      answer += token;
      onToken(token);
    }
  };
  try {
    while (!ended) {
      const {done, value} = await reader.read();
      // 流式解码需开启 stream 选项，保留被网络分包截断的多字节 UTF-8 尾字节。
      buffer += done ? decoder.decode() : decoder.decode(value, {stream: true});
      buffer = buffer.replace(/\r\n/g, '\n');
      let split: number;
      // 仅消费以空行完整闭合的 SSE 事件块，未闭合尾部留待下一包拼接。
      while ((split = buffer.indexOf('\n\n')) >= 0) { const block = buffer.slice(0, split); buffer = buffer.slice(split + 2); event(block); }
      if (done) { if (buffer.trim()) event(buffer); break; }
    }
    if (finish === 'length') throw new Error('模型输出被截断，回答不完整。请重试或拆分题目。');
    if (!answer.trim()) throw new Error('模型返回空正文，请检查图片能力、思考设置及输出预算');
    if (!ended && !finish) throw new Error('生成连接提前中断，回答不完整，请重试');
    return answer;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
