import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import '@openuidev/react-ui/layered/styles/index.css';
import {
  BuiltinActionType,
  Renderer,
  type ActionEvent,
  type OpenUIError,
  type ParseResult,
  type PromptOptions,
} from '@openuidev/react-lang';
import {
  ThemeProvider,
  createTheme,
  type Theme,
} from '@openuidev/react-ui/ThemeProvider';
import {
  openuiChatLibrary,
  openuiChatPromptOptions,
} from '@openuidev/react-ui/genui-lib';
import { bridge } from '../bridge';
import { IconAlertCircle, IconCheck, IconCode, IconCopy, IconRefresh } from './Icons';

// ============================================================================
// Safe Host Action Normalization
// ============================================================================

export type OpenUiHostAction =
  | {
      type: 'fill_prompt';
      text: string;
      sourceActionType: string;
      formName?: string;
      formState?: Record<string, unknown>;
      context?: unknown;
    }
  | {
      type: 'propose_send';
      text: string;
      sourceActionType: string;
      formName?: string;
      formState?: Record<string, unknown>;
      context?: unknown;
    }
  | {
      type: 'copy';
      text: string;
      sourceActionType: string;
    };

export interface OpenUiBlockProps {
  response: string;
  isStreaming?: boolean;
  onAction?: (action: OpenUiHostAction) => void;
  defaultActionKind?: 'propose_send' | 'fill_prompt';
  initialState?: Record<string, unknown>;
  onStateUpdate?: (state: Record<string, unknown>) => void;
  onError?: (errors: OpenUIError[]) => void;
  className?: string;
}

const SAFE_HTTP_URL_RE = /^https?:\/\/\S+$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/g;

export function isSafeHttpUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  const cleaned = rawUrl.replace(CONTROL_CHAR_RE, '').trim();
  if (!SAFE_HTTP_URL_RE.test(cleaned)) return false;
  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopyText(text));
  }
  return Promise.resolve(fallbackCopyText(text));
}

