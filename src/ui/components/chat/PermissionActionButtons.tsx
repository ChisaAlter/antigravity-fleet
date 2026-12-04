import React from 'react';
import type { AskAnswer, AskOption, PendingAsk } from '../../../shared/protocol';
import { formatAltShortcut } from '../../platform';
import { IconShield } from '../Icons';
import { formatPermissionOptionMeta } from './PermissionModePicker';
import { isHighRiskPermission } from './toolDisplay';

export interface PermissionActionButtonsProps {
  ask: PendingAsk;
  busy?: boolean;
  variant: 'chat' | 'inbox' | 'compact';
  note?: string;
  showShortcuts?: boolean;
  currentMode?: string;
  switchingToAuto?: boolean;
  onRespond: (answer: AskAnswer) => Promise<void> | void;
  onSwitchToAuto?: () => Promise<void> | void;
}

export function pickPrimaryApproveOption(ask: PendingAsk): AskOption | null {
  if (!ask.options || ask.options.length === 0) return null;
  const highRisk = isHighRiskPermission(ask);
  const canGrantSession = ask.allowSessionGrant ?? !highRisk;
  const visible = ask.options.filter((opt) => {
    const meta = formatPermissionOptionMeta(opt);
    return !((highRisk || !canGrantSession) && meta.decision === 'approve' && meta.isAlways);
  });
  const once = visible.find((opt) => {
    const meta = formatPermissionOptionMeta(opt);
    return meta.decision === 'approve' && !meta.isAlways;
  });
  if (once) return once;
  const anyApprove = visible.find((opt) => formatPermissionOptionMeta(opt).decision === 'approve');
  return anyApprove ?? visible[0] ?? null;
}

function getButtonClass(
  variant: 'chat' | 'inbox' | 'compact',
  role: 'allow' | 'allow-always' | 'deny' | 'neutral',
): string {
  if (variant === 'chat') {
    if (role === 'allow') return 'acp-permission-btn allow';
    if (role === 'allow-always') return 'acp-permission-btn allow-secondary';
    if (role === 'deny') return 'acp-permission-btn deny';
    return 'acp-permission-btn';
  }
  const base = variant === 'compact' ? 'capy-rp-mini-btn' : 'btn sm';
  if (role === 'allow') return `${base} primary`;
  if (role === 'deny') return `${base} danger`;
  return base;
}

