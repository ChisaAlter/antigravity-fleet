import React, { useEffect, useRef, useState } from 'react';
import { bridge } from '../bridge';
import {
  AgentEmbedWidget,
  GenerativeHtmlWidget,
  GenerativeUiBlock,
} from './GenerativeUI';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconCopy,
  IconInfo,
  IconSparkles,
} from './Icons';

interface MarkdownProps {
  text: string;
}

function parseFileUriDisplay(uri: string, rawLabel: string): { display: string; fullPath: string } {
  const cleanLabel = rawLabel.replace(/^`|`$/g, '').trim();
  const hashIdx = uri.indexOf('#');
  const hashPart = hashIdx >= 0 ? uri.slice(hashIdx + 1) : '';
  const withoutScheme = (hashIdx >= 0 ? uri.slice(0, hashIdx) : uri).replace(/^file:\/\//i, '');
  let decodedPath = withoutScheme;
  try {
    decodedPath = decodeURIComponent(withoutScheme);
  } catch {
    // keep raw if malformed percent encoding
  }
  const fullPath = /^\/[A-Za-z]:/.test(decodedPath)
    ? decodedPath.slice(1).replace(/\//g, '\\')
    : /^[A-Za-z]:/.test(decodedPath)
      ? decodedPath.replace(/\//g, '\\')
      : decodedPath;
  const baseName = fullPath.split(/[\\/]/).filter(Boolean).pop() || fullPath;

  const lineMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(hashPart);
  const lineSuffix = lineMatch ? (lineMatch[2] ? `:${lineMatch[1]}-${lineMatch[2]}` : `:${lineMatch[1]}`) : '';

  const isBareUrlOrLongPath =
    !cleanLabel ||
    /^file:\/\//i.test(cleanLabel) ||
    /[\\/]/.test(cleanLabel) ||
    cleanLabel.length > 48;

  const display = isBareUrlOrLongPath ? `${baseName}${lineSuffix}` : cleanLabel;
  return { display, fullPath: `${fullPath}${lineSuffix}` };
}

const FileLinkPill: React.FC<{ uri: string; label: string; fullPath: string }> = ({
  uri,
  label,
  fullPath,
}) => {
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleClick = (e: React.MouseEvent) => {
    e.preventDefault();
    void bridge.openFileInHost(uri).then((outcome) => {
      if (outcome === 'copied' || outcome === 'failed') {
        setFeedback(outcome);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          setFeedback(null);
          timerRef.current = null;
        }, 1400);
      }
    });
  };

  return (
    <a
      className="md-file-link"
      href={uri}
      title={`${fullPath}（点击打开或复制路径）`}
      onClick={handleClick}
    >
      <span className="md-file-link-name">{label}</span>
      {feedback === 'copied' && <span className="md-file-link-copied">✓ 已复制</span>}
      {feedback === 'failed' && <span className="md-file-link-copied">复制失败</span>}
    </a>
  );
};

interface ParsedMarkdownLink {
  label: string;
  url: string;
  endIndex: number;
}

const ALLOWED_LINK_SCHEME_RE = /^(?:https?:\/\/|file:\/\/\/|customization:\/\/)/i;

function parseMarkdownLinkAt(line: string, startIndex: number): ParsedMarkdownLink | null {
  if (line[startIndex] !== '[') return null;

  // Find closing ']' allowing inline code spans inside label
  let i = startIndex + 1;
  let inCode = false;
  let labelEnd = -1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      i++;
      continue;
    }
    if (!inCode && ch === ']') {
      labelEnd = i;
      break;
    }
    i++;
  }
  if (labelEnd < 0 || line[labelEnd + 1] !== '(') return null;

  const label = line.slice(startIndex + 1, labelEnd);
  if (!label) return null;

  let pos = labelEnd + 2;
  let url = '';
  let endIndex = -1;

  if (line[pos] === '<') {
    const closeAngle = line.indexOf('>', pos + 1);
    if (closeAngle >= 0 && line[closeAngle + 1] === ')') {
      url = line.slice(pos + 1, closeAngle).trim();
      endIndex = closeAngle + 2;
    }
  }

  if (endIndex < 0) {
    let parenDepth = 1;
    const urlStart = pos;
    while (pos < line.length) {
      const ch = line[pos];
      if (ch === '\\' && pos + 1 < line.length) {
        pos += 2;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
      } else if (ch === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          url = line.slice(urlStart, pos).trim();
          endIndex = pos + 1;
          break;
        }
      }
      pos++;
    }
  }

  if (endIndex < 0 || !url || !ALLOWED_LINK_SCHEME_RE.test(url)) return null;
  // Disallow unencoded whitespace in http(s)/customization links, allow spaces in file:/// paths
  if (!/^file:\/\/\//i.test(url) && /\s/.test(url)) return null;

  return { label, url, endIndex };
}