function fallbackCopyText(text: string): boolean {
  if (typeof document === 'undefined') return false;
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

function unwrapFormFieldEntry(entry: unknown): unknown {
  if (
    entry &&
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    'value' in entry &&
    'componentType' in entry
  ) {
    return (entry as { value: unknown }).value;
  }
  return entry;
}

function simplifyFormState(
  formState: Record<string, unknown> | undefined,
  formName?: string,
): Record<string, unknown> | undefined {
  if (!formState || typeof formState !== 'object') return undefined;
  const source =
    formName &&
    formState[formName] &&
    typeof formState[formName] === 'object' &&
    !Array.isArray(formState[formName])
      ? (formState[formName] as Record<string, unknown>)
      : formState;

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(source)) {
    if (key.startsWith('__openui')) continue;
    const unwrapped = unwrapFormFieldEntry(val);
    if (unwrapped !== undefined) {
      out[key] = unwrapped;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatActionPromptText(event: ActionEvent): string {
  const baseMessage = (event.humanFriendlyMessage ?? '').trim();
  const simplifiedForm = simplifyFormState(event.formState, event.formName);
  const contextVal = event.params?.context;

  const parts: string[] = [];
  if (baseMessage) parts.push(baseMessage);
  if (simplifiedForm) {
    parts.push(`表单数据:\n\`\`\`json\n${JSON.stringify(simplifiedForm, null, 2)}\n\`\`\``);
  }
  if (contextVal !== undefined && contextVal !== null) {
    const ctxText =
      typeof contextVal === 'string' ? contextVal : JSON.stringify(contextVal, null, 2);
    if (ctxText && ctxText !== '{}' && ctxText !== baseMessage) {
      parts.push(`上下文:\n\`\`\`json\n${ctxText}\n\`\`\``);
    }
  }
  return parts.join('\n\n').trim();
}

export function normalizeOpenUiAction(
  event: ActionEvent,
  defaultActionKind: 'propose_send' | 'fill_prompt' = 'propose_send',
): OpenUiHostAction | null {
  const actionType = String(event.type ?? '').trim();

  if (actionType === 'copy' || event.params?.hostAction === 'copy') {
    const rawCopy =
      typeof event.params?.text === 'string'
        ? event.params.text
        : typeof event.params?.value === 'string'
          ? event.params.value
          : formatActionPromptText(event);
    if (!rawCopy) return null;
    return {
      type: 'copy',
      text: rawCopy,
      sourceActionType: actionType || 'copy',
    };
  }

  if (actionType === BuiltinActionType.OpenUrl || actionType === 'open_url') {
    return null;
  }

  const promptText = formatActionPromptText(event);
  if (!promptText) return null;

  const targetKind: 'fill_prompt' | 'propose_send' =
    actionType === 'fill_prompt' || event.params?.hostAction === 'fill_prompt'
      ? 'fill_prompt'
      : defaultActionKind;

  return {
    type: targetKind,
    text: promptText,
    sourceActionType: actionType || BuiltinActionType.ContinueConversation,
    ...(event.formName ? { formName: event.formName } : {}),
    ...(event.formState ? { formState: event.formState } : {}),
    ...(event.params?.context !== undefined ? { context: event.params.context } : {}),
  };
}

// ============================================================================
// Capy Cobalt Theme Tokens for OpenUI ThemeProvider
// ============================================================================

const CAPY_FONT_UI =
  '"Inter", "Segoe UI", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif';
const CAPY_FONT_CODE =
  '"Geist Mono", "Cascadia Code", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const CAPY_OPENUI_LIGHT_THEME: Theme = createTheme({
  background: '#f2f2f5',
  foreground: '#ffffff',
  popoverBackground: '#ffffff',
  invertedBackground: '#18181b',
  infoBackground: 'rgba(59, 91, 219, 0.085)',
  successBackground: 'rgba(34, 160, 75, 0.1)',
  alertBackground: 'rgba(217, 146, 0, 0.11)',
  dangerBackground: 'rgba(220, 53, 69, 0.09)',
  purpleBackground: 'rgba(121, 80, 242, 0.09)',
  textNeutralPrimary: '#18181b',
  textNeutralSecondary: '#63636e',
  textNeutralTertiary: '#94949f',
  textNeutralLink: '#3b5bdb',
  textBrand: '#3b5bdb',
  textAccentPrimary: '#ffffff',
  textSuccessPrimary: '#22a04b',
  textAlertPrimary: '#c27803',
  textDangerPrimary: '#dc3545',
  textInfoPrimary: '#3b5bdb',
  textPurplePrimary: '#7950f2',
  interactiveAccentDefault: '#3b5bdb',
  interactiveAccentHover: '#3451c7',
  interactiveAccentPressed: '#3451c7',
  interactiveAccentDisabled: 'rgba(59, 91, 219, 0.36)',
  interactiveDestructiveAccentDefault: '#dc3545',
  borderDefault: '#e6e6eb',
  borderInteractive: '#d7d7de',
  borderInteractiveEmphasis: '#94949f',
  borderInteractiveSelected: '#3b5bdb',
  borderAccent: 'rgba(59, 91, 219, 0.22)',
  borderAccentEmphasis: 'rgba(59, 91, 219, 0.36)',
  borderInfo: 'rgba(59, 91, 219, 0.22)',
  borderInfoEmphasis: '#3b5bdb',
  borderAlert: 'rgba(194, 120, 3, 0.25)',
  borderAlertEmphasis: '#c27803',
  borderSuccess: 'rgba(34, 160, 75, 0.24)',
  borderSuccessEmphasis: '#22a04b',
  borderDanger: 'rgba(220, 53, 69, 0.26)',
  borderDangerEmphasis: '#dc3545',
  fontBody: CAPY_FONT_UI,
  fontHeading: CAPY_FONT_UI,
  fontLabel: CAPY_FONT_UI,
  fontNumbers: CAPY_FONT_UI,
  fontCode: CAPY_FONT_CODE,
  textLabelXs: `400 12px/1.25 ${CAPY_FONT_UI}`,
  defaultChartPalette: [
    '#748ffc',
    '#4c6ef5',
    '#3b5bdb',
    '#22a04b',
    '#7950f2',
    '#c27803',
    '#0ca678',
  ],
});

const CAPY_OPENUI_DARK_THEME: Theme = createTheme({
  background: '#26262b',
  foreground: '#26262a',
  popoverBackground: '#26262a',
  invertedBackground: '#ececef',
  infoBackground: 'rgba(92, 124, 250, 0.14)',
  successBackground: 'rgba(64, 192, 87, 0.14)',
  alertBackground: 'rgba(250, 176, 5, 0.14)',
  dangerBackground: 'rgba(255, 107, 107, 0.14)',
  purpleBackground: 'rgba(151, 117, 250, 0.14)',
  textNeutralPrimary: '#ececef',
  textNeutralSecondary: '#a1a1aa',
  textNeutralTertiary: '#71717a',
  textNeutralLink: '#5c7cfa',
  textBrand: '#5c7cfa',
  textAccentPrimary: '#ffffff',
  textSuccessPrimary: '#40c057',
  textAlertPrimary: '#fab005',
  textDangerPrimary: '#ff6b6b',
  textInfoPrimary: '#5c7cfa',
  textPurplePrimary: '#9775fa',
  interactiveAccentDefault: '#5c7cfa',
  interactiveAccentHover: '#748ffc',
  interactiveAccentPressed: '#748ffc',
  interactiveAccentDisabled: 'rgba(92, 124, 250, 0.44)',
  interactiveDestructiveAccentDefault: '#ff6b6b',
  borderDefault: '#2e2e34',
  borderInteractive: '#3c3c44',
  borderInteractiveEmphasis: '#71717a',
  borderInteractiveSelected: '#5c7cfa',
  borderAccent: 'rgba(92, 124, 250, 0.28)',
  borderAccentEmphasis: 'rgba(92, 124, 250, 0.44)',
  borderInfo: 'rgba(92, 124, 250, 0.28)',
  borderInfoEmphasis: '#5c7cfa',
  borderAlert: 'rgba(250, 176, 5, 0.3)',
  borderAlertEmphasis: '#fab005',
  borderSuccess: 'rgba(64, 192, 87, 0.3)',
  borderSuccessEmphasis: '#40c057',
  borderDanger: 'rgba(255, 107, 107, 0.32)',
  borderDangerEmphasis: '#ff6b6b',
  fontBody: CAPY_FONT_UI,
  fontHeading: CAPY_FONT_UI,
  fontLabel: CAPY_FONT_UI,
  fontNumbers: CAPY_FONT_UI,
  fontCode: CAPY_FONT_CODE,
  textLabelXs: `400 12px/1.25 ${CAPY_FONT_UI}`,
  defaultChartPalette: [
    '#91a7ff',
    '#748ffc',
    '#5c7cfa',
    '#40c057',
    '#9775fa',
    '#fab005',
    '#20c997',
  ],
});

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

// ============================================================================
// React ErrorBoundary + Graceful Fallback Card
// ============================================================================

const FallbackCard: React.FC<{
  title: string;
  errorMessage: string;
  rawCode: string;
  onRetry?: () => void;
}> = ({ title, errorMessage, rawCode, onRetry }) => {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    void copyTextSafe(rawCode).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1400);
    });
  };

  return (
    <div className="genui-root">
      <div className="genui-card genui-fallback-card">
        <div className="genui-card-toolbar">
          <div className="genui-card-title-group">
            <IconAlertCircle size={13} />
            <span className="genui-card-title">{title}</span>
            {errorMessage && <span className="genui-card-sub">{errorMessage}</span>}
          </div>
          <div className="genui-card-actions">
            {onRetry && (
              <button type="button" className="genui-action-btn" onClick={onRetry}>
                <IconRefresh size={12} />
                <span>重试</span>
              </button>
            )}
            <button
              type="button"
              className={`genui-action-btn ${copied ? 'active' : ''}`}
              onClick={handleCopy}
            >
              {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
              <span>{copied ? '已复制' : '复制源码'}</span>
            </button>
            <button
              type="button"
              className={`genui-action-btn ${expanded ? 'active' : ''}`}
              onClick={() => setExpanded((v) => !v)}
            >
              <IconCode size={12} />
              <span>{expanded ? '收起源码' : '查看源码'}</span>
            </button>
          </div>
        </div>
        {expanded && (
          <pre className="genui-raw-pre">
            <code>{rawCode}</code>
          </pre>
        )}
      </div>
    </div>
  );
};

