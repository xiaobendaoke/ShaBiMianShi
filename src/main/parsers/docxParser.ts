/** @fileoverview DOCX 文档解析器，优先使用 mammoth 转换并内置基于中央目录的 ZIP XML 回退提取。 */

import zlib from 'zlib';
import mammoth from 'mammoth';
import { ParsedDocument, ParsedSection } from './txtParser';
import { parseMarkdown } from './mdParser';

// 单个 ZIP 条目允许解压的最大字节数（64MB），防止 ZIP Bomb 耗尽内存。
const MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;

/** 解析 DOCX 缓冲区；显式忽略内嵌图片，在 mammoth 失败或结果为空时回退到原始 XML 提取。 */
export async function parseDocx(buffer: Buffer): Promise<ParsedDocument> {
  try {
    const result = await (mammoth as any).convertToMarkdown(
      { buffer },
      { convertImage: () => Promise.resolve([]) }
    );
    const md = result.value || '';
    if (md.trim().length > 0) {
      const parsed = parseMarkdown(md);
      // mammoth 会对 Markdown 标点加反斜杠转义，这里还原为文档真实文本。
      const unescape = (value: string) => value.replace(/\\([\\`*{}\[\]()#+\-.!_>])/g, '$1');
      return {
        ...parsed,
        text: unescape(parsed.text),
        sections: parsed.sections.map(section => ({
          ...section,
          title: unescape(section.title),
          content: unescape(section.content)
        }))
      };
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('mammoth conversion failed, trying fallback zip extractor:', msg);
  }

  return parseDocxFallback(buffer);
}

// 按压缩方法解压单个 ZIP 条目数据，并施加输出上限防止压缩炸弹。
function decompressZipData(compressedData: Buffer, compressionMethod: number): Buffer | null {
  if (compressionMethod === 0) {
    return compressedData.length <= MAX_ZIP_ENTRY_BYTES ? compressedData : null;
  }
  if (compressionMethod === 8) {
    try {
      return zlib.inflateRawSync(compressedData, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } catch {
      return null;
    }
  }
  return null;
}

// 从缓冲区尾部反向查找 ZIP EOCD 记录偏移；未找到有效记录时返回 -1。
function findEocdOffset(buffer: Buffer): number {
  if (buffer.length < 22) return -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  let fallbackOffset = -1;

  for (let pos = buffer.length - 22; pos >= minOffset; pos--) {
    if (buffer.readUInt32LE(pos) !== 0x06054b50) continue;
    const cdSize = buffer.readUInt32LE(pos + 12);
    const cdOffset = buffer.readUInt32LE(pos + 16);
    const commentLen = buffer.readUInt16LE(pos + 20);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff) continue;
    if (cdOffset + cdSize > pos) continue;
    if (pos + 22 + commentLen === buffer.length) {
      return pos;
    }
    if (fallbackOffset === -1 && pos + 22 + commentLen <= buffer.length) {
      fallbackOffset = pos;
    }
  }
  return fallbackOffset;
}

// 优先通过 ZIP EOCD 与中央目录精确定位目标条目，无 EOCD 时安全降级扫描本地文件头。
function extractZipEntry(buffer: Buffer, targetPath: string): Buffer | null {
  const normalizedTarget = targetPath.replace(/\\/g, '/');

  // 1. 权威路径：通过 EOCD + Central Directory 获取精确压缩长度与本地头偏移。
  const eocdOffset = findEocdOffset(buffer);
  if (eocdOffset !== -1) {
    const cdSize = buffer.readUInt32LE(eocdOffset + 12);
    const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
    const cdEnd = cdOffset + cdSize;

    if (cdOffset >= 0 && cdSize >= 0 && cdEnd <= buffer.length) {
      let cdPos = cdOffset;
      while (cdPos + 46 <= cdEnd) {
        if (buffer.readUInt32LE(cdPos) !== 0x02014b50) break;
        const compressionMethod = buffer.readUInt16LE(cdPos + 10);
        const compressedSize = buffer.readUInt32LE(cdPos + 20);
        const nameLen = buffer.readUInt16LE(cdPos + 28);
        const extraLen = buffer.readUInt16LE(cdPos + 30);
        const commentLen = buffer.readUInt16LE(cdPos + 32);
        const localHeaderOffset = buffer.readUInt32LE(cdPos + 42);

        if (cdPos + 46 + nameLen > cdEnd) break;
        const entryName = buffer
          .toString('utf-8', cdPos + 46, cdPos + 46 + nameLen)
          .replace(/\\/g, '/');

        if (
          entryName === normalizedTarget &&
          localHeaderOffset >= 0 &&
          localHeaderOffset + 30 <= buffer.length &&
          buffer.readUInt32LE(localHeaderOffset) === 0x04034b50
        ) {
          const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
          const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
          const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
          if (
            dataStart >= 0 &&
            compressedSize >= 0 &&
            dataStart + compressedSize <= buffer.length
          ) {
            const extracted = decompressZipData(
              buffer.subarray(dataStart, dataStart + compressedSize),
              compressionMethod
            );
            if (extracted) return extracted;
          }
        }

        const nextCdPos = cdPos + 46 + nameLen + extraLen + commentLen;
        if (nextCdPos <= cdPos) break;
        cdPos = nextCdPos;
      }
    }
  }

  // 2. 降级路径：在 EOCD 缺失或截断时线性扫描本地文件头。
  const localSig = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const descriptorSig = Buffer.from([0x50, 0x4b, 0x07, 0x08]);
  const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  let offset = 0;

  while (offset >= 0 && offset <= buffer.length - 30) {
    if (buffer.readUInt32LE(offset) !== 0x04034b50) {
      const nextHeader = buffer.indexOf(localSig, offset + 1);
      if (nextHeader === -1) break;
      offset = nextHeader;
      continue;
    }

    const flags = buffer.readUInt16LE(offset + 6);
    const compressionMethod = buffer.readUInt16LE(offset + 8);
    let compressedSize = buffer.readUInt32LE(offset + 18);
    const fileNameLength = buffer.readUInt16LE(offset + 26);
    const extraFieldLength = buffer.readUInt16LE(offset + 28);
    const dataStart = offset + 30 + fileNameLength + extraFieldLength;
    if (dataStart < 0 || dataStart > buffer.length) break;

    const fileName = buffer
      .toString('utf-8', offset + 30, offset + 30 + fileNameLength)
      .replace(/\\/g, '/');
    const hasDataDescriptor = (flags & 0x08) !== 0;

    if (fileName === normalizedTarget) {
      if (hasDataDescriptor && compressedSize === 0) {
        const descriptorIdx = buffer.indexOf(descriptorSig, dataStart);
        if (descriptorIdx !== -1) {
          compressedSize = descriptorIdx - dataStart;
        } else {
          const nextLocalIdx = buffer.indexOf(localSig, dataStart);
          const nextCdIdx = buffer.indexOf(cdSig, dataStart);
          const boundary =
            nextLocalIdx !== -1 && nextCdIdx !== -1
              ? Math.min(nextLocalIdx, nextCdIdx)
              : nextLocalIdx !== -1
                ? nextLocalIdx
                : nextCdIdx;
          compressedSize = boundary !== -1 ? boundary - dataStart : buffer.length - dataStart;
        }
      }

      if (
        dataStart >= 0 &&
        compressedSize >= 0 &&
        dataStart + compressedSize <= buffer.length
      ) {
        const extracted = decompressZipData(
          buffer.subarray(dataStart, dataStart + compressedSize),
          compressionMethod
        );
        if (extracted) return extracted;
      }
    }

    if (!hasDataDescriptor) {
      const nextOffset = dataStart + compressedSize;
      offset = nextOffset > offset ? nextOffset : offset + 4;
    } else if (compressedSize > 0 && dataStart + compressedSize <= buffer.length) {
      const afterData = dataStart + compressedSize;
      const hasSig =
        afterData + 4 <= buffer.length && buffer.readUInt32LE(afterData) === 0x08074b50;
      offset = afterData + (hasSig ? 16 : 12);
    } else {
      const nextHeader = buffer.indexOf(localSig, dataStart);
      if (nextHeader === -1) break;
      offset = nextHeader;
    }
  }

  return null;
}

// 解码 Word XML 文本节点中的标准命名实体与十进制/十六进制字符实体。
function decodeXmlEntities(raw: string): string {
  return raw.replace(
    /&(?:(lt)|(gt)|(amp)|(quot)|(apos)|#(\d+)|#x([0-9a-fA-F]+));/g,
    (full, lt, gt, amp, quot, apos, dec, hex) => {
      if (lt) return '<';
      if (gt) return '>';
      if (amp) return '&';
      if (quot) return '"';
      if (apos) return "'";
      const codePoint = dec !== undefined ? parseInt(dec, 10) : parseInt(hex, 16);
      if (
        !Number.isFinite(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return full;
      }
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return full;
      }
    }
  );
}

// 从 Word 段落样式名中解析标题层级；非标题样式返回 null。
function parseHeadingLevel(styleName: string): number | null {
  if (styleName.includes('title')) return 1;
  if (styleName.includes('heading')) {
    const match = styleName.match(/heading\s*(\d+)/);
    if (match) {
      return Math.min(6, Math.max(1, parseInt(match[1], 10)));
    }
    return 2;
  }
  return null;
}

// 直接从 word/document.xml 按段落与标题样式提取文本的回退解析路径。
function parseDocxFallback(buffer: Buffer): ParsedDocument {
  const xmlBuffer = extractZipEntry(buffer, 'word/document.xml');
  if (!xmlBuffer) {
    throw new Error('无效的 DOCX 文件：缺少 word/document.xml');
  }

  const xml = xmlBuffer.toString('utf-8');
  const paragraphRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  const inlineTokenRegex = /<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
  const sections: ParsedSection[] = [];
  const fullTextParts: string[] = [];

  let currentTitle = '正文';
  let currentLevel = 1;
  let currentParagraphs: string[] = [];
  let pMatch: RegExpExecArray | null;

  const flushCurrentSection = () => {
    if (currentParagraphs.length > 0) {
      const content = currentParagraphs.join('\n\n');
      sections.push({
        title: currentTitle,
        level: currentLevel,
        content
      });
      fullTextParts.push(content);
      currentParagraphs = [];
    } else if (currentTitle !== '正文') {
      sections.push({
        title: currentTitle,
        level: currentLevel,
        content: currentTitle
      });
      fullTextParts.push(currentTitle);
    }
  };

  while ((pMatch = paragraphRegex.exec(xml)) !== null) {
    const pXml = pMatch[1];
    const styleMatch = pXml.match(/<w:pStyle[^>]*w:val="([^"]+)"/);
    const styleName = styleMatch ? styleMatch[1].toLowerCase() : '';

    inlineTokenRegex.lastIndex = 0;
    const pieces: string[] = [];
    let tokenMatch: RegExpExecArray | null;
    while ((tokenMatch = inlineTokenRegex.exec(pXml)) !== null) {
      const rawToken = tokenMatch[0];
      if (rawToken.startsWith('<w:tab')) {
        pieces.push('\t');
      } else if (rawToken.startsWith('<w:br')) {
        pieces.push('\n');
      } else if (tokenMatch[1] !== undefined) {
        pieces.push(decodeXmlEntities(tokenMatch[1]));
      }
    }

    const pText = pieces.join('').trim();
    if (!pText) continue;

    const headingLevel = parseHeadingLevel(styleName);
    if (headingLevel !== null) {
      flushCurrentSection();
      currentTitle = pText;
      currentLevel = headingLevel;
    } else {
      currentParagraphs.push(pText);
    }
  }

  flushCurrentSection();

  const text = fullTextParts.join('\n\n');
  return {
    text,
    sections:
      sections.length > 0
        ? sections
        : [{ title: '正文', level: 1, content: text, page: 1 }],
    pageCount: 1,
    needsOcr: false
  };
}