function renderLinkNode(
  url: string,
  rawLabel: string,
  keyPrefix: string,
  idx: number,
): React.ReactNode {
  const cleanLabel = rawLabel.replace(/^`|`$/g, '');
  if (/^file:\/\/\//i.test(url)) {
    const { display, fullPath } = parseFileUriDisplay(url, rawLabel);
    return <FileLinkPill key={`${keyPrefix}-f-${idx}`} uri={url} label={display} fullPath={fullPath} />;
  }
  if (/^customization:\/\//i.test(url)) {
    return (
      <span key={`${keyPrefix}-cust-${idx}`} className="md-file-link" title={url}>
        <span className="md-file-link-name">{cleanLabel || url}</span>
      </span>
    );
  }
  return (
    <a
      key={`${keyPrefix}-a-${idx}`}
      className="md-link"
      href={url}
      onClick={(e) => {
        e.preventDefault();
        void bridge.openExternalLink(url);
      }}
    >
      {cleanLabel}
    </a>
  );
}

function trimBalancedBareUrl(rawUrl: string): string {
  let url = rawUrl;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      let opens = 0;
      let closes = 0;
      for (const ch of url) {
        if (ch === '(') opens++;
        else if (ch === ')') closes++;
      }
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function findInlineMathEnd(line: string, startIndex: number): { endIndex: number; isDisplay: boolean } | null {
  if (line[startIndex] !== '$') return null;
  if (startIndex > 0 && line[startIndex - 1] === '\\') return null;

  if (line[startIndex + 1] === '$') {
    const closeIdx = line.indexOf('$$', startIndex + 2);
    if (closeIdx > startIndex + 2) {
      return { endIndex: closeIdx + 2, isDisplay: true };
    }
    return null;
  }

  const nextCh = line[startIndex + 1];
  if (!nextCh || /\s/.test(nextCh)) return null;
  for (let i = startIndex + 1; i < line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i++;
      continue;
    }
    if (line[i] === '$' && i > startIndex + 1) {
      const prevCh = line[i - 1];
      const afterCh = line[i + 1];
      if (!/\s/.test(prevCh) && (!afterCh || !/\d/.test(afterCh))) {
        return { endIndex: i + 1, isDisplay: false };
      }
    }
  }
  return null;
}

function findInlineCodeSpanEnd(line: string, startIndex: number): {
  tickLen: number;
  content: string;
  endIndex: number;
} | null {
  if (line[startIndex] !== '`') return null;
  let tickLen = 0;
  while (startIndex + tickLen < line.length && line[startIndex + tickLen] === '`') {
    tickLen++;
  }
  let scan = startIndex + tickLen;
  while (scan < line.length) {
    if (line[scan] === '`') {
      let runLen = 0;
      while (scan + runLen < line.length && line[scan + runLen] === '`') {
        runLen++;
      }
      if (runLen === tickLen) {
        let content = line.slice(startIndex + tickLen, scan);
        if (
          content.length >= 2 &&
          content.startsWith(' ') &&
          content.endsWith(' ') &&
          /[^ ]/.test(content)
        ) {
          content = content.slice(1, -1);
        }
        return {
          tickLen,
          content,
          endIndex: scan + runLen,
        };
      }
      scan += runLen;
      continue;
    }
    scan++;
  }
  return null;
}