interface OpenUiErrorBoundaryProps {
  rawCode: string;
  children: React.ReactNode;
}

interface OpenUiErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  lastCode: string;
}

class OpenUiErrorBoundary extends React.Component<
  OpenUiErrorBoundaryProps,
  OpenUiErrorBoundaryState
> {
  constructor(props: OpenUiErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: '',
      lastCode: props.rawCode,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<OpenUiErrorBoundaryState> {
    return {
      hasError: true,
      errorMessage: error?.message || String(error) || '未知渲染错误',
    };
  }

  static getDerivedStateFromProps(
    props: OpenUiErrorBoundaryProps,
    state: OpenUiErrorBoundaryState,
  ): Partial<OpenUiErrorBoundaryState> | null {
    if (props.rawCode !== state.lastCode) {
      return {
        hasError: false,
        errorMessage: '',
        lastCode: props.rawCode,
      };
    }
    return null;
  }

  override componentDidCatch(_error: Error): void {
    // Error details are captured in state via getDerivedStateFromError
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <FallbackCard
          title="OpenUI 视图渲染异常"
          errorMessage={this.state.errorMessage}
          rawCode={this.props.rawCode}
          onRetry={() => this.setState({ hasError: false, errorMessage: '' })}
        />
      );
    }
    return this.props.children;
  }
}

