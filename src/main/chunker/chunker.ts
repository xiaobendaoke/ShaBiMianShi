/** @fileoverview 面向知识库检索的文档分片与粗略 Token 预算估算工具。 */

import crypto from 'crypto';
import type { ChunkRecord } from '../types';
import type { ParsedDocument } from '../parsers';

/** 文档分片的参数选项。 */
export interface ChunkOptions { minTokens?: number; maxTokens?: number; overlapTokens?: number; }

/**
 * 按字符权重粗略估算文本的 Token 预算，而非特定模型的精确分词器。
 *
 * @param text 待估算的文本。
 * @returns 向上取整后的估算 Token 数。
 */
export function estimateTokens(text: string): number {
  let weight = 0;
  for (const char of text) {
    weight += /[\u3400-\u9fff]/u.test(char) ? 0.7 : char.length * 0.25;
  }
  return Math.ceil(weight - 1e-9);
}

/**
 * 计算从指定位置出发、不超过 Token 预算的最大前缀结束索引，避免截断 UTF-16 代理对。
 *
 * @param text 源文本。
 * @param start 起始字符索引。
 * @param budget 允许的最大 Token 预算。
 * @returns 前缀结束索引（开区间）。
 */
function prefixEnd(text: string, start: number, budget: number): number {
  let weight = 0;
  let end = start;
  for (const char of text.slice(start)) {
    const next = /[\u3400-\u9fff]/u.test(char) ? 0.7 : char.length * 0.25;
    if (Math.ceil(weight + next - 1e-9) > budget) break;
    weight += next; end += char.length;
  }
  return end;
}

/**
 * 将解析后的文档按章节和 Token 预算切分为带重叠上下文的文本分片。
 *
 * @param docId 文档 ID。
 * @param docVersion 文档版本号。
 * @param libraryId 所属知识库 ID。
 * @param parsedDoc 解析后的文档结构。
 * @param options 分片 Token 预算与重叠参数。
 * @returns 按顺序生成的分片记录列表。
 */
export function chunkDocument(docId: string, docVersion: number, libraryId: string,
  parsedDoc: ParsedDocument, options: ChunkOptions = {}): ChunkRecord[] {
  const max = Math.floor(options.maxTokens ?? 600);
  if (!Number.isFinite(max) || max < 1) throw new Error('maxTokens 必须为正整数');
  const overlap = Math.min(Math.max(0, Math.floor(options.overlapTokens ?? 80)), max - 1);
  const chunks: ChunkRecord[] = [];
  let sourceBase = 0;
  for (const section of parsedDoc.sections) {
    const text = section.content ?? '';
    if (text.length > 0 && parsedDoc.text) {
      const found = parsedDoc.text.indexOf(text, sourceBase);
      if (found !== -1) sourceBase = found;
    }
    let start = 0;
    while (start < text.length) {
      let end = prefixEnd(text, start, max);
      if (end <= start) throw new Error('分片预算不足以容纳当前字符');
      // 在允许区间后段优先吸附到段落、中英文句末或换行边界；若无句段边界再回退吸附空白边界，避免硬切英文单词或芯片型号。
      if (end < text.length) {
        const span = text.slice(start, end);
        const floor = span.length * 0.6;
        const boundary = /\n\s*\n|[。！？；]\s*|[.!?;]\s+|\n/g;
        let match: RegExpExecArray | null;
        let preferred = 0;
        while ((match = boundary.exec(span))) {
          const at = match.index + match[0].length;
          if (at >= floor) preferred = at;
        }
        if (!preferred) {
          const wsBoundary = /\s+/g;
          while ((match = wsBoundary.exec(span))) {
            const at = match.index + match[0].length;
            if (at >= floor) preferred = at;
          }
        }
        if (preferred > 0) end = start + preferred;
      }
      const chunkText = text.slice(start, end);
      if (chunkText.trim()) {
        const tokens = estimateTokens(chunkText);
        if (tokens > max) throw new Error('分片超过预算');
        const ordinal = chunks.length + 1;
        chunks.push({ id: `${docId}_c${ordinal}`, documentId: docId,
          documentVersion: docVersion, libraryId, sectionPath: section.title,
          pageStart: section.page ?? null, pageEnd: section.page ?? null,
          ordinal, sourceStart: sourceBase + start, sourceEnd: sourceBase + end,
          text: chunkText, contentHash: crypto.createHash('sha256').update(chunkText).digest('hex'),
          tokenEstimate: tokens, createdAt: Date.now() });
      }
      if (end === text.length) break;
      // 严格限制重叠部分本身的预算，避免将过长的前序分片整体并入。
      let next = end;
      let weight = 0;
      for (const char of Array.from(text.slice(start, end)).reverse()) {
        const amount = /[\u3400-\u9fff]/u.test(char) ? 0.7 : char.length * 0.25;
        if (Math.ceil(weight + amount - 1e-9) > overlap) break;
        weight += amount; next -= char.length;
      }
      // 确保起点始终向前推进，防止极端预算下陷入死循环。
      start = next > start ? next : end;
    }
    sourceBase += text.length;
  }
  return chunks;
}
