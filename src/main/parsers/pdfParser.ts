/** @fileoverview PDF 文档解析器，优先使用 pdf-parse 提取分页文本并内置线性流扫描回退。 */

import zlib from 'zlib';
import { PDFParse } from 'pdf-parse';
import { ParsedDocument, ParsedSection } from './txtParser';

// 回退解析允许的输入 PDF 最大体积与单流最大解压输出（32MB），防止超大损坏文件引发 OOM。
const MAX_FALLBACK_PDF_BYTES = 32 * 1024 * 1024;
const MAX_STREAM_INFLATE_BYTES = 32 * 1024 * 1024;
// 回退路径累计解压字节上限与累计提取文本字符上限。
const MAX_TOTAL_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_EXTRACTED_TEXT_CHARS = 4 * 1024 * 1024;

/**
 * 解析 PDF 缓冲区并返回分页章节与 OCR 建议标记。
 *
 * 开头强制校验 `%PDF-` 文件头魔数；加密文档直接报错拦截；其余解析异常回退到线性流提取。
 */
export async function parsePdf(buffer: Buffer): Promise<ParsedDocument> {
  if (!buffer || buffer.subarray(0, Math.min(buffer.length, 1024)).indexOf('%PDF-') === -1) {
    throw new Error('无效或已损坏的 PDF 文件');
  }

  let parser: any = null;
  try {
    parser = new PDFParse({ data: buffer });
    await parser.load();
    const textResult = await parser.getText();
    const info = await parser.getInfo();
    const totalPages = textResult.total || info?.total || 1;

    const sections: ParsedSection[] = [];
    const fullTextParts: string[] = [];
    let totalChars = 0;

    for (const p of textResult.pages) {
      // 仅对 CJK 兼容字形与全角字母数字执行 NFKC 归一化，避免误改常规符号语义。
      const pageText = String(p.text || '')
        .replace(
          /[\u2e80-\u2fdf\uf900-\ufaff\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/g,
          (ch: string) => ch.normalize('NFKC')
        )
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .trim();
      const pageNum = p.num || 1;
      if (pageText.length > 0) {
        totalChars += pageText.length;
        fullTextParts.push(pageText);
        sections.push({
          title: `第 ${pageNum} 页`,
          level: 1,
          content: pageText,
          page: pageNum
        });
      }
    }

    // PDF OCR 判定：无有效字符或多页文档平均每页不足 5 字符时，视为扫描件并建议 OCR。
    const needsOcr = totalChars === 0 || (totalPages > 1 && totalChars < totalPages * 5);
    const fullText = fullTextParts.join('\n\n');

    return {
      text: fullText,
      sections:
        sections.length > 0
          ? sections
          : [{ title: '正文', level: 1, content: fullText, page: 1 }],
      pageCount: totalPages,
      needsOcr
    };
  } catch (err: any) {
    const errName = String(err?.name || '');
    const errMsg = String(err?.message || '');
    if (
      errName === 'PasswordException' ||
      /password|encrypt/i.test(errMsg) ||
      hasPdfEncryptDictionary(buffer)
    ) {
      throw new Error('PDF 文件已加密，请解密后再导入');
    }
    console.warn('PDF parsing with pdf-parse failed, attempting fallback:', errMsg);
    return parsePdfFallback(buffer);
  } finally {
    if (parser) {
      try {
        await parser.destroy();
      } catch {}
    }
  }
}

// 判断给定偏移是否落在 stream...endstream 内容流之外且构成 PDF /Encrypt 字典项。
function hasPdfEncryptDictionary(buffer: Buffer): boolean {
  if (!buffer.includes('/Encrypt')) return false;

  // 收集所有 stream...endstream 区间，用于排除普通文本流内偶然出现的 "/Encrypt" 字面量。
  const streamRanges: [number, number][] = [];
  let scanPos = 0;
  while (scanPos < buffer.length) {
    const sIdx = findNextStreamKeyword(buffer, scanPos);
    if (sIdx === -1) break;
    const dataStart = resolveStreamDataStart(buffer, sIdx);
    if (dataStart === -1) {
      scanPos = sIdx + 6;
      continue;
    }
    const eIdx = buffer.indexOf('endstream', dataStart);
    if (eIdx === -1) {
      streamRanges.push([dataStart, buffer.length]);
      break;
    }
    streamRanges.push([dataStart, eIdx]);
    scanPos = eIdx + 9;
  }

  const inAnyStream = (offset: number): boolean => {
    for (const [start, end] of streamRanges) {
      if (offset >= start && offset < end) return true;
      if (start > offset) break;
    }
    return false;
  };

  let pos = 0;
  while (pos < buffer.length) {
    const idx = buffer.indexOf('/Encrypt', pos);
    if (idx === -1) break;
    if (!inAnyStream(idx)) {
      const snippet = buffer.subarray(idx, Math.min(buffer.length, idx + 48)).toString('latin1');
      if (/^\/Encrypt(?![A-Za-z0-9_#-])(?:\s+\d+\s+\d+\s+R\b|\s*<<|\s*\/|\s*\[|\s*>>)/.test(snippet)) {
        return true;
      }
    }
    pos = idx + 8;
  }
  return false;
}

// 在缓冲区中定位独立的 stream 关键字（排除 endstream 等包含 stream 后缀的标识符）。
function findNextStreamKeyword(buffer: Buffer, fromPos: number): number {
  let pos = fromPos;
  while (pos < buffer.length) {
    const idx = buffer.indexOf('stream', pos);
    if (idx === -1) return -1;
    if (idx > 0) {
      const prev = buffer[idx - 1];
      const isAlpha = (prev >= 0x41 && prev <= 0x5a) || (prev >= 0x61 && prev <= 0x7a);
      if (isAlpha) {
        pos = idx + 6;
        continue;
      }
    }
    return idx;
  }
  return -1;
}

// 校验 stream 关键字后的换行符并返回流数据起始偏移；非合法 stream 头部返回 -1。
function resolveStreamDataStart(buffer: Buffer, streamKeywordIdx: number): number {
  let cur = streamKeywordIdx + 6;
  while (cur < buffer.length && (buffer[cur] === 0x20 || buffer[cur] === 0x09)) {
    cur++;
  }
  if (cur < buffer.length && buffer[cur] === 0x0d && buffer[cur + 1] === 0x0a) {
    return cur + 2;
  }
  if (cur < buffer.length && (buffer[cur] === 0x0a || buffer[cur] === 0x0d)) {
    return cur + 1;
  }
  return -1;
}

// 线性扫描统计 PDF 中的 /Type /Page 页面字典数量（排除 /Pages 节点），无需将整个 Buffer 转为字符串。
function countPdfPageObjects(buffer: Buffer): number {
  let count = 0;
  let pos = 0;
  while (pos < buffer.length) {
    const idx = buffer.indexOf('/Type', pos);
    if (idx === -1) break;
    let cur = idx + 5;
    while (
      cur < buffer.length &&
      (buffer[cur] === 0x20 || buffer[cur] === 0x09 || buffer[cur] === 0x0d || buffer[cur] === 0x0a)
    ) {
      cur++;
    }
    if (
      cur + 5 <= buffer.length &&
      buffer[cur] === 0x2f &&
      buffer[cur + 1] === 0x50 &&
      buffer[cur + 2] === 0x61 &&
      buffer[cur + 3] === 0x67 &&
      buffer[cur + 4] === 0x65
    ) {
      const nextByte = cur + 5 < buffer.length ? buffer[cur + 5] : 0;
      const isNameContinuation =
        (nextByte >= 0x41 && nextByte <= 0x5a) ||
        (nextByte >= 0x61 && nextByte <= 0x7a) ||
        (nextByte >= 0x30 && nextByte <= 0x39) ||
        nextByte === 0x5f ||
        nextByte === 0x2d;
      if (!isNameContinuation) {
        count++;
      }
    }
    pos = cur > idx ? cur : idx + 5;
  }
  return count;
}

// 从单个解压后的内容流文本中按线性 BT/ET 边界提取 Tj/TJ 文本片段。
function extractTextFromContentStream(streamBuf: Buffer, remainingCharsBudget: number): string {
  if (remainingCharsBudget <= 0 || streamBuf.indexOf('BT') === -1) return '';
  const streamText = streamBuf.toString('latin1');
  const pageContent: string[] = [];
  let collectedChars = 0;
  let searchPos = 0;

  while (searchPos < streamText.length && collectedChars < remainingCharsBudget) {
    const btIdx = streamText.indexOf('BT', searchPos);
    if (btIdx === -1) break;
    const beforeBt = btIdx > 0 ? streamText.charCodeAt(btIdx - 1) : 0x20;
    const afterBt = btIdx + 2 < streamText.length ? streamText.charCodeAt(btIdx + 2) : 0x20;
    const btValid =
      !(
        (beforeBt >= 0x41 && beforeBt <= 0x5a) ||
        (beforeBt >= 0x61 && beforeBt <= 0x7a)
      ) &&
      (afterBt === 0x20 || afterBt === 0x09 || afterBt === 0x0a || afterBt === 0x0d || afterBt === 0x2f || afterBt === 0x28 || afterBt === 0x5b);
    if (!btValid) {
      searchPos = btIdx + 2;
      continue;
    }

    const etIdx = streamText.indexOf('ET', btIdx + 2);
    if (etIdx === -1) break;
    const block = streamText.slice(btIdx + 2, etIdx);
    searchPos = etIdx + 2;

    const tjRegex = /\(([^)]*)\)\s*Tj/g;
    let tjMatch: RegExpExecArray | null;
    while ((tjMatch = tjRegex.exec(block)) !== null && collectedChars < remainingCharsBudget) {
      pageContent.push(tjMatch[1]);
      collectedChars += tjMatch[1].length;
    }

    let bracketStart = block.indexOf('[');
    while (bracketStart !== -1 && collectedChars < remainingCharsBudget) {
      const bracketEnd = block.indexOf(']', bracketStart + 1);
      if (bracketEnd === -1) break;
      let afterBracket = bracketEnd + 1;
      while (afterBracket < block.length && /\s/.test(block[afterBracket])) {
        afterBracket++;
      }
      if (block.slice(afterBracket, afterBracket + 2) === 'TJ') {
        const inner = block.slice(bracketStart + 1, bracketEnd);
        const innerRegex = /\(([^)]*)\)/g;
        let innerMatch: RegExpExecArray | null;
        while ((innerMatch = innerRegex.exec(inner)) !== null && collectedChars < remainingCharsBudget) {
          pageContent.push(innerMatch[1]);
          collectedChars += innerMatch[1].length;
        }
        bracketStart = block.indexOf('[', afterBracket + 2);
      } else {
        bracketStart = block.indexOf('[', bracketStart + 1);
      }
    }
  }

  if (pageContent.length === 0) return '';
  return pageContent
    .map(s => s.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8))))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, remainingCharsBudget);
}