export const PermissionActionButtons: React.FC<PermissionActionButtonsProps> = ({
  ask,
  busy = false,
  variant,
  note,
  showShortcuts = false,
  currentMode,
  switchingToAuto = false,
  onRespond,
  onSwitchToAuto,
}) => {
  const highRisk = isHighRiskPermission(ask);
  const canGrantSession = !highRisk && (ask.allowSessionGrant ?? true);
  const cleanNote = note?.trim() ? note.trim() : undefined;
  const disabled = busy || switchingToAuto;
  const options = ask.options ?? [];
  const kbdCls = variant === 'chat' || variant === 'inbox' ? 'ask-kbd' : 'ask-kbd';

  if (options.length > 0) {
    const visibleOptions = options.filter((opt) => {
      const meta = formatPermissionOptionMeta(opt);
      return !(!canGrantSession && meta.decision === 'approve' && meta.isAlways);
    });
    const primaryApprove =
      visibleOptions.find((opt) => {
        const meta = formatPermissionOptionMeta(opt);
        return meta.decision === 'approve' && !meta.isAlways;
      }) ??
      visibleOptions.find((opt) => formatPermissionOptionMeta(opt).decision === 'approve');
    const primaryDeny = visibleOptions.find(
      (opt) => formatPermissionOptionMeta(opt).decision === 'reject',
    );
    const hasAlwaysApproveOption = visibleOptions.some((opt) => {
      const meta = formatPermissionOptionMeta(opt);
      return meta.decision === 'approve' && meta.isAlways;
    });

    return (
      <>
        {visibleOptions.map((opt) => {
          const meta = formatPermissionOptionMeta(opt);
          const decision = meta.decision === 'reject' ? 'deny' : 'approve';
          const isPrimaryApprove = opt === primaryApprove;
          const isPrimaryDeny = opt === primaryDeny;
          const role =
            decision === 'deny'
              ? 'deny'
              : meta.isAlways
                ? 'allow-always'
                : isPrimaryApprove
                  ? 'allow'
                  : 'neutral';
          const scopeHint =
            decision === 'deny'
              ? meta.isAlways
                ? '本次会话始终拒绝'
                : '仅本次拒绝'
              : meta.isAlways
                ? '批准本次并在本会话内自动放行同类工具'
                : '仅允许本次';
          return (
            <button
              key={opt.optionId}
              type="button"
              className={getButtonClass(variant, role)}
              disabled={disabled}
              title={opt.description || scopeHint}
              onClick={() =>
                void onRespond({
                  optionId: opt.optionId,
                  decision,
                  ...(decision === 'approve' && meta.isAlways && canGrantSession
                    ? { rememberScope: 'session_tool' as const }
                    : {}),
                  ...(cleanNote ? { note: cleanNote } : {}),
                })
              }
            >
              <span>{meta.label}</span>
              {showShortcuts && isPrimaryApprove && (
                <kbd className={kbdCls}>{formatAltShortcut('1')}</kbd>
              )}
              {showShortcuts && isPrimaryDeny && <kbd className={kbdCls}>Esc</kbd>}
            </button>
          );
        })}

        {canGrantSession && !hasAlwaysApproveOption && primaryApprove && (
          <button
            type="button"
            className={getButtonClass(variant, 'allow-always')}
            disabled={disabled}
            title="批准本次并在本会话内自动放行同类工具"
            onClick={() =>
              void onRespond({
                optionId: primaryApprove.optionId,
                decision: 'approve',
                rememberScope: 'session_tool',
                ...(cleanNote ? { note: cleanNote } : {}),
              })
            }
          >
            <span>始终允许此类</span>
          </button>
        )}

        {onSwitchToAuto && (currentMode ?? '').toLowerCase() !== 'auto' && (
          <button
            type="button"
            className={getButtonClass(variant, 'neutral')}
            disabled={disabled}
            title="将船长/当前会话切换为全自动模式并自动放行后续常规工具调用"
            onClick={() => void onSwitchToAuto()}
          >
            {variant === 'chat' && <IconShield size={12} />}
            <span>{switchingToAuto ? '切换中…' : '切为全自动'}</span>
          </button>
        )}
      </>
    );
  }

  return (
    <>
      <button
        type="button"
        className={getButtonClass(variant, 'allow')}
        disabled={disabled}
        title="仅允许本次"
        onClick={() =>
          void onRespond({
            decision: 'approve',
            ...(cleanNote ? { note: cleanNote } : {}),
          })
        }
      >
        <span>允许一次</span>
        {showShortcuts && <kbd className={kbdCls}>{formatAltShortcut('1')}</kbd>}
      </button>

      {!highRisk && (
        <button
          type="button"
          className={getButtonClass(variant, 'allow-always')}
          disabled={disabled}
          title="批准本次并在本会话内自动放行同类工具"
          onClick={() =>
            void onRespond({
              decision: 'approve',
              rememberScope: 'session_tool',
              ...(cleanNote ? { note: cleanNote } : {}),
            })
          }
        >
          <span>始终允许此类</span>
        </button>
      )}

      <button
        type="button"
        className={getButtonClass(variant, 'deny')}
        disabled={disabled}
        title="仅本次拒绝"
        onClick={() =>
          void onRespond({
            decision: 'deny',
            ...(cleanNote ? { note: cleanNote } : {}),
          })
        }
      >
        <span>拒绝</span>
        {showShortcuts && <kbd className={kbdCls}>Esc</kbd>}
      </button>

      {onSwitchToAuto && (currentMode ?? '').toLowerCase() !== 'auto' && (
        <button
          type="button"
          className={getButtonClass(variant, 'neutral')}
          disabled={disabled}
          title="将船长/当前会话切换为全自动模式并自动放行后续常规工具调用"
          onClick={() => void onSwitchToAuto()}
        >
          {variant === 'chat' && <IconShield size={12} />}
          <span>{switchingToAuto ? '切换中…' : '切为全自动'}</span>
        </button>
      )}
    </>
  );
};
