import React from 'react';
import {
  DEFAULT_MODE,
  type AcpMode,
  type AppSettings,
  type AskOption,
  type Jam,
} from '../../../shared/protocol';
import { IconCheck } from '../Icons';

export interface PermissionModeOptionMeta {
  value: AcpMode;
  label: string;
  shortLabel: string;
  desc: string;
}

export const PERMISSION_MODE_OPTIONS: PermissionModeOptionMeta[] = [
  {
    value: 'auto',
    label: '全自动',
    shortLabel: '全自动',
    desc: '自动放行文件修改、只读查阅与工具调用',
  },
  {
    value: 'accept-edits',
    label: '自动允许编辑',
    shortLabel: '允许编辑',
    desc: '自动读写与修改文件，执行终端命令需确认',
  },
  {
    value: 'default',
    label: '每次确认',
    shortLabel: '每次确认',
    desc: '敏感写入与命令执行前均弹出审批确认',
  },
  {
    value: 'plan',
    label: '只读规划',
    shortLabel: '只读规划',
    desc: '仅自动放行只读查阅，修改与命令需审批',
  },
];

export function resolveEffectiveAcpMode(
  jam?: Pick<Jam, 'acpMode'> | null,
  settings?: Pick<AppSettings, 'defaultMode'> | null,
): string {
  const fromJam = (jam?.acpMode ?? '').trim();
  if (fromJam) return fromJam;
  const fromSettings = (settings?.defaultMode ?? '').trim();
  if (fromSettings) return fromSettings;
  return DEFAULT_MODE;
}

export function getPermissionModeMeta(mode?: string | null): {
  value: string;
  label: string;
  shortLabel: string;
  desc: string;
} {
  const clean = (mode ?? '').trim();
  const normalized = clean.toLowerCase();
  const found = PERMISSION_MODE_OPTIONS.find((item) => item.value === normalized);
  if (found) return found;
  if (!clean) {
    return PERMISSION_MODE_OPTIONS[1];
  }
  return {
    value: clean,
    label: clean,
    shortLabel: clean,
    desc: '当前会话权限模式',
  };
}

export function formatPermissionOptionMeta(opt: AskOption): {
  label: string;
  isAlways: boolean;
  decision: 'approve' | 'reject';
} {
  const rawName = (opt.name ?? '').trim();
  const lowName = rawName.toLowerCase();
  const kind = (opt.kind ?? '').trim().toLowerCase();
  const id = (opt.optionId ?? '').trim().toLowerCase();

  const isReject =
    kind.includes('reject') ||
    kind.includes('deny') ||
    kind.includes('cancel') ||
    id.includes('reject') ||
    id.includes('deny') ||
    id.includes('cancel') ||
    lowName === 'deny' ||
    lowName === 'reject' ||
    lowName === 'cancel' ||
    lowName.startsWith('deny ') ||
    lowName.startsWith('reject ') ||
    rawName.includes('拒绝') ||
    rawName.includes('取消') ||
    rawName.includes('驳回');

  if (isReject) {
    let label = rawName || '拒绝';
    if (
      lowName === 'reject' ||
      lowName === 'deny' ||
      lowName === 'deny once' ||
      lowName === 'reject once' ||
      lowName === 'no' ||
      lowName === 'decline'
    ) {
      label = '拒绝';
    } else if (lowName.includes('always') && (lowName.includes('reject') || lowName.includes('deny'))) {
      label = '始终拒绝';
    } else if (lowName === 'cancel') {
      label = '取消';
    } else if (lowName === 'skip') {
      label = '跳过';
    }
    return { label, isAlways: false, decision: 'reject' };
  }

  const isAlways =
    kind === 'allow_always' ||
    kind.includes('always') ||
    id === 'allow_always' ||
    id.includes('always') ||
    lowName.includes('always') ||
    lowName.includes('for this session') ||
    lowName.includes('in this session') ||
    rawName.includes('始终') ||
    rawName.includes('总是') ||
    rawName.includes('本会话记住');

  if (isAlways) {
    const looksEnglish = /^[a-z0-9\s\-_./()]+$/i.test(rawName);
    const label = !rawName || looksEnglish ? '始终允许此类' : rawName;
    return {
      label,
      isAlways: true,
      decision: 'approve',
    };
  }

  if (
    kind === 'allow_once' ||
    kind === 'allow' ||
    id === 'allow_once' ||
    id === 'allow' ||
    lowName === 'allow' ||
    lowName === 'allow once' ||
    lowName === 'approve' ||
    lowName === 'approve once' ||
    lowName === 'yes'
  ) {
    return {
      label: rawName && /[\u4e00-\u9fa5]/.test(rawName) ? rawName : '允许一次',
      isAlways: false,
      decision: 'approve',
    };
  }

  if (lowName === 'skip') {
    return { label: '跳过', isAlways: false, decision: 'reject' };
  }

  const genericEnglishApprovals = new Set([
    'allow',
    'approve',
    'confirm',
    'ok',
    'proceed',
    'continue',
    'grant',
    'accept',
    'run',
    'execute',
  ]);
  return {
    label: !rawName || genericEnglishApprovals.has(lowName) ? '允许' : rawName,
    isAlways: false,
    decision: 'approve',
  };
}

export function inferAskOptionDecisionEnhanced(opt: AskOption): 'approve' | 'reject' {
  return formatPermissionOptionMeta(opt).decision;
}

export interface PermissionModeRadioGroupProps {
  value: string;
  onChange: (nextMode: AcpMode) => void;
  disabled?: boolean;
  ariaLabel?: string;
}

export const PermissionModeRadioGroup: React.FC<PermissionModeRadioGroupProps> = ({
  value,
  onChange,
  disabled = false,
  ariaLabel = '执行权限模式',
}) => {
  const normalized = (value ?? '').trim().toLowerCase() || DEFAULT_MODE;
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
        gap: 6,
      }}
    >
      {PERMISSION_MODE_OPTIONS.map((opt) => {
        const checked = normalized === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={disabled}
            onClick={() => onChange(opt.value)}
            style={{
              textAlign: 'left',
              padding: '7px 9px',
              borderRadius: 6,
              border: `0.5px solid ${checked ? 'var(--primary-border)' : 'var(--border-2)'}`,
              background: checked ? 'var(--primary-soft)' : 'var(--bg-secondary)',
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
              transition: 'border-color 110ms ease, background 110ms ease',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <span
                style={{
                  fontSize: 12.5,
                  fontWeight: checked ? 600 : 500,
                  color: checked ? 'var(--primary)' : 'var(--fg-primary)',
                }}
              >
                {opt.label}
              </span>
              {checked && <IconCheck size={12} />}
            </div>
            <span style={{ fontSize: 11, color: 'var(--fg-tertiary)', lineHeight: 1.35 }}>
              {opt.desc}
            </span>
          </button>
        );
      })}
    </div>
  );
};
