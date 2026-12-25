/** @fileoverview 纯文本解析器，支持 UTF-8 / GB18030 / latin1 编码回退与轻量章节切分。 */

/** 文档解析后的单个章节或分页片段。 */
export interface ParsedSection {
  title: string;
  level: number;
  content: string;
  page?: number;
}

/** 各类格式解析器统一返回的文档结构。 */
export interface ParsedDocument {
  text: string;
  sections: ParsedSection[];
  pageCount: number | null;
  needsOcr: boolean;
}

/** 解析纯文本缓冲区，按严格 UTF-8、GB18030、latin1 顺序回退解码并切分章节。 */
export function parseTxt(buffer: Buffer): ParsedDocument {
  let text = '';
  try {
    // 优先使用严格 UTF-8 解码，遇到非法字节序列立即抛出以触发中文编码回退。
    const decoder = new TextDecoder('utf-8', { fatal: true });
    text = decoder.decode(buffer);
  } catch {
    try {
      // 回退到兼容 GBK 的 GB18030，允许替换字符以避免历史文本解码中断。
      const decoder = new TextDecoder('gb18030', { fatal: false });
      text = decoder.decode(buffer);
    } catch {
      // 运行环境不支持 GB18030 时兜底为 latin1，保证仍可产出可读文本。
      text = buffer.toString('latin1');
    }
  }

  // 移除空字节并统一换行符，防止后续切片或正则匹配异常。
  text = text.replace(/\0/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  const lines = text.split('\n');
  const sections: ParsedSection[] = [];
  let currentTitle = '正文';
  let currentContent: string[] = [];

  // 严格匹配中文序号、章回或 Markdown 标题，避免将“1. 延迟降低 40%”“2024.06 实习”等普通列表或数值行误判为章节标题。
  const headingPattern =
    /^(?:[一二三四五六七八九十]+[、.．]\s*\S|（[一二三四五六七八九十]+）\s*\S|第[一二三四五六七八九十0-9]+(?:[章节篇]|部分)(?=$|[\s、.．:：—\-]|[^\da-zA-Z])|#{1,6}\s+\S)/;

  const flushSection = () => {
    const body = currentContent.join('\n').trim();
    if (body.length > 0) {
      sections.push({
        title: currentTitle,
        level: 1,
        content: body
      });
    } else if (currentTitle !== '正文') {
      // 非默认标题下无正文行时，保留标题文本本身，防止标题被后续标题静默覆盖丢弃。
      sections.push({
        title: currentTitle,
        level: 1,
        content: currentTitle
      });
    }
    currentContent = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && trimmed.length < 40 && headingPattern.test(trimmed)) {
      flushSection();
      currentTitle = trimmed;
    } else {
      currentContent.push(line);
    }
  }

  flushSection();

  return {
    text,
    sections: sections.length > 0 ? sections : [{ title: '全文', level: 1, content: text.trim() }],
    pageCount: null,
    needsOcr: false
  };
}
