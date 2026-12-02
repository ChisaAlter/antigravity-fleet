/// <reference types="react-syntax-highlighter" />
import React, { useEffect, useMemo, useRef, useState } from 'react';
import PrismLight from 'react-syntax-highlighter/dist/esm/prism-light';
import oneDark from 'react-syntax-highlighter/dist/esm/styles/prism/one-dark';
import oneLight from 'react-syntax-highlighter/dist/esm/styles/prism/one-light';
import bash from 'react-syntax-highlighter/dist/esm/languages/prism/bash';
import css from 'react-syntax-highlighter/dist/esm/languages/prism/css';
import diff from 'react-syntax-highlighter/dist/esm/languages/prism/diff';
import go from 'react-syntax-highlighter/dist/esm/languages/prism/go';
import javascript from 'react-syntax-highlighter/dist/esm/languages/prism/javascript';
import json from 'react-syntax-highlighter/dist/esm/languages/prism/json';
import jsx from 'react-syntax-highlighter/dist/esm/languages/prism/jsx';
import markdown from 'react-syntax-highlighter/dist/esm/languages/prism/markdown';
import markup from 'react-syntax-highlighter/dist/esm/languages/prism/markup';
import powershell from 'react-syntax-highlighter/dist/esm/languages/prism/powershell';
import python from 'react-syntax-highlighter/dist/esm/languages/prism/python';
import rust from 'react-syntax-highlighter/dist/esm/languages/prism/rust';
import sql from 'react-syntax-highlighter/dist/esm/languages/prism/sql';
import tsx from 'react-syntax-highlighter/dist/esm/languages/prism/tsx';
import typescript from 'react-syntax-highlighter/dist/esm/languages/prism/typescript';
import yaml from 'react-syntax-highlighter/dist/esm/languages/prism/yaml';
import { IconCheck, IconChevDown, IconChevRight, IconCopy } from '../Icons';

const REGISTERED_LANGUAGES = new Set<string>([
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'go',
  'python',
  'rust',
  'json',
  'yaml',
  'bash',
  'powershell',
  'sql',
  'css',
  'markup',
  'diff',
  'markdown',
]);

let languagesRegistered = false;
function ensurePrismLanguagesRegistered(): void {
  if (languagesRegistered) return;
  languagesRegistered = true;
  PrismLight.registerLanguage('typescript', typescript);
  PrismLight.registerLanguage('tsx', tsx);
  PrismLight.registerLanguage('javascript', javascript);
  PrismLight.registerLanguage('jsx', jsx);
  PrismLight.registerLanguage('go', go);
  PrismLight.registerLanguage('python', python);
  PrismLight.registerLanguage('rust', rust);
  PrismLight.registerLanguage('json', json);
  PrismLight.registerLanguage('yaml', yaml);
  PrismLight.registerLanguage('bash', bash);
  PrismLight.registerLanguage('powershell', powershell);
  PrismLight.registerLanguage('sql', sql);
  PrismLight.registerLanguage('css', css);
  PrismLight.registerLanguage('markup', markup);
  PrismLight.registerLanguage('diff', diff);
  PrismLight.registerLanguage('markdown', markdown);
}

ensurePrismLanguagesRegistered();

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  python3: 'python',
  rs: 'rust',
  golang: 'go',
  yml: 'yaml',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  ps1: 'powershell',
  pwsh: 'powershell',
  posh: 'powershell',
  html: 'markup',
  htm: 'markup',
  xml: 'markup',
  svg: 'markup',
  xhtml: 'markup',
  md: 'markdown',
  mdx: 'markdown',
  patch: 'diff',
  jsonc: 'json',
  json5: 'json',
  scss: 'css',
  less: 'css',
  postgres: 'sql',
  postgresql: 'sql',
  mysql: 'sql',
  sqlite: 'sql',
};

const LONG_CODE_LINE_THRESHOLD = 24;
const COLLAPSED_PREVIEW_LINES = 12;

function readDocumentIsDark(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.documentElement;
  return el.getAttribute('data-theme') === 'dark' || el.classList.contains('dark');
}

function useDocumentDarkMode(): boolean {
  const [isDark, setIsDark] = useState<boolean>(() => readDocumentIsDark());

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setIsDark(readDocumentIsDark());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
    return () => observer.disconnect();
  }, []);

  return isDark;
}

function copyCodeText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopy(text));
  }
  return Promise.resolve(fallbackCopy(text));
}

