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
import { copyTextSafe, isSafeHttpUrl, useDocumentDarkMode } from '../utils/dom';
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

const CAPY_OPENUI_SHARED_THEME: Theme = createTheme({
  background: 'var(--bg-secondary)',
  foreground: 'var(--card)',
  popoverBackground: 'var(--popover)',
  invertedBackground: 'var(--fg)',
  infoBackground: 'var(--primary-soft)',
  successBackground: 'var(--success-soft)',
  alertBackground: 'var(--warning-soft)',
  dangerBackground: 'var(--destructive-soft)',
  purpleBackground: 'var(--important-soft)',
  textNeutralPrimary: 'var(--fg)',
  textNeutralSecondary: 'var(--muted-foreground-1)',
  textNeutralTertiary: 'var(--muted-foreground-2)',
  textNeutralLink: 'var(--text-link)',
  textBrand: 'var(--primary-ink)',
  textAccentPrimary: 'var(--primary-text)',
  textSuccessPrimary: 'var(--success)',
  textAlertPrimary: 'var(--warning-fg)',
  textDangerPrimary: 'var(--destructive)',
  textInfoPrimary: 'var(--primary-ink)',
  textPurplePrimary: 'var(--important)',
  interactiveAccentDefault: 'var(--primary)',
  interactiveAccentHover: 'var(--primary-hover)',
  interactiveAccentPressed: 'var(--primary-hover)',
  interactiveAccentDisabled: 'var(--primary-border)',
  interactiveDestructiveAccentDefault: 'var(--destructive)',
  borderDefault: 'var(--border-1)',
  borderInteractive: 'var(--border-2)',
  borderInteractiveEmphasis: 'var(--muted-foreground-2)',
  borderInteractiveSelected: 'var(--primary)',
  borderAccent: 'var(--primary-border-subtle)',
  borderAccentEmphasis: 'var(--primary-border)',
  borderInfo: 'var(--primary-border-subtle)',
  borderInfoEmphasis: 'var(--primary)',
  borderAlert: 'var(--warning-border)',
  borderAlertEmphasis: 'var(--warning-fg)',
  borderSuccess: 'var(--success-border)',
  borderSuccessEmphasis: 'var(--success)',
  borderDanger: 'var(--danger-border)',
  borderDangerEmphasis: 'var(--destructive)',
  fontBody: CAPY_FONT_UI,
  fontHeading: CAPY_FONT_UI,
  fontLabel: CAPY_FONT_UI,
  fontNumbers: CAPY_FONT_UI,
  fontCode: CAPY_FONT_CODE,
  textLabelXs: `400 12px/1.25 ${CAPY_FONT_UI}`,
  defaultChartPalette: [
    'var(--chart-1)',
    'var(--chart-2)',
    'var(--chart-3)',
    'var(--chart-4)',
    'var(--chart-5)',
    'var(--chart-6)',
    'var(--chart-7)',
  ],
});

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
          lightTheme={CAPY_OPENUI_SHARED_THEME}
          darkTheme={CAPY_OPENUI_SHARED_THEME}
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