function renderInline(line: string, keyPrefix: string, depth = 0): React.ReactNode[] {
  if (!line) return [];
  const tokens: React.ReactNode[] = [];
  let plainStart = 0;
  let pos = 0;
  let idx = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push(line.slice(plainStart, end));
    }
  };

  while (pos < line.length) {
    const ch = line[pos];

    // 1. Inline code (`...` or ``...`` / multi-backtick CommonMark code spans)
    if (ch === '`') {
      const codeSpan = findInlineCodeSpanEnd(line, pos);
      if (codeSpan) {
        flushPlain(pos);
        tokens.push(
          <code key={`${keyPrefix}-c-${idx++}`} className="inline-code">
            {codeSpan.content}
          </code>,
        );
        pos = codeSpan.endIndex;
        plainStart = pos;
        continue;
      }
      // Unclosed backtick run: skip entire run as plain text
      let runLen = 0;
      while (pos + runLen < line.length && line[pos + runLen] === '`') {
        runLen++;
      }
      pos += runLen;
      continue;
    }

    // 2. Inline math ($...$ or $$...$$) — protects * inside math from italic parsing
    if (ch === '$') {
      const mathMatch = findInlineMathEnd(line, pos);
      if (mathMatch) {
        flushPlain(pos);
        tokens.push(
          <span key={`${keyPrefix}-m-${idx++}`} className="md-math">
            {line.slice(pos, mathMatch.endIndex)}
          </span>,
        );
        pos = mathMatch.endIndex;
        plainStart = pos;
        continue;
      }
    }

    // 3. Markdown link [label](url) with balanced parentheses
    if (ch === '[') {
      const parsedLink = parseMarkdownLinkAt(line, pos);
      if (parsedLink) {
        flushPlain(pos);
        tokens.push(renderLinkNode(parsedLink.url, parsedLink.label, keyPrefix, idx++));
        pos = parsedLink.endIndex;
        plainStart = pos;
        continue;
      }
    }

    // 4. Bare http(s):// link
    if (
      (ch === 'h' || ch === 'H') &&
      (line.startsWith('https://', pos) || line.startsWith('http://', pos)) &&
      (pos === 0 || /[\s([\u4e00-\u9fff>]/.test(line[pos - 1]))
    ) {
      const rest = line.slice(pos);
      const rawMatch = /^https?:\/\/[^\s<>"]+/.exec(rest);
      if (rawMatch) {
        const cleanUrl = trimBalancedBareUrl(rawMatch[0]);
        if (cleanUrl.length > 8) {
          flushPlain(pos);
          tokens.push(renderLinkNode(cleanUrl, cleanUrl, keyPrefix, idx++));
          pos += cleanUrl.length;
          plainStart = pos;
          continue;
        }
      }
    }

    // 5. Bold (**...**)
    if (ch === '*' && line[pos + 1] === '*') {
      const closeBold = line.indexOf('**', pos + 2);
      if (closeBold > pos + 2) {
        flushPlain(pos);
        const inner = line.slice(pos + 2, closeBold);
        tokens.push(
          <strong key={`${keyPrefix}-b-${idx++}`}>
            {depth < 3 ? renderInline(inner, `${keyPrefix}-bi-${idx}`, depth + 1) : inner}
          </strong>,
        );
        pos = closeBold + 2;
        plainStart = pos;
        continue;
      }
    }

    // 6. Strikethrough (~~...~~)
    if (ch === '~' && line[pos + 1] === '~') {
      const closeStrike = line.indexOf('~~', pos + 2);
      if (closeStrike > pos + 2) {
        flushPlain(pos);
        const inner = line.slice(pos + 2, closeStrike);
        tokens.push(
          <del key={`${keyPrefix}-s-${idx++}`}>
            {depth < 3 ? renderInline(inner, `${keyPrefix}-si-${idx}`, depth + 1) : inner}
          </del>,
        );
        pos = closeStrike + 2;
        plainStart = pos;
        continue;
      }
    }

    // 7. Italic (*...*)
    if (ch === '*' && line[pos + 1] !== '*') {
      let closeItalic = -1;
      for (let scan = pos + 1; scan < line.length; scan++) {
        if (line[scan] === '`') {
          const codeSpan = findInlineCodeSpanEnd(line, scan);
          if (codeSpan) {
            scan = codeSpan.endIndex - 1;
            continue;
          }
        }
        if (line[scan] === '$' && findInlineMathEnd(line, scan)) {
          const m = findInlineMathEnd(line, scan)!;
          scan = m.endIndex - 1;
          continue;
        }
        if (line[scan] === '*' && line[scan + 1] !== '*' && line[scan - 1] !== '*') {
          closeItalic = scan;
          break;
        }
      }
      if (closeItalic > pos + 1) {
        flushPlain(pos);
        const inner = line.slice(pos + 1, closeItalic);
        tokens.push(
          <em key={`${keyPrefix}-i-${idx++}`}>
            {depth < 3 ? renderInline(inner, `${keyPrefix}-ii-${idx}`, depth + 1) : inner}
          </em>,
        );
        pos = closeItalic + 1;
        plainStart = pos;
        continue;
      }
    }

    pos++;
  }

  flushPlain(line.length);
  return tokens;
}

interface ParsedListItem {
  indent: number;
  ordered: boolean;
  text: string;
  checked?: boolean;
}

interface ListFrame {
  indent: number;
  ordered: boolean;
  items: Array<{ key: string; text: string; checked?: boolean; subLists: React.ReactNode[] }>;
}

const TASK_ITEM_RE = /^\[([ xX])\]\s+(.*)$/;

function renderListItems(items: ParsedListItem[], keyPrefix: string): React.ReactNode[] {
  if (items.length === 0) return [];
  const rootNodes: React.ReactNode[] = [];
  let frameSeq = 0;

  const finalizeFrame = (frame: ListFrame): React.ReactNode => {
    const Tag = frame.ordered ? 'ol' : 'ul';
    const hasTaskItems = !frame.ordered && frame.items.some((entry) => entry.checked !== undefined);
    return (
      <Tag key={`${keyPrefix}-${frameSeq++}`} className={hasTaskItems ? 'md-task-list' : undefined}>
        {frame.items.map((entry) =>
          entry.checked !== undefined ? (
            <li key={entry.key} className={`md-task-item ${entry.checked ? 'checked' : ''}`}>
              <span
                className={`md-task-checkbox ${entry.checked ? 'checked' : ''}`}
                role="checkbox"
                aria-checked={entry.checked}
                aria-label={entry.checked ? '已完成' : '未完成'}
              >
                {entry.checked ? <IconCheck size={10} /> : null}
              </span>
              <span className="md-task-content">
                <span className={`md-task-text ${entry.checked ? 'checked' : ''}`}>
                  {renderInline(entry.text, entry.key)}
                </span>
                {entry.subLists}
              </span>
            </li>
          ) : (
            <li key={entry.key}>
              {renderInline(entry.text, entry.key)}
              {entry.subLists}
            </li>
          ),
        )}
      </Tag>
    );
  };

  const stack: ListFrame[] = [
    { indent: items[0].indent, ordered: items[0].ordered, items: [] },
  ];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemKey = `${keyPrefix}-li-${i}`;

    // Backtrack up the stack when indentation decreases
    while (stack.length > 1 && item.indent < stack[stack.length - 1].indent) {
      const popped = stack.pop()!;
      const node = finalizeFrame(popped);
      const parentItems = stack[stack.length - 1].items;
      if (parentItems.length > 0) {
        parentItems[parentItems.length - 1].subLists.push(node);
      } else {
        rootNodes.push(node);
      }
    }

    let top = stack[stack.length - 1];

    // If first item was indented more than a later sibling, normalize root indent
    if (stack.length === 1 && item.indent < top.indent) {
      top.indent = item.indent;
    }

    if (item.indent > top.indent && top.items.length > 0) {
      const childFrame: ListFrame = {
        indent: item.indent,
        ordered: item.ordered,
        items: [{ key: itemKey, text: item.text, checked: item.checked, subLists: [] }],
      };
      stack.push(childFrame);
      continue;
    }

    if (item.ordered !== top.ordered) {
      const popped = stack.pop()!;
      const node = finalizeFrame(popped);
      if (stack.length > 0) {
        const parentItems = stack[stack.length - 1].items;
        if (parentItems.length > 0) {
          parentItems[parentItems.length - 1].subLists.push(node);
        } else {
          rootNodes.push(node);
        }
      } else {
        rootNodes.push(node);
      }
      top = {
        indent: item.indent,
        ordered: item.ordered,
        items: [{ key: itemKey, text: item.text, checked: item.checked, subLists: [] }],
      };
      stack.push(top);
      continue;
    }

    top.items.push({ key: itemKey, text: item.text, checked: item.checked, subLists: [] });
  }

  while (stack.length > 1) {
    const popped = stack.pop()!;
    const node = finalizeFrame(popped);
    const parentItems = stack[stack.length - 1].items;
    if (parentItems.length > 0) {
      parentItems[parentItems.length - 1].subLists.push(node);
    } else {
      rootNodes.push(node);
    }
  }
  if (stack.length === 1 && stack[0].items.length > 0) {
    rootNodes.push(finalizeFrame(stack[0]));
  }

  return rootNodes;
}

const LONG_CODE_LINE_THRESHOLD = 24;
const COLLAPSED_PREVIEW_LINES = 12;

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const codeLines = code.split('\n');
  const lineCount = codeLines.length;
  const isCollapsible = lineCount > LONG_CODE_LINE_THRESHOLD;
  const displayCode =
    isCollapsible && !expanded
      ? codeLines.slice(0, COLLAPSED_PREVIEW_LINES).join('\n')
      : code;
  const normalizedLang = (lang || 'text').trim().toLowerCase() || 'text';

  const markCopied = () => {
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1500);
  };

  const copy = () => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(code)
        .then(markCopied)
        .catch(() => {
          fallbackCopyText(code) && markCopied();
        });
    } else {
      fallbackCopyText(code) && markCopied();
    }
  };

  return (
    <div
      className={`md-code-block capy-code-card ${wrapLines ? 'capy-code-wrap-active' : ''} ${isCollapsible ? `md-code-collapsible ${expanded ? 'expanded' : 'collapsed'}` : ''}`}
    >
      <div className="md-code-head capy-code-header">
        <span className="md-code-lang">
          {normalizedLang}
          {isCollapsible ? ` · ${lineCount} 行` : ''}
        </span>
        <div className="md-code-actions">
          {isCollapsible && (
            <button
              type="button"
              className="md-code-toggle-btn"
              onClick={() => setExpanded((v) => !v)}
              title={expanded ? '收起代码' : `展开全部 ${lineCount} 行`}
            >
              {expanded ? <IconChevDown size={12} /> : <IconChevRight size={12} />}
              <span>{expanded ? '收起' : `展开 (${lineCount} 行)`}</span>
            </button>
          )}
          <button
            type="button"
            className={`md-code-toggle-btn capy-code-wrap-btn ${wrapLines ? 'active capy-code-wrap-active' : ''}`}
            onClick={() => setWrapLines((v) => !v)}
            aria-pressed={wrapLines}
            title={wrapLines ? '取消自动换行' : '切换自动换行'}
            aria-label={wrapLines ? '取消自动换行' : '切换自动换行'}
          >
            <svg
              width={12}
              height={12}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M3 6h18" />
              <path d="M3 12h14a3 3 0 1 1 0 6h-4" />
              <path d="M15 15l-3 3 3 3" />
              <path d="M3 18h6" />
            </svg>
          </button>
          <button
            type="button"
            className={`md-code-copy-btn ${copied ? 'copied' : ''}`}
            onClick={copy}
            title={copied ? '已复制代码' : '复制代码'}
            aria-label={copied ? '已复制代码' : '复制代码'}
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
          </button>
        </div>
      </div>
      <pre
        className={`md-code-pre capy-code-body ${wrapLines ? 'capy-code-wrap-active' : ''}`}
        style={
          wrapLines
            ? { whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere' }
            : undefined
        }
      >
        <code>{displayCode}</code>
      </pre>
      {isCollapsible && !expanded && (
        <button
          type="button"
          className="md-code-expand-bar"
          onClick={() => setExpanded(true)}
        >
          <span>还有 {lineCount - COLLAPSED_PREVIEW_LINES} 行代码 · 点击展开</span>
        </button>
      )}
    </div>
  );
};