// 在 pdf-parse 失败时通过线性扫描内容流并解压提取 Tj/TJ 文本操作符的回退解析路径。
function parsePdfFallback(buffer: Buffer): ParsedDocument {
  if (buffer.length > MAX_FALLBACK_PDF_BYTES) {
    throw new Error('PDF 文件过大且结构损坏，已拒绝全内存回退解析');
  }

  const sections: ParsedSection[] = [];
  const fullTextParts: string[] = [];
  let pageIndex = 1;
  let totalExtractedLength = 0;
  let totalDecompressedBytes = 0;
  let pos = 0;

  while (
    pos < buffer.length &&
    totalDecompressedBytes < MAX_TOTAL_DECOMPRESSED_BYTES &&
    totalExtractedLength < MAX_EXTRACTED_TEXT_CHARS
  ) {
    const streamIdx = findNextStreamKeyword(buffer, pos);
    if (streamIdx === -1) break;

    const dataStart = resolveStreamDataStart(buffer, streamIdx);
    if (dataStart === -1) {
      pos = streamIdx + 6;
      continue;
    }

    const endIdx = buffer.indexOf('endstream', dataStart);
    if (endIdx === -1) break;

    let dataEnd = endIdx;
    if (dataEnd - 2 >= dataStart && buffer[dataEnd - 2] === 0x0d && buffer[dataEnd - 1] === 0x0a) {
      dataEnd -= 2;
    } else if (
      dataEnd - 1 >= dataStart &&
      (buffer[dataEnd - 1] === 0x0a || buffer[dataEnd - 1] === 0x0d)
    ) {
      dataEnd -= 1;
    }
    pos = endIdx + 9;

    if (dataEnd <= dataStart) continue;
    const rawData = buffer.subarray(dataStart, dataEnd);
    let decompressed: Buffer | null = null;

    try {
      decompressed = zlib.inflateSync(rawData, { maxOutputLength: MAX_STREAM_INFLATE_BYTES });
    } catch (err: any) {
      const tooLarge =
        err?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|too large/i.test(String(err?.message || ''));
      if (!tooLarge) {
        try {
          decompressed = zlib.inflateRawSync(rawData, { maxOutputLength: MAX_STREAM_INFLATE_BYTES });
        } catch (rawErr: any) {
          const rawTooLarge =
            rawErr?.code === 'ERR_BUFFER_TOO_LARGE' ||
            /maxOutputLength|too large/i.test(String(rawErr?.message || ''));
          if (!rawTooLarge && rawData.indexOf('BT') !== -1) {
            decompressed = rawData;
          }
        }
      }
    }

    if (!decompressed) continue;
    totalDecompressedBytes += decompressed.length;

    const joined = extractTextFromContentStream(
      decompressed,
      MAX_EXTRACTED_TEXT_CHARS - totalExtractedLength
    );
    if (joined.length > 0) {
      totalExtractedLength += joined.length;
      fullTextParts.push(joined);
      sections.push({
        title: `第 ${pageIndex} 页`,
        level: 1,
        content: joined,
        page: pageIndex
      });
      pageIndex++;
    }
  }

  const pageObjectCount = countPdfPageObjects(buffer);
  const pageCount =
    pageObjectCount > 0 ? pageObjectCount : sections.length > 0 ? sections.length : 1;
  // 回退路径沿用与主路径一致的 OCR 阈值：无文本或多页平均每页不足 5 字符。
  const needsOcr = totalExtractedLength === 0 || (pageCount > 1 && totalExtractedLength < pageCount * 5);
  const text = fullTextParts.join('\n\n');

  return {
    text,
    sections:
      sections.length > 0 ? sections : [{ title: '正文', level: 1, content: text, page: 1 }],
    pageCount,
    needsOcr
  };
}
