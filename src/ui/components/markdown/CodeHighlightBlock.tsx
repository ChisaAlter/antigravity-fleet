/// <reference types="react-syntax-highlighter" />
import React, { useEffect, useMemo, useRef, useState } from 'react';
import PrismLight from 'react-syntax-highlighter/dist/esm/prism-light';
import oneDark from 'react-syntax-highlighter/dist/esm/styles/prism/one-dark';
import oneLight from 'react-syntax-highlighter/dist/esm/styles/prism/one-light';
import { IconCheck, IconCopy } from '../Icons';
import { copyTextSafe, useDocumentDarkMode } from '../../utils/dom';

type PrismLanguageModule = { default?: unknown };

const LANGUAGE_LOADERS: Record<string, () => Promise<PrismLanguageModule>> = {
  typescript: () => import('react-syntax-highlighter/dist/esm/languages/prism/typescript'),
  tsx: () => import('react-syntax-highlighter/dist/esm/languages/prism/tsx'),
  javascript: () => import('react-syntax-highlighter/dist/esm/languages/prism/javascript'),
  jsx: () => import('react-syntax-highlighter/dist/esm/languages/prism/jsx'),
  go: () => import('react-syntax-highlighter/dist/esm/languages/prism/go'),
  python: () => import('react-syntax-highlighter/dist/esm/languages/prism/python'),
  rust: () => import('react-syntax-highlighter/dist/esm/languages/prism/rust'),
  json: () => import('react-syntax-highlighter/dist/esm/languages/prism/json'),
  yaml: () => import('react-syntax-highlighter/dist/esm/languages/prism/yaml'),
  bash: () => import('react-syntax-highlighter/dist/esm/languages/prism/bash'),
  powershell: () => import('react-syntax-highlighter/dist/esm/languages/prism/powershell'),
  sql: () => import('react-syntax-highlighter/dist/esm/languages/prism/sql'),
  css: () => import('react-syntax-highlighter/dist/esm/languages/prism/css'),
  markup: () => import('react-syntax-highlighter/dist/esm/languages/prism/markup'),
  diff: () => import('react-syntax-highlighter/dist/esm/languages/prism/diff'),
  markdown: () => import('react-syntax-highlighter/dist/esm/languages/prism/markdown'),
};

const loadedLanguages = new Set<string>();
const loadingLanguages = new Map<string, Promise<boolean>>();

function isKnownPrismLanguage(lang: string): boolean {
  return Object.prototype.hasOwnProperty.call(LANGUAGE_LOADERS, lang);
}

function ensurePrismLanguageLoaded(lang: string): Promise<boolean> {
  if (loadedLanguages.has(lang)) return Promise.resolve(true);
  if (!isKnownPrismLanguage(lang)) return Promise.resolve(false);
  const inflight = loadingLanguages.get(lang);
  if (inflight) return inflight;

  const task = LANGUAGE_LOADERS[lang]()
    .then((mod) => {
      const grammar = mod?.default ?? mod;
      if (!grammar) return false;
      PrismLight.registerLanguage(lang, grammar);
      loadedLanguages.add(lang);
      return true;
    })
    .catch(() => false)
    .finally(() => {
      loadingLanguages.delete(lang);
    });

  loadingLanguages.set(lang, task);
  return task;
}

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
  shellscript: 'bash',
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

export interface CodeHighlightBlockProps {
  lang: string;
  code: string;
  defaultLineNumbers?: boolean;
}

const CodeHighlightBlock: React.FC<CodeHighlightBlockProps> = ({
  lang,
  code,
}) => {
  const isDark = useDocumentDarkMode();
  const [copied, setCopied] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const codeLines = useMemo(() => code.split('\n'), [code]);

  const rawLangToken = (lang || 'text').trim().split(/\s+/)[0]?.toLowerCase() || 'text';
  const prismLang = LANGUAGE_ALIASES[rawLangToken] ?? rawLangToken;
  const isKnownLang = isKnownPrismLanguage(prismLang);
  const [highlightReady, setHighlightReady] = useState<boolean>(
    () => isKnownLang && loadedLanguages.has(prismLang),
  );
  const isDiff = prismLang === 'diff';

  useEffect(() => {
    if (!isKnownLang) {
      setHighlightReady(false);
      return;
    }
    if (loadedLanguages.has(prismLang)) {
      setHighlightReady(true);
      return;
    }
    let cancelled = false;
    setHighlightReady(false);
    void ensurePrismLanguageLoaded(prismLang).then((ok) => {
      if (!cancelled) {
        React.startTransition(() => {
          setHighlightReady(ok);
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isKnownLang, prismLang]);

  const markCopied = () => {
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1500);
  };

  const handleCopy = () => {
    void copyTextSafe(code).then((ok) => {
      if (ok) markCopied();
    });
  };

  const themeStyle = isDark ? oneDark : oneLight;

  const customStyle = useMemo<React.CSSProperties>(
    () => ({
      margin: 0,
      padding: '10px 12px',
      background: 'transparent',
      borderRadius: 0,
      fontFamily: 'var(--font-code)',
      fontSize: '13px',
      lineHeight: '1.5',
      letterSpacing: '-0.01em',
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
        fontSize: '13px',
        lineHeight: '1.5',
        letterSpacing: '-0.01em',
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
      const line = codeLines[lineNumber - 1] ?? '';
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
  }, [isDiff, codeLines]);

  return (
    <div
      className={`md-code-block capy-code-card ${wrapLines ? 'capy-code-wrap-active' : ''}`}
    >
      <div className="md-code-head capy-code-header">
        <span className="md-code-lang">{rawLangToken}</span>
        <div className="md-code-actions">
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
              strokeWidth="2"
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

      {highlightReady ? (
        <div
          className={`capy-code-prism-wrap ${wrapLines ? 'capy-code-wrap-active' : ''}`}
        >
          <PrismLight
            language={prismLang}
            style={themeStyle}
            wrapLines={isDiff || wrapLines}
            wrapLongLines={wrapLines}
            lineProps={diffLineProps}
            customStyle={customStyle}
            codeTagProps={codeTagProps}
          >
            {code}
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
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
};

export default React.memo(CodeHighlightBlock);