function fallbackCopyText(text: string): boolean {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

const HEADING_LINE_RE = /^(#{1,6})\s+(.*)$/;
const LIST_LINE_RE = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;
const HR_LINE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const AGENT_EMBED_LINE_RE =
  /^\s*<agent-embed\b[^>]*\bsrc=(?:"([^"]+)"|'([^']+)')[^>]*>(?:\s*<\/agent-embed>)?\s*$/i;
const ALERT_FIRST_LINE_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i;

type AlertVariant = 'note' | 'tip' | 'important' | 'warning' | 'caution';

const ALERT_LABELS: Record<AlertVariant, string> = {
  note: '说明',
  tip: '提示',
  important: '重要',
  warning: '注意',
  caution: '警告',
};

function matchAgentEmbedLine(line: string): string | null {
  const m = AGENT_EMBED_LINE_RE.exec(line);
  if (!m) return null;
  const src = (m[1] ?? m[2] ?? '').trim();
  return src || null;
}

function splitParagraphLines(rawLines: string[]): string[][] {
  const paras: string[][] = [];
  let cur: string[] = [];
  for (const l of rawLines) {
    if (!l.trim()) {
      if (cur.length > 0) {
        paras.push(cur);
        cur = [];
      }
    } else {
      cur.push(l);
    }
  }
  if (cur.length > 0) paras.push(cur);
  return paras;
}

interface FenceOpen {
  char: '`' | '~';
  length: number;
  lang: string;
}

function matchFenceOpen(line: string): FenceOpen | null {
  const m = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const fence = m[1];
  const char = fence[0] as '`' | '~';
  const info = m[2];
  if (char === '`' && info.includes('`')) return null;
  return { char, length: fence.length, lang: info.trim() };
}

function isFenceClose(line: string, open: FenceOpen): boolean {
  const m = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) return false;
  return m[1][0] === open.char && m[1].length >= open.length;
}

