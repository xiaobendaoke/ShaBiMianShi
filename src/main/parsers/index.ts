/** @fileoverview 文档解析统一入口，按文件扩展名分发到对应格式解析器。 */

import path from 'path';
import { parseTxt, ParsedDocument } from './txtParser';
import { parseMarkdown } from './mdParser';
import { parseDocx } from './docxParser';
import { parsePdf } from './pdfParser';

/** 按文件扩展名解析文档内容；支持 .md / .markdown / .docx / .pdf / .txt，未知扩展名默认按纯文本处理。 */
export async function parseDocument(fileName: string, buffer: Buffer): Promise<ParsedDocument> {
  const ext = path.extname(fileName.trim()).toLowerCase();

  switch (ext) {
    case '.md':
    case '.markdown':
      return parseMarkdown(buffer);
    case '.docx':
      return await parseDocx(buffer);
    case '.pdf':
      return await parsePdf(buffer);
    case '.txt':
    default:
      return parseTxt(buffer);
  }
}

export * from './txtParser';
export * from './mdParser';
export * from './docxParser';
export * from './pdfParser';
