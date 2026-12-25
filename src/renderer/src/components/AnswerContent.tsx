/** @fileoverview 回答内容安全渲染器，仅以纯文本节点呈现基础 Markdown 语法。 */

import React, { useEffect, useRef, useState } from 'react';

/**
 * 安全复制代码文本到剪贴板；在非 HTTPS 局域网等环境下自动回退至 textarea + execCommand。
 *
 * @param text 待复制的代码文本。
 * @returns 是否复制成功。
 */
async function copyCodeSafe(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 非安全上下文下 Clipboard API 可能被拒绝，回退至兼容复制方案。
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/** 带安全回退与 1.5s 已复制状态反馈的代码块复制按钮。 */
function CodeBlockCopyButton({ source }: { source: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyCodeSafe(source);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, 1500);
  };

  return (
    <button
      type="button"
      title={copied ? '已复制代码' : '复制代码'}
      onClick={() => void handleCopy()}
      className="h-6 px-2 rounded-md hover:bg-fill hover:text-label"
    >
      {copied ? '已复制' : '复制'}
    </button>
  );
}

// 轻量纯文本渲染器：避免模型输出被解析为可执行 HTML，防止 XSS。
function Inline({ text, ghost = false }: { text: string; ghost?: boolean }) {
  return (
    <>
      {text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) =>
        part.startsWith('**') && part.endsWith('**') ? (
          <strong key={i} className={ghost ? 'font-semibold' : 'font-semibold text-label'}>
            {part.slice(2, -2)}
          </strong>
        ) : part.startsWith('`') && part.endsWith('`') ? (
          <code
            key={i}
            className={
              ghost
                ? 'font-mono text-[0.95em]'
                : 'rounded-[5px] bg-fill px-1.5 py-px font-mono text-[0.88em]'
            }
          >
            {part.slice(1, -1)}
          </code>
        ) : (
          part
        )
      )}
    </>
  );
}

function paragraphs(text: string): string[] {
  // 在不删词且不修改原始存储内容的前提下，将过长的历史无分段文本按句拆段以改善可读性。
  if (text.length <= 140) return [text];
  const sentences = text.match(/[^。！？!?]+[。！？!?]*|[。！？!?]+/g) || [text];
  const parts: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (current.length >= 70) {
      parts.push(current);
      current = '';
    }
    current += sentence;
  }
  if (current) parts.push(current);
  return parts;
}

/** 将回答文本解析为安全的块级 React 元素，支持标准卡片与隐身纯文字两种样式变体。 */
export function AnswerContent({
  text,
  variant = 'default',
  monoFont = false
}: {
  text: string;
  variant?: 'default' | 'ghost';
  monoFont?: boolean;
}) {
  const ghost = variant === 'ghost';
  const blocks: React.ReactNode[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const language = line.trim().slice(3);
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      if (i < lines.length) i++;
      const source = code.join('\n');
      if (ghost) {
        blocks.push(
          <pre
            key={blocks.length}
            data-code-block="true"
            className="m-0 p-0 bg-transparent border-0 font-mono text-[1em] leading-[1.48] whitespace-pre-wrap break-words"
          >
            <code>{source}</code>
          </pre>
        );
      } else {
        blocks.push(
          <div
            key={blocks.length}
            data-code-block="true"
            className="min-w-0 rounded-xl bg-code border border-separator overflow-hidden"
          >
            <div className="flex items-center justify-between h-8 pl-3.5 pr-1.5 border-b border-separator text-[11px] font-medium text-label-2">
              <span>{language || '代码'}</span>
              <CodeBlockCopyButton source={source} />
            </div>
            <pre className="overflow-x-auto px-3.5 py-3 font-mono text-[12.5px] leading-6 whitespace-pre select-text">
              <code>{source}</code>
            </pre>
          </div>
        );
      }
      continue;
    }
    const list = line.match(/^\s*(?:[-*+]\s+|\d+[.)、]\s+)/);
    if (list) {
      const items: string[] = [];
      while (i < lines.length && /^\s*(?:[-*+]\s+|\d+[.)、]\s+)/.test(lines[i])) {
        items.push(lines[i++].replace(/^\s*(?:[-*+]\s+|\d+[.)、]\s+)/, ''));
      }
      blocks.push(
        <ul
          key={blocks.length}
          className={ghost ? 'list-disc pl-4 space-y-0.5' : 'list-disc pl-5 space-y-1.5 marker:text-label-3'}
        >
          {items.map((item, j) => (
            <li key={j}>
              <Inline text={item} ghost={ghost} />
            </li>
          ))}
        </ul>
      );
      continue;
    }
    const heading = line.match(/^\s*#{1,6}\s+(.+)/);
    if (heading) {
      blocks.push(
        <p key={blocks.length} className={ghost ? 'font-semibold pt-0.5' : 'font-semibold text-label text-[16px] pt-1'}>
          <Inline text={heading[1]} ghost={ghost} />
        </p>
      );
      i++;
      continue;
    }
    let prose = line.replace(/^>\s?/, '');
    i++;
    while (i < lines.length && lines[i].trim() && !/^\s*(?:```|#{1,6}\s|[-*+]\s|\d+[.)、]\s)/.test(lines[i])) {
      prose += '\n' + lines[i++].replace(/^>\s?/, '');
    }
    if (/^\s*[（(]?中文大意[：:]/.test(prose)) {
      blocks.push(
        <p
          key={blocks.length}
          className={
            ghost
              ? 'pt-1 whitespace-pre-wrap'
              : 'pt-2.5 border-t border-separator/70 text-[13px] leading-relaxed text-label-2 whitespace-pre-wrap'
          }
        >
          <Inline text={prose.trim()} ghost={ghost} />
        </p>
      );
      continue;
    }
    for (const part of paragraphs(prose)) {
      blocks.push(
        <p key={blocks.length} className="whitespace-pre-wrap">
          <Inline text={part} ghost={ghost} />
        </p>
      );
    }
  }

  if (ghost) {
    return (
      <div
        className={`space-y-1.5 leading-[1.48] break-words min-w-0 ${monoFont ? 'font-mono' : 'font-sans'}`}
        data-answer-content
      >
        {blocks}
      </div>
    );
  }

  return (
    <div className="space-y-4 text-[15px] leading-[1.75] text-label font-sans break-words min-w-0" data-answer-content>
      {blocks}
    </div>
  );
}