function fallbackCopy(text: string): boolean {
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

export interface CodeHighlightBlockProps {
  lang: string;
  code: string;
  defaultLineNumbers?: boolean;
}

const CodeHighlightBlock: React.FC<CodeHighlightBlockProps> = ({
  lang,
  code,
  defaultLineNumbers = false,
}) => {
  const isDark = useDocumentDarkMode();
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const [showLineNumbers, setShowLineNumbers] = useState(defaultLineNumbers);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const codeLines = useMemo(() => code.split('\n'), [code]);
  const lineCount = codeLines.length;
  const isCollapsible = lineCount > LONG_CODE_LINE_THRESHOLD;
  const displayLines = useMemo(
    () =>
      isCollapsible && !expanded
        ? codeLines.slice(0, COLLAPSED_PREVIEW_LINES)
        : codeLines,
    [codeLines, expanded, isCollapsible],
  );
  const displayCode = useMemo(() => displayLines.join('\n'), [displayLines]);

  const rawLangToken = (lang || 'text').trim().split(/\s+/)[0]?.toLowerCase() || 'text';
  const prismLang = LANGUAGE_ALIASES[rawLangToken] ?? rawLangToken;
  const canHighlight = REGISTERED_LANGUAGES.has(prismLang);
  const isDiff = prismLang === 'diff';

  const markCopied = () => {
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1500);
  };

  const handleCopy = () => {
    void copyCodeText(code).then((ok) => {
      if (ok) markCopied();
    });
  };

  const themeStyle = isDark ? oneDark : oneLight;

  const customStyle = useMemo<React.CSSProperties>(
    () => ({
      margin: 0,
      padding: '11px 13px',
      background: 'transparent',
      borderRadius: 0,
      fontFamily: 'var(--font-code)',
      fontSize: '12.5px',
      lineHeight: '1.55',
      ...(wrapLines
        ? {
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            overflowWrap: 'anywhere',
            overflowX: 'hidden',
          }
        : {
            overflowX: 'auto',
          }),
    }),
    [wrapLines],
  );

  const codeTagProps = useMemo<React.HTMLProps<HTMLElement>>(
    () => ({
      className: isDiff ? 'diff-highlight' : undefined,
      style: {
        fontFamily: 'var(--font-code)',
        fontSize: '12.5px',
        lineHeight: '1.55',
        background: 'transparent',
        textShadow: 'none',
        ...(wrapLines
          ? {
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              overflowWrap: 'anywhere',
            }
          : {}),
      },
    }),
    [isDiff, wrapLines],
  );

  const diffLineProps = useMemo(() => {
    if (!isDiff) return undefined;
    return (lineNumber: number): React.HTMLProps<HTMLElement> => {
      const line = displayLines[lineNumber - 1] ?? '';
      if (line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('index ')) {
        return { className: 'capy-diff-line is-hunk' };
      }
      if (line.startsWith('+') && !line.startsWith('+++')) {
        return { className: 'capy-diff-line is-add' };
      }
      if (line.startsWith('-') && !line.startsWith('---')) {
        return { className: 'capy-diff-line is-del' };
      }
      return { className: 'capy-diff-line' };
    };
  }, [isDiff, displayLines]);

  return (
    <div
      className={`md-code-block capy-code-card ${wrapLines ? 'capy-code-wrap-active' : ''} ${
        isCollapsible ? `md-code-collapsible ${expanded ? 'expanded' : 'collapsed'}` : ''
      }`}
    >
      <div className="md-code-head capy-code-header">
        <span className="md-code-lang">
          {rawLangToken}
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
            className={`md-code-toggle-btn ${showLineNumbers ? 'capy-code-wrap-active active' : ''}`}
            onClick={() => setShowLineNumbers((v) => !v)}
            aria-pressed={showLineNumbers}
            title={showLineNumbers ? '隐藏行号' : '显示行号'}
            aria-label={showLineNumbers ? '隐藏行号' : '显示行号'}
          >
            <span className="capy-code-hash-glyph">#</span>
          </button>
          <button
            type="button"
            className={`md-code-toggle-btn capy-code-wrap-btn ${
              wrapLines ? 'active capy-code-wrap-active' : ''
            }`}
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
            onClick={handleCopy}
            title={copied ? '已复制代码' : '复制代码'}
            aria-label={copied ? '已复制代码' : '复制代码'}
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
          </button>
        </div>
      </div>

      {canHighlight ? (
        <div
          className={`capy-code-prism-wrap ${wrapLines ? 'capy-code-wrap-active' : ''} ${
            isCollapsible && !expanded ? 'is-collapsed' : ''
          }`}
        >
          <PrismLight
            language={prismLang}
            style={themeStyle}
            showLineNumbers={showLineNumbers}
            wrapLines={showLineNumbers || isDiff || wrapLines}
            wrapLongLines={wrapLines}
            lineProps={diffLineProps}
            lineNumberStyle={{
              minWidth: '2.2em',
              paddingRight: '0.9em',
              color: 'var(--fg-tertiary)',
              userSelect: 'none',
              opacity: 0.72,
            }}
            customStyle={customStyle}
            codeTagProps={codeTagProps}
          >
            {displayCode}
          </PrismLight>
        </div>
      ) : (
        <pre
          className={`md-code-pre capy-code-body ${wrapLines ? 'capy-code-wrap-active' : ''}`}
          style={
            wrapLines
              ? { whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere' }
              : undefined
          }
        >
          {showLineNumbers ? (
            <code className="capy-plain-numbered-code">
              {displayLines.map((lineText, idx) => (
                <span key={idx} className="capy-plain-line">
                  <span className="capy-plain-lineno">{idx + 1}</span>
                  <span className="capy-plain-linetext">{lineText || ' '}</span>
                </span>
              ))}
            </code>
          ) : (
            <code>{displayCode}</code>
          )}
        </pre>
      )}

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

export default React.memo(CodeHighlightBlock);
