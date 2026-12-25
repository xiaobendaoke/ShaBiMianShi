/** @fileoverview Markdown 文档解析器，支持 UTF-8 / GB18030 解码回退、规范围栏状态机与层级章节构建。 */

import { ParsedDocument, ParsedSection } from './txtParser';

// 解码 Markdown 缓冲区，优先使用严格 UTF-8，遇到非法字节序列时回退到 GB18030。
function decodeMarkdownBuffer(buffer: Buffer): string {
  let decoded = '';
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      decoded = new TextDecoder('gb18030', { fatal: false }).decode(buffer);
    } catch {
      decoded = buffer.toString('latin1');
    }
  }
  return decoded.replace(/\0/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 解析 Markdown 字符串或字节缓冲区，输出带层级路径的章节列表。 */
export function parseMarkdown(contentOrBuffer: string | Buffer): ParsedDocument {
  const text =
    typeof contentOrBuffer === 'string'
      ? contentOrBuffer.replace(/\0/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      : decodeMarkdownBuffer(contentOrBuffer);

  const lines = text.split('\n');
  const sections: ParsedSection[] = [];

  const headingStack: { level: number; title: string }[] = [];
  let currentContent: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceMinLen = 0;
  // 追踪当前栈顶叶子标题是否尚未产出任何正文或子章节，用于防止空章节标题静默丢失。
  let pendingEmptyHeading = false;

  function getCurrentPath(): string {
    return headingStack.map(h => h.title).join(' > ') || '正文';
  }

  function flushSection() {
    if (currentContent.length > 0) {
      const content = currentContent.join('\n').trim();
      if (content.length > 0) {
        sections.push({
          title: getCurrentPath(),
          level: headingStack.length > 0 ? headingStack[headingStack.length - 1].level : 1,
          content
        });
        pendingEmptyHeading = false;
      }
      currentContent = [];
    }
  }

  function flushPendingEmptyHeading() {
    if (pendingEmptyHeading && headingStack.length > 0) {
      const currentTitle = getCurrentPath();
      sections.push({
        title: currentTitle,
        level: headingStack[headingStack.length - 1].level || 1,
        content: currentTitle
      });
      pendingEmptyHeading = false;
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // 围栏代码块状态机：按开启字符（` 或 ~）与最小长度严格匹配闭合围栏，并忽略同行闭合的内联代码。
    if (fenceChar === null) {
      const openFence = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
      if (openFence) {
        const marker = openFence[1];
        const rest = openFence[2];
        const isInlineBacktick = marker[0] === '`' && rest.includes('`');
        const isInlineTilde =
          marker[0] === '~' &&
          rest.trim().length > 0 &&
          new RegExp(`~{${marker.length},}\\s*$`).test(rest.trim());
        if (!isInlineBacktick && !isInlineTilde) {
          fenceChar = marker[0] as '`' | '~';
          fenceMinLen = marker.length;
          currentContent.push(line);
          continue;
        }
      }
    } else {
      const closeFence = trimmed.match(/^(`{3,}|~{3,})\s*$/);
      if (
        closeFence &&
        closeFence[1][0] === fenceChar &&
        closeFence[1].length >= fenceMinLen
      ) {
        fenceChar = null;
        fenceMinLen = 0;
      }
      currentContent.push(line);
      continue;
    }

    const headerMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headerMatch) {
      flushSection();
      const rawLevel = headerMatch[1].length;
      const title = headerMatch[2]
        .trim()
        .replace(
          /[\u2e80-\u2fdf\uf900-\ufaff\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/g,
          ch => ch.normalize('NFKC')
        );
      const isNumberedTop =
        rawLevel === 1 &&
        /^(?:[一二三四五六七八九十\d]+[、.．\s]|第[一二三四五六七八九十\d]+[章节部分]|目录$)/.test(
          title
        );
      // 将文档根 H1 标题锚定在层级 0，确保后续 `# 一、...` 等章节能保留所属项目上下文。
      const level =
        rawLevel === 1 && headingStack.length === 0 && !isNumberedTop ? 0 : rawLevel;

      // 若即将弹出尚未产出任何正文与子章节的叶子标题，先保留该标题文本以免丢失。
      if (
        pendingEmptyHeading &&
        headingStack.length > 0 &&
        headingStack[headingStack.length - 1].level >= level
      ) {
        flushPendingEmptyHeading();
      }

      // 弹出同级及更深层级的栈顶标题，保持路径与当前标题层级一致。
      while (
        headingStack.length > 0 &&
        headingStack[headingStack.length - 1].level >= level
      ) {
        headingStack.pop();
      }
      headingStack.push({ level, title });
      pendingEmptyHeading = true;
      continue;
    }

    currentContent.push(line);
  }

  flushSection();
  flushPendingEmptyHeading();

  return {
    text,
    sections:
      sections.length > 0 ? sections : [{ title: '全文', level: 1, content: text.trim() }],
    pageCount: null,
    needsOcr: false
  };
}