// ============================================================================
// OpenUiBlock Adapter Component
// ============================================================================

export const OpenUiBlock: React.FC<OpenUiBlockProps> = ({
  response,
  isStreaming = false,
  onAction,
  defaultActionKind = 'propose_send',
  initialState,
  onStateUpdate,
  onError,
  className,
}) => {
  const isDark = useDocumentDarkMode();
  const rawReactId = useId();
  const scopeClass = useMemo(
    () => `capy-openui-scope-${rawReactId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    [rawReactId],
  );

  const [parseResult, setParseResult] = useState<ParseResult | null>(null);
  const [fatalErrors, setFatalErrors] = useState<OpenUIError[]>([]);

  const handleAction = useCallback(
    (event: ActionEvent) => {
      if (
        event.type === BuiltinActionType.OpenUrl ||
        event.type === 'open_url'
      ) {
        const rawUrl = event.params?.url;
        if (isSafeHttpUrl(rawUrl)) {
          void bridge.openExternalLink(rawUrl);
        }
        return;
      }

      const normalized = normalizeOpenUiAction(event, defaultActionKind);
      if (!normalized) return;

      if (onAction) {
        onAction(normalized);
      } else if (normalized.type === 'copy') {
        void copyTextSafe(normalized.text);
      }
    },
    [onAction, defaultActionKind],
  );

  const handleError = useCallback(
    (errors: OpenUIError[]) => {
      setFatalErrors(errors.filter((e) => e.severity !== 'warning'));
      onError?.(errors);
    },
    [onError],
  );

  const handleParseResult = useCallback((result: ParseResult | null) => {
    setParseResult(result);
  }, []);

  const hasRenderableRoot = Boolean(parseResult?.root || parseResult?.rootExpression);
  const showHardFallback =
    !isStreaming && !hasRenderableRoot && fatalErrors.length > 0;

  if (showHardFallback) {
    return (
      <FallbackCard
        title="OpenUI 视图解析降级"
        errorMessage={fatalErrors[0]?.message || '语法未闭合或组件校验未通过'}
        rawCode={response}
      />
    );
  }

  return (
    <div className={`capy-openui-scope ${scopeClass}${className ? ` ${className}` : ''}`}>
      <OpenUiErrorBoundary rawCode={response}>
        <ThemeProvider
          mode={isDark ? 'dark' : 'light'}
          lightTheme={CAPY_OPENUI_LIGHT_THEME}
          darkTheme={CAPY_OPENUI_DARK_THEME}
          cssSelector={`.${scopeClass}`}
        >
          <Renderer
            response={response}
            library={openuiChatLibrary}
            isStreaming={isStreaming}
            onAction={handleAction}
            onStateUpdate={onStateUpdate}
            initialState={initialState}
            onParseResult={handleParseResult}
            onError={handleError}
            publishObservability={false}
          />
        </ThemeProvider>
      </OpenUiErrorBoundary>
    </div>
  );
};

// ============================================================================
// Prompt Extraction Helpers for Wave 2 Prompt Engineering
// ============================================================================

export interface OpenUiPromptSummary {
  rootComponent: string;
  groupCount: number;
  componentCount: number;
  groups: Array<{
    name: string;
    components: string[];
    notes: string[];
  }>;
  actionSteps: string[];
  defaultPromptLength: number;
  inlinePromptLength: number;
}

export function buildOpenUiSystemPrompt(options?: PromptOptions): string {
  return openuiChatLibrary.prompt({
    ...openuiChatPromptOptions,
    ...options,
  });
}

export function extractOpenUiPromptSummary(): OpenUiPromptSummary {
  const defaultPrompt = buildOpenUiSystemPrompt();
  const inlinePrompt = buildOpenUiSystemPrompt({ inlineMode: true });
  const groups = (openuiChatLibrary.componentGroups ?? []).map((group) => ({
    name: group.name,
    components: [...group.components],
    notes: [...(group.notes ?? [])],
  }));

  return {
    rootComponent: openuiChatLibrary.root ?? 'Card',
    groupCount: groups.length,
    componentCount: Object.keys(openuiChatLibrary.components).length,
    groups,
    actionSteps: ['@ToAssistant(message, context?)', '@OpenUrl(url)', 'Action([...])'],
    defaultPromptLength: defaultPrompt.length,
    inlinePromptLength: inlinePrompt.length,
  };
}
