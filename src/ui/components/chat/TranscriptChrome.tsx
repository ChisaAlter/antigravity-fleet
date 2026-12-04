import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AcpCommand, ChatAttachment } from '../../../shared/protocol';
import {
  IconBookmark,
  IconCheck,
  IconChevDown,
  IconClock,
  IconClose,
  IconCopy,
  IconDownload,
  IconFile,
  IconModel,
  IconMoreH,
  IconRefresh,
  IconReply,
  LiveTimer,
} from '../Icons';
import { bridge } from '../../bridge';
import { OverflowFadeText } from '../chrome/AnchoredPortalMenu';
import { registerEscapeHandler } from '../chrome/overlayEscapeStack';
import { copyTextSafe } from '../../utils/dom';
import { pathBasename } from '../../utils/paths';

// ============================================================================
// Shared Formatting Helpers
// ============================================================================

export function formatTokensCompact(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatChatTimestamp(ts?: string | null, nowMs?: number): string {
  if (!ts) return '';
  const parsedMs = Date.parse(ts);
  if (Number.isNaN(parsedMs)) return '';

  const date = new Date(parsedMs);
  const now = new Date(nowMs ?? Date.now());
  const timePart = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

  const dateDayStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const nowDayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diffDays = Math.round((nowDayStart - dateDayStart) / ONE_DAY_MS);

  if (diffDays === 0) {
    return timePart;
  }
  if (diffDays > 0 && diffDays < 7) {
    return `${WEEKDAY_LABELS[date.getDay()]} ${timePart}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${timePart}`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${timePart}`;
}

// ============================================================================
// Transcript Row Semantic Rhythm (Capy 1:1 Spacing Table)
// ============================================================================

export type TranscriptRowGap = 'first' | 'tight' | 'same' | 'turn' | 'report' | 'stamp';

export interface TranscriptRowSpacingInput {
  kind: 'user' | 'assistant' | 'quiet_ops' | 'marker' | 'report';
  ts: string;
  hasActivityLine?: boolean;
}

export interface TranscriptRowSpacingMeta {
  gap: TranscriptRowGap;
  showTimeDivider: boolean;
  formattedDividerTime: string | null;
}

export const TIME_DIVIDER_GAP_MS = 60 * 60 * 1000;

export function computeTranscriptRowRhythm(
  items: ReadonlyArray<TranscriptRowSpacingInput>,
  nowMs?: number,
): TranscriptRowSpacingMeta[] {
  const refNowMs = nowMs ?? Date.now();
  const result: TranscriptRowSpacingMeta[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const formatted = formatChatTimestamp(item.ts, refNowMs);

    if (i === 0) {
      result.push({
        gap: 'first',
        showTimeDivider: Boolean(formatted),
        formattedDividerTime: formatted || null,
      });
      continue;
    }

    const prev = items[i - 1];
    const curMs = Date.parse(item.ts);
    const prevMs = Date.parse(prev.ts);
    const hasValidRange = !Number.isNaN(curMs) && !Number.isNaN(prevMs);
    const overHour = hasValidRange && Math.abs(curMs - prevMs) >= TIME_DIVIDER_GAP_MS;
    const stampAllowed = item.kind === 'user' || prev.kind === 'assistant';

    if (overHour && stampAllowed && formatted) {
      result.push({
        gap: 'stamp',
        showTimeDivider: true,
        formattedDividerTime: formatted,
      });
      continue;
    }

    let gap: TranscriptRowGap;
    if (
      item.kind === 'marker' ||
      prev.kind === 'marker' ||
      item.kind === 'quiet_ops' ||
      prev.kind === 'quiet_ops' ||
      (item.kind === 'assistant' && item.hasActivityLine === true)
    ) {
      gap = 'tight';
    } else if (item.kind === 'report') {
      gap = 'report';
    } else if (
      (item.kind === 'user' && prev.kind === 'user') ||
      (item.kind === 'assistant' && prev.kind === 'assistant')
    ) {
      gap = 'same';
    } else {
      gap = 'turn';
    }

    result.push({
      gap,
      showTimeDivider: false,
      formattedDividerTime: null,
    });
  }

  return result;
}

// ============================================================================
// Centered Borderless ActivityLine (Working Shimmer / Settled Duration)
// ============================================================================

export type ActivityStage =
  | 'queued'
  | 'waiting_first_token'
  | 'thinking'
  | 'running_tool'
  | 'waiting_approval';

export type ActivityLineState =
  | {
      kind: 'working';
      stage: ActivityStage;
      startedAt: string;
      pendingQueueCount?: number;
      errorCount?: number;
      approvalHint?: string;
    }
  | {
      kind: 'settled';
      durationLabel?: string;
      stepCount: number;
      errorCount: number;
      isAborted: boolean;
      customLabel?: string;
    };

export interface ActivityLineProps {
  state: ActivityLineState;
  isOpen: boolean;
  canExpand: boolean;
  onToggleOpen: () => void;
  children?: React.ReactNode;
  className?: string;
}

export const ActivityLine: React.FC<ActivityLineProps> = React.memo(
  ({ state, isOpen, canExpand, onToggleOpen, children, className }) => {
    const isLive = state.kind === 'working';

    let triggerContent: React.ReactNode = null;

    if (state.kind === 'working') {
      const errCount = state.errorCount ?? 0;
      const queueCount = state.pendingQueueCount ?? 0;

      if (state.stage === 'waiting_approval') {
        const hint = state.approvalHint?.trim();
        triggerContent = (
          <>
            <span className="capy-activity-approval" data-run-stage="waiting_approval">
              等待确认
            </span>
            {hint && <span className="capy-activity-hint">· {hint}</span>}
            <span className="capy-activity-clock">
              <LiveTimer startedAt={state.startedAt} />
            </span>
          </>
        );
      } else if (state.stage === 'queued') {
        triggerContent = (
          <>
            <span className="capy-text-shimmer" data-run-stage="queued">
              排队中
            </span>
            {queueCount > 0 && <span className="capy-activity-hint">· {queueCount} 条</span>}
            <span className="capy-activity-clock">
              <LiveTimer startedAt={state.startedAt} />
            </span>
          </>
        );
      } else {
        triggerContent = (
          <>
            <span className="capy-text-shimmer" data-run-stage={state.stage}>
              工作中
            </span>
            <span className="capy-activity-clock">
              <LiveTimer startedAt={state.startedAt} />
            </span>
            {errCount > 0 && (
              <span className="turn-duration-error">, {errCount} failed</span>
            )}
          </>
        );
      }
    } else {
      const { durationLabel, stepCount, errorCount, isAborted, customLabel } = state;
      const baseText = customLabel
        ? customLabel
        : isAborted
          ? durationLabel
            ? `已中止 · ${durationLabel}`
            : '已中止'
          : durationLabel
            ? `耗时 ${durationLabel}`
            : stepCount > 0
              ? `${stepCount} 步操作`
              : '';

      if (!baseText && errorCount === 0 && !canExpand) {
        return null;
      }

      triggerContent = (
        <>
          {baseText && <span>{baseText}</span>}
          {errorCount > 0 && (
            <span className="turn-duration-error">, {errorCount} failed</span>
          )}
        </>
      );
    }

    const isSettledOpen = !isLive && isOpen;

    return (
      <div
        className={`capy-activity-line ${className ?? ''}`}
        data-open={isOpen ? 'true' : undefined}
        data-live={isLive ? 'true' : undefined}
        data-settled-open={isSettledOpen ? 'true' : undefined}
      >
        <div className="capy-activity-header">
          <span className="capy-activity-rule is-left" aria-hidden="true" />
          <button
            type="button"
            className="capy-activity-trigger"
            disabled={!canExpand}
            aria-expanded={canExpand ? isOpen : undefined}
            title={canExpand ? (isOpen ? '收起执行过程' : '展开执行过程') : undefined}
            onClick={() => canExpand && onToggleOpen()}
          >
            {triggerContent}
            {canExpand && (
              <span className="capy-activity-chev" aria-hidden="true">
                <IconChevDown size={14} />
              </span>
            )}
          </button>
          <span className="capy-activity-rule is-right" aria-hidden="true" />
        </div>
        {isOpen && children && <div className="capy-activity-body">{children}</div>}
      </div>
    );
  },
);

// ============================================================================
// Floating Out-of-Flow MessageActionRail & Portal Overflow Menu
// ============================================================================

export interface MessageMetaInfo {
  modelLabel?: string;
  inputTokens?: number;
  outputTokens?: number;
  hasUsage?: boolean;
  durationLabel?: string;
  timestamp?: string;
}

export interface MessageActionRailProps {
  timestamp?: string;
  copyText?: string;
  copyTitle?: string;
  onQuote?: () => void;
  onRegenerate?: () => void;
  canRegenerate?: boolean;
  onExcerptToNotes?: () => Promise<boolean>;
  canExcerptToNotes?: boolean;
  onExportMarkdown?: () => void;
  meta?: MessageMetaInfo;
}

interface MenuCoords {
  right: number;
  top?: number;
  bottom?: number;
}

export const MessageActionRail: React.FC<MessageActionRailProps> = React.memo(
  ({
    timestamp,
    copyText,
    copyTitle = '复制',
    onQuote,
    onRegenerate,
    canRegenerate = true,
    onExcerptToNotes,
    canExcerptToNotes = false,
    onExportMarkdown,
    meta,
  }) => {
    const [copied, setCopied] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const [menuCoords, setMenuCoords] = useState<MenuCoords | null>(null);
    const [excerptState, setExcerptState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

    const moreBtnRef = useRef<HTMLButtonElement | null>(null);
    const menuRef = useRef<HTMLDivElement | null>(null);
    const copyTimerRef = useRef<number | null>(null);
    const excerptTimerRef = useRef<number | null>(null);
    const closeMenuTimerRef = useRef<number | null>(null);

    useEffect(() => {
      return () => {
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        if (excerptTimerRef.current !== null) window.clearTimeout(excerptTimerRef.current);
        if (closeMenuTimerRef.current !== null) window.clearTimeout(closeMenuTimerRef.current);
      };
    }, []);

    const hasMetaDetails = Boolean(
      meta && (meta.modelLabel || meta.hasUsage || meta.durationLabel || meta.timestamp),
    );
    const hasOverflow = Boolean(
      onRegenerate ||
        (canExcerptToNotes && onExcerptToNotes) ||
        onExportMarkdown ||
        hasMetaDetails ||
        copyText,
    );

    const computeMenuPosition = useCallback((): MenuCoords | null => {
      const btn = moreBtnRef.current;
      if (!btn || typeof window === 'undefined') return null;
      const rect = btn.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const rightEdge = Math.min(Math.max(rect.right, 232), vw - 8);
      const right = Math.max(8, vw - rightEdge);
      const spaceBelow = vh - rect.bottom;
      const spaceAbove = rect.top;

      if (spaceBelow < 240 && spaceAbove > spaceBelow) {
        return {
          right,
          bottom: Math.max(8, vh - rect.top + 4),
        };
      }
      return {
        right,
        top: Math.max(8, rect.bottom + 4),
      };
    }, []);

    useLayoutEffect(() => {
      if (!menuOpen) {
        setMenuCoords(null);
        return;
      }
      setMenuCoords(computeMenuPosition());
    }, [menuOpen, computeMenuPosition]);

    useEffect(() => {
      if (!menuOpen) return;

      const handlePointerDown = (e: PointerEvent) => {
        const target = e.target;
        if (!(target instanceof Node)) return;
        if (moreBtnRef.current?.contains(target)) return;
        if (menuRef.current?.contains(target)) return;
        setMenuOpen(false);
      };

      const unregisterEscape = registerEscapeHandler(() => {
        setMenuOpen(false);
        moreBtnRef.current?.focus();
        return true;
      });

      const handleScrollOrResize = (e: Event) => {
        const target = e.target;
        if (target instanceof Node && menuRef.current?.contains(target)) return;
        setMenuOpen(false);
      };

      window.addEventListener('pointerdown', handlePointerDown, true);
      window.addEventListener('scroll', handleScrollOrResize, true);
      window.addEventListener('resize', handleScrollOrResize);
      return () => {
        unregisterEscape();
        window.removeEventListener('pointerdown', handlePointerDown, true);
        window.removeEventListener('scroll', handleScrollOrResize, true);
        window.removeEventListener('resize', handleScrollOrResize);
      };
    }, [menuOpen]);

    if (!timestamp && !copyText && !onQuote && !hasOverflow) {
      return null;
    }

    const handleCopy = () => {
      if (!copyText) return;
      void copyTextSafe(copyText).then((ok) => {
        if (!ok) return;
        setCopied(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1600);
      });
    };

    const handleExcerpt = () => {
      if (!onExcerptToNotes || excerptState === 'saving') return;
      setExcerptState('saving');
      void onExcerptToNotes().then((ok) => {
        setExcerptState(ok ? 'saved' : 'error');
        if (excerptTimerRef.current !== null) window.clearTimeout(excerptTimerRef.current);
        excerptTimerRef.current = window.setTimeout(() => {
          setExcerptState('idle');
          excerptTimerRef.current = null;
        }, 1800);
        if (ok) {
          if (closeMenuTimerRef.current !== null) window.clearTimeout(closeMenuTimerRef.current);
          closeMenuTimerRef.current = window.setTimeout(() => {
            setMenuOpen(false);
            closeMenuTimerRef.current = null;
          }, 900);
        }
      });
    };

    const hasMenuActions = Boolean(
      onRegenerate || (canExcerptToNotes && onExcerptToNotes) || onExportMarkdown,
    );

    return (
      <div className="capy-msg-rail-track">
        <div className="capy-msg-rail" data-menu-open={menuOpen ? 'true' : undefined}>
          {timestamp && <span className="capy-msg-rail-time">{timestamp}</span>}

          {onQuote && (
            <button
              type="button"
              className="capy-msg-rail-btn"
              title="引用回复"
              aria-label="引用回复"
              onClick={onQuote}
            >
              <IconReply size={12} />
            </button>
          )}

          {copyText && (
            <button
              type="button"
              className={`capy-msg-rail-btn ${copied ? 'copied' : ''}`}
              title={copied ? '已复制' : copyTitle}
              aria-label={copied ? '已复制' : copyTitle}
              onClick={handleCopy}
            >
              {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
            </button>
          )}

          {hasOverflow && (
            <button
              ref={moreBtnRef}
              type="button"
              className={`capy-msg-rail-btn ${menuOpen ? 'open' : ''}`}
              title="更多操作"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <IconMoreH size={12} />
            </button>
          )}
        </div>

        {menuOpen &&
          menuCoords &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={menuRef}
              role="menu"
              className="capy-msg-menu"
              style={{
                right: menuCoords.right,
                ...(menuCoords.top !== undefined ? { top: menuCoords.top } : {}),
                ...(menuCoords.bottom !== undefined ? { bottom: menuCoords.bottom } : {}),
              }}
            >
              {onRegenerate && (
                <button
                  type="button"
                  role="menuitem"
                  className="capy-menu-item"
                  disabled={!canRegenerate}
                  onClick={() => {
                    setMenuOpen(false);
                    onRegenerate();
                  }}
                >
                  <IconRefresh size={13} />
                  <span>重新生成</span>
                </button>
              )}

              {canExcerptToNotes && onExcerptToNotes && (
                <button
                  type="button"
                  role="menuitem"
                  className={`capy-menu-item ${excerptState === 'saved' ? 'active' : ''}`}
                  disabled={excerptState === 'saving'}
                  onClick={handleExcerpt}
                >
                  <IconBookmark size={13} />
                  <span>
                    {excerptState === 'saving'
                      ? '摘录中…'
                      : excerptState === 'saved'
                        ? '✓ 已存 NOTES'
                        : excerptState === 'error'
                          ? '摘录失败'
                          : '摘录到 NOTES'}
                  </span>
                </button>
              )}

              {onExportMarkdown && (
                <button
                  type="button"
                  role="menuitem"
                  className="capy-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    onExportMarkdown();
                  }}
                >
                  <IconDownload size={13} />
                  <span>导出 Markdown</span>
                </button>
              )}

              {!hasMenuActions && copyText && (
                <button
                  type="button"
                  role="menuitem"
                  className="capy-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    handleCopy();
                  }}
                >
                  <IconCopy size={13} />
                  <span>{copyTitle}</span>
                </button>
              )}

              {(hasMenuActions || Boolean(copyText && !hasMenuActions)) && hasMetaDetails && (
                <div className="capy-menu-divider" />
              )}

              {hasMetaDetails && meta && (
                <div className="capy-msg-menu-meta">
                  {meta.modelLabel && (
                    <div className="capy-msg-menu-meta-row" title={meta.modelLabel}>
                      <IconModel size={12.5} />
                      <span className="capy-msg-menu-meta-text">{meta.modelLabel}</span>
                    </div>
                  )}
                  {meta.hasUsage && (
                    <div className="capy-msg-menu-meta-row">
                      <span className="capy-msg-menu-meta-spacer" aria-hidden="true" />
                      <span className="capy-msg-menu-meta-text">
                        输入 {formatTokensCompact(meta.inputTokens ?? 0)} · 输出{' '}
                        {formatTokensCompact(meta.outputTokens ?? 0)}
                      </span>
                    </div>
                  )}
                  {(meta.durationLabel || meta.timestamp) && (
                    <div className="capy-msg-menu-meta-row">
                      <IconClock size={12.5} />
                      <span className="capy-msg-menu-meta-text">
                        {[meta.durationLabel ? `耗时 ${meta.durationLabel}` : '', meta.timestamp ?? '']
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>,
            document.body,
          )}
      </div>
    );
  },
);

// ============================================================================
// Shared Composer Slash / Attachment Helpers (Home + Chat)
// ============================================================================

export const DEFAULT_SLASH_COMMANDS: AcpCommand[] = [
  { name: 'boost', description: '反重力深度增强模式（多视角规划与推进）' },
  { name: 'swarm', description: '反重力原生蜂群并行拆解子任务' },
  { name: 'plan', description: '先输出清晰的实施计划再动手修改' },
  { name: 'goal', description: '设定长期目标并持续自主推进' },
  { name: 'compact', description: '压缩当前会话上下文窗口' },
  { name: 'browser', description: '调用反重力浏览器工具完成网页操作与验证' },
  { name: 'teamwork', description: '反重力团队协同工作流' },
  { name: 'grill-me', description: '交互式追问对齐关键设计与边界决策' },
  { name: 'learn', description: '总结并沉淀当前经验到规范与记忆' },
  { name: 'schedule', description: '安排定时或周期性执行任务' },
];

export function findSlashCommandAtCursor(
  value: string,
  cursorPos: number,
): { start: number; end: number; query: string } | null {
  const pos = Math.max(0, Math.min(cursorPos, value.length));
  const before = value.slice(0, pos);
  const match = /(?:^|\s)\/([^\s/]*)$/.exec(before);
  if (!match) return null;
  const slashOffset = before.lastIndexOf('/');
  if (slashOffset < 0) return null;
  return { start: slashOffset, end: pos, query: match[1] ?? '' };
}

export function applySlashInsertion(
  value: string,
  cursorPos: number,
  insertText: string,
): { nextValue: string; nextCursor: number } {
  const match = findSlashCommandAtCursor(value, cursorPos);
  if (match) {
    const after = value.slice(match.end);
    const trimmedAfter = after.replace(/^\s+/, '');
    const needsSpace = !insertText.endsWith(' ') && !insertText.endsWith('：');
    const inserted = needsSpace && trimmedAfter ? `${insertText} ` : insertText;
    const nextValue = `${value.slice(0, match.start)}${inserted}${trimmedAfter}`;
    return {
      nextValue,
      nextCursor: match.start + inserted.length,
    };
  }
  return { nextValue: insertText, nextCursor: insertText.length };
}

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

export async function loadAttachmentFromPath(rawPath: string): Promise<ChatAttachment> {
  const trimmed = rawPath.trim();
  const preview = await bridge.readFilePreview(trimmed, 256 * 1024);
  return {
    id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    kind: preview.isImage ? 'image' : 'file',
    name: preview.name || pathBasename(trimmed),
    path: preview.path || trimmed,
    mimeType: preview.mimeType,
    data: preview.isImage ? preview.data : preview.text,
    size: preview.size,
  };
}

export const ComposerAttachmentChips: React.FC<{
  attachments: ChatAttachment[];
  onRemove: (index: number) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(({ attachments, onRemove, onPreviewImage }) => {
  if (attachments.length === 0) return null;
  return (
    <div className="composer-attachments">
      {attachments.map((att, idx) => {
        const key = att.id || `${att.name}-${idx}`;
        const imgSrc =
          att.kind === 'image' && att.data
            ? att.data.startsWith('data:')
              ? att.data
              : `data:${att.mimeType || 'image/png'};base64,${att.data}`
            : null;
        return (
          <div key={key} className="composer-attach-chip">
            {imgSrc ? (
              onPreviewImage ? (
                <button
                  type="button"
                  title={`预览大图：${att.name}`}
                  aria-label={`预览图片 ${att.name}`}
                  style={{
                    display: 'inline-flex',
                    padding: 0,
                    borderRadius: 4,
                    cursor: 'zoom-in',
                    flexShrink: 0,
                  }}
                  onClick={() => onPreviewImage(imgSrc, att.name)}
                >
                  <img src={imgSrc} alt={att.name} className="composer-attach-thumb" />
                </button>
              ) : (
                <img src={imgSrc} alt={att.name} className="composer-attach-thumb" />
              )
            ) : (
              <IconFile size={12.5} />
            )}
            <OverflowFadeText className="composer-attach-name" title={att.path || att.name}>
              {att.name}
            </OverflowFadeText>
            <button
              type="button"
              className="composer-attach-remove"
              title="移除附件"
              onClick={() => onRemove(idx)}
            >
              <IconClose size={10} />
            </button>
          </div>
        );
      })}
    </div>
  );
});