function parseTableRow(row: string): string[] {
  let s = row.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  if (!lines[idx].includes('|') || !lines[idx + 1].includes('|')) return false;
  const sepCells = parseTableRow(lines[idx + 1]);
  return sepCells.length > 0 && sepCells.every((c) => /^:?-{1,}:?$/.test(c));
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line || line.trim() === '') return true;
  return (
    matchFenceOpen(line) !== null ||
    matchAgentEmbedLine(line) !== null ||
    HR_LINE_RE.test(line) ||
    HEADING_LINE_RE.test(line) ||
    line.startsWith('>') ||
    LIST_LINE_RE.test(line) ||
    isTableStart(lines, idx)
  );
}

const MarkdownInner: React.FC<MarkdownProps> = ({ text }) => {
  if (!text) return null;

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const nodes: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const prevI = i;
    const line = lines[i];

    // Fenced code block (supports ``` and ~~~ with arbitrary fence length >= 3)
    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i], fenceOpen)) {
        codeLines.push(lines[i]);
        i++;
      }
      const isClosed = i < lines.length;
      if (isClosed) i++;
      const langLower = fenceOpen.lang.split(/\s+/)[0]?.toLowerCase() ?? '';
      const rawBody = codeLines.join('\n');
      if (langLower === 'ui' || langLower === 'genui') {
        nodes.push(
          <GenerativeUiBlock
            key={`blk-${blockKey++}`}
            raw={rawBody}
            isClosed={isClosed}
            lang={langLower}
            renderMarkdown={(md) => <Markdown text={md} />}
          />,
        );
      } else if (
        langLower === 'widget' ||
        langLower === 'html-widget' ||
        langLower === 'ui-html'
      ) {
        nodes.push(
          <GenerativeHtmlWidget
            key={`blk-${blockKey++}`}
            html={rawBody}
            isClosed={isClosed}
            lang={langLower}
          />,
        );
      } else {
        nodes.push(<CodeBlock key={`blk-${blockKey++}`} lang={fenceOpen.lang} code={rawBody} />);
      }
      continue;
    }

    // Standalone <agent-embed src="..."></agent-embed>
    const embedSrc = matchAgentEmbedLine(line);
    if (embedSrc) {
      nodes.push(<AgentEmbedWidget key={`blk-${blockKey++}`} src={embedSrc} />);
      i++;
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (HR_LINE_RE.test(line)) {
      nodes.push(<hr key={`blk-${blockKey++}`} className="md-hr" />);
      i++;
      continue;
    }

    // Headings h1-h6 (matches both "### Title" and incomplete streaming "### ")
    const headingMatch = HEADING_LINE_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const bodyText = headingMatch[2].trim();
      if (bodyText) {
        const content = renderInline(bodyText, `h-${blockKey}`);
        const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
        nodes.push(<Tag key={`blk-${blockKey++}`}>{content}</Tag>);
      }
      i++;
      continue;
    }

    // Blockquote & GitHub Alerts ([!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION])
    if (line.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const firstAlertMatch =
        quoteLines.length > 0 ? ALERT_FIRST_LINE_RE.exec(quoteLines[0].trim()) : null;
      if (firstAlertMatch) {
        const alertType = firstAlertMatch[1].toLowerCase() as AlertVariant;
        const firstRest = firstAlertMatch[2].trim();
        const rawBodyLines = [
          ...(firstRest ? [firstRest] : []),
          ...quoteLines.slice(1),
        ];
        const paragraphs = splitParagraphLines(rawBodyLines);
        const curKey = blockKey++;
        const alertIcon =
          alertType === 'warning' || alertType === 'caution' ? (
            <IconAlertTriangle size={14} />
          ) : alertType === 'tip' ? (
            <IconSparkles size={14} />
          ) : (
            <IconInfo size={14} />
          );
        nodes.push(
          <div key={`blk-${curKey}`} className={`md-alert md-alert-${alertType}`}>
            <div className="md-alert-title">
              {alertIcon}
              <span>{ALERT_LABELS[alertType]}</span>
            </div>
            {paragraphs.length > 0 && (
              <div className="md-alert-body">
                {paragraphs.map((para, pi) => (
                  <p key={pi}>
                    {para.map((pl, li) => (
                      <React.Fragment key={li}>
                        {li > 0 && <br />}
                        {renderInline(pl, `qa-${curKey}-${pi}-${li}`)}
                      </React.Fragment>
                    ))}
                  </p>
                ))}
              </div>
            )}
          </div>,
        );
      } else {
        const curKey = blockKey++;
        const paragraphs = splitParagraphLines(quoteLines);
        nodes.push(
          <blockquote key={`blk-${curKey}`}>
            {paragraphs.map((para, pi) => (
              <p key={pi}>
                {para.map((pl, li) => (
                  <React.Fragment key={li}>
                    {li > 0 && <br />}
                    {renderInline(pl, `q-${curKey}-${pi}-${li}`)}
                  </React.Fragment>
                ))}
              </p>
            ))}
          </blockquote>,
        );
      }
      continue;
    }

    // Unordered or Ordered List (with stack-based nesting, backtracking & GFM task checkboxes)
    if (LIST_LINE_RE.test(line)) {
      const items: ParsedListItem[] = [];
      while (i < lines.length) {
        const m = LIST_LINE_RE.exec(lines[i]);
        if (!m) break;
        const ordered = /^\d+\.$/.test(m[2]);
        let itemText = m[3];
        let checked: boolean | undefined;
        if (!ordered) {
          const taskMatch = TASK_ITEM_RE.exec(itemText);
          if (taskMatch) {
            checked = taskMatch[1].toLowerCase() === 'x';
            itemText = taskMatch[2];
          }
        }
        items.push({
          indent: m[1].replace(/\t/g, '  ').length,
          ordered,
          text: itemText,
          ...(checked !== undefined ? { checked } : {}),
        });
        i++;
      }
      nodes.push(...renderListItems(items, `lst-${blockKey++}`));
      continue;
    }

    // Markdown table (wrapped in .md-table-scroll)
    if (isTableStart(lines, i)) {
      const headers = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(parseTableRow(lines[i]));
        i++;
      }
      const colCount = Math.max(headers.length, ...rows.map((r) => r.length));
      const colIndexes = Array.from({ length: colCount }, (_, ci) => ci);
      const curKey = blockKey++;
      nodes.push(
        <div key={`blk-${curKey}`} className="md-table-scroll">
          <table className="md-table">
            <thead>
              <tr>
                {colIndexes.map((hi) => (
                  <th key={hi}>{renderInline(headers[hi] ?? '', `th-${curKey}-${hi}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {colIndexes.map((ci) => (
                    <td key={ci}>{renderInline(r[ci] ?? '', `td-${curKey}-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Paragraph (uses identical isBlockStarter guard so index ALWAYS advances)
    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length > 0) {
      nodes.push(
        <p key={`blk-${blockKey++}`}>
          {paraLines.map((pl, pi) => (
            <React.Fragment key={pi}>
              {pi > 0 && <br />}
              {renderInline(pl, `p-${blockKey}-${pi}`)}
            </React.Fragment>
          ))}
        </p>,
      );
    }

    if (i <= prevI) {
      i = prevI + 1;
    }
  }

  return <div className="md-body">{nodes}</div>;
};

export const Markdown = React.memo(MarkdownInner);
