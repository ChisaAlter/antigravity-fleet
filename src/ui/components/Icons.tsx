import React, { useEffect, useId, useRef, useState } from 'react';
import {
  AVATAR_PRESETS,
  parseCaptainAvatarSpec,
  type AvatarIconKey,
} from '../../shared/protocol';
import { bridge } from '../bridge';

export interface IconProps {
  size?: number;
  className?: string;
}

export const IconSidebar: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none">
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M9 6V18H18C19.1046 18 20 17.1046 20 16V8C20 6.89543 19.1046 6 18 6H9ZM2 8C2 5.79086 3.79086 4 6 4H18C20.2091 4 22 5.79086 22 8V16C22 18.2091 20.2091 20 18 20H6C3.79086 20 2 18.2091 2 16V8Z"
      fill="currentColor"
    />
  </svg>
);

export const IconRightPanel: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none">
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M15 6V18H6C4.89543 18 4 17.1046 4 16V8C4 6.89543 4.89543 6 6 6H15ZM22 8C22 5.79086 20.2091 4 18 4H6C3.79086 4 2 5.79086 2 8V16C2 18.2091 3.79086 20 6 20H18C20.2091 20 22 18.2091 22 16V8Z"
      fill="currentColor"
    />
  </svg>
);

export const IconPlus: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
    <path d="M12 5.5V18.5M5.5 12H18.5" />
  </svg>
);

export const IconNewThread: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 5H7C5.34315 5 4 6.34315 4 8V17C4 18.6569 5.34315 20 7 20H16C17.6569 20 19 18.6569 19 17V12" />
    <path d="M18.5 3.5L20.5 5.5L12.5 13.5L9.5 14.5L10.5 11.5L18.5 3.5Z" />
  </svg>
);

export const IconClose: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M7 7L17 17M17 7L7 17" />
  </svg>
);

export const IconChevLeft: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13.5 16L10.2 12.7C9.8 12.3 9.8 11.7 10.2 11.3L13.5 8" />
  </svg>
);

export const IconChevRight: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10.5 16L13.8 12.7C14.2 12.3 14.2 11.7 13.8 11.3L10.5 8" />
  </svg>
);

export const IconChevDown: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 10L11.3 14.3C11.7 14.7 12.3 14.7 12.7 14.3L17 10" />
  </svg>
);

export const IconChevUp: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 14L11.3 9.7C11.7 9.3 12.3 9.3 12.7 9.7L17 14" />
  </svg>
);

export const IconMoreH: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none">
    <circle cx="5" cy="12" r="1.5" fill="currentColor" />
    <circle cx="12" cy="12" r="1.5" fill="currentColor" />
    <circle cx="19" cy="12" r="1.5" fill="currentColor" />
  </svg>
);

export const IconSplit: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <line x1="12" y1="4.5" x2="12" y2="19.5" />
  </svg>
);

export const IconSettings: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
);

export const IconThread: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4.5" width="17" height="14" rx="2.5" />
    <path d="M8 9.5h8M8 13.5h5" />
  </svg>
);

export const IconBranch: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="6" cy="6" r="2" />
    <circle cx="6" cy="18" r="2" />
    <circle cx="18" cy="18" r="2" />
    <path d="M6 8V16" />
    <path d="M13 6H15C16.6569 6 18 7.34315 18 9V16" />
    <path d="M14 4L12 6L14 8" />
  </svg>
);

/* Antigravity signature right arrow inside circular send button */
export const IconSend: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12H19M13 6L19 12L13 18" />
  </svg>
);

export const IconStop: React.FC<IconProps> = ({ size = 11, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
    <rect x="5" y="5" width="14" height="14" rx="3" />
  </svg>
);

export const IconOverview: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none">
    <circle cx="5.5" cy="7.5" r="1.25" fill="currentColor" />
    <path d="M10 7.5H19" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    <circle cx="5.5" cy="12" r="1.25" fill="currentColor" />
    <path d="M10 12H19" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    <circle cx="5.5" cy="16.5" r="1.25" fill="currentColor" />
    <path d="M10 16.5H19" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);

export const IconFolder: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7C3 5.89543 3.89543 5 5 5H9.58579C9.851 5 10.1054 5.10536 10.2929 5.29289L12 7H19C20.1046 7 21 7.89543 21 9V17C21 18.1046 20.1046 19 19 19H5C3.89543 19 3 18.1046 3 17V7Z" />
  </svg>
);

export const IconFolderPlus: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7C3 5.89543 3.89543 5 5 5H9.58579C9.851 5 10.1054 5.10536 10.2929 5.29289L12 7H19C20.1046 7 21 7.89543 21 9V17C21 18.1046 20.1046 19 19 19H5C3.89543 19 3 18.1046 3 17V7Z" />
    <path d="M12 10.5V15.5M9.5 13H14.5" />
  </svg>
);

export const IconShield: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3L4.5 6.2V11.5C4.5 16.4 7.7 20.5 12 21.8C16.3 20.5 19.5 16.4 19.5 11.5V6.2L12 3Z" />
  </svg>
);

export const IconCopy: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4C2.89543 15 2 14.1046 2 13V4C2 2.89543 2.89543 2 4 2H13C14.1046 2 15 2.89543 15 4V5" />
  </svg>
);

export const IconRefresh: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M23 4v6h-6" />
    <path d="M1 20v-6h6" />
    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
  </svg>
);

export const IconCheck: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12.5L9.5 17L19 7" />
  </svg>
);

export const IconTrash: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 7H20" />
    <path d="M9 7V4.5C9 3.94772 9.44772 3.5 10 3.5H14C14.5523 3.5 15 3.94772 15 4.5V7" />
    <path d="M6.5 7L7.4 19.2C7.44 19.93 8.05 20.5 8.79 20.5H15.21C15.95 20.5 16.56 19.93 16.6 19.2L17.5 7" />
  </svg>
);

export const IconEdit: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M16.862 3.487a2.1 2.1 0 0 1 2.97 2.97L7.5 18.79 3 20l1.21-4.5L16.862 3.487Z" />
  </svg>
);

export const IconSearch: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="11" cy="11" r="6.8" />
    <path d="M16.2 16.2L20.5 20.5" />
  </svg>
);

export const IconArchive: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="4.5" rx="1.5" />
    <path d="M5 8.5V18.5C5 19.6046 5.89543 20.5 7 20.5H17C18.1046 20.5 19 19.6046 19 18.5V8.5" />
    <path d="M10 13H14" />
  </svg>
);

export const IconAlertCircle: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 8V12.5" />
    <circle cx="12" cy="16" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

export const IconModel: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3L14.6 8.6L20.5 9.4L16.2 13.6L17.3 19.5L12 16.6L6.7 19.5L7.8 13.6L3.5 9.4L9.4 8.6L12 3Z" />
  </svg>
);

export const IconHelm: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="6" />
    <circle cx="12" cy="12" r="2.1" fill="currentColor" stroke="none" />
    <path d="M12 2.6V6M12 18V21.4M2.6 12H6M18 12H21.4" />
    <path d="M5.4 5.4L7.7 7.7M16.3 16.3L18.6 18.6M18.6 5.4L16.3 7.7M7.7 16.3L5.4 18.6" />
    <path d="M4.2 15.2C6.4 16.4 9.5 16.3 13 14.9C16.6 13.5 19.2 11.4 20.1 9.6" strokeOpacity="0.55" strokeWidth="1.35" />
  </svg>
);

export const IconBrandBadge: React.FC<IconProps> = ({ size = 20, className }) => {
  const uid = useId().replace(/:/g, '');
  const bgId = `agy-brand-bg-${uid}`;
  const glowId = `agy-brand-glow-${uid}`;
  const coreId = `agy-brand-core-${uid}`;
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={bgId} x1="8" y1="4" x2="56" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#14224b" />
          <stop offset="55%" stopColor="#0d1734" />
          <stop offset="100%" stopColor="#070c1b" />
        </linearGradient>
        <radialGradient id={glowId} cx="0.28" cy="0.22" r="0.72">
          <stop offset="0%" stopColor="#5c7cfa" stopOpacity="0.55" />
          <stop offset="100%" stopColor="#3b5bdb" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={coreId} cx="0.35" cy="0.3" r="0.7">
          <stop offset="0%" stopColor="#a5f3fc" />
          <stop offset="55%" stopColor="#38bdf8" />
          <stop offset="100%" stopColor="#3b5bdb" />
        </radialGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="15" fill={`url(#${bgId})`} />
      <rect x="2" y="2" width="60" height="60" rx="15" fill={`url(#${glowId})`} />
      <g stroke="#e8edff" strokeWidth="2.8" strokeLinecap="round">
        <line x1="18.5" y1="18.5" x2="45.5" y2="45.5" strokeWidth="2.1" strokeOpacity="0.88" />
        <line x1="45.5" y1="18.5" x2="18.5" y2="45.5" strokeWidth="2.1" strokeOpacity="0.88" />
        <line x1="32" y1="32" x2="32" y2="52" />
        <line x1="12" y1="32" x2="52" y2="32" />
        <line x1="32" y1="32" x2="32" y2="17" />
      </g>
      <circle cx="32" cy="32" r="13.5" stroke="#f1f5ff" strokeWidth="3.4" />
      <circle cx="32" cy="32" r="8.2" stroke="#74c0fc" strokeOpacity="0.78" strokeWidth="1.2" />
      <path d="M30.5 18.5L30 12.2C30 10.6 34 10.6 34 12.2L33.5 18.5Z" fill="#ffd43b" />
      <circle cx="32" cy="11.8" r="2.5" fill="#ffd43b" />
      <ellipse cx="32" cy="32" rx="22.5" ry="7.4" transform="rotate(-24 32 32)" stroke="#a5d8ff" strokeOpacity="0.82" strokeWidth="1.6" />
      <circle cx="51" cy="24.5" r="2.2" fill="#ffffff" />
      <circle cx="32" cy="32" r="5" fill="#0b132b" stroke="#eef2ff" strokeWidth="1.8" />
      <circle cx="32" cy="32" r="3.4" fill={`url(#${coreId})`} />
      <rect x="2.5" y="2.5" width="59" height="59" rx="14.5" stroke="#dbe4ff" strokeOpacity="0.24" strokeWidth="1" />
    </svg>
  );
};

/* Orbital Helm hero emblem (theme-aware subtle metallic ring + cobalt star core) */
export const IconAntigravityHelm: React.FC<{ size?: number }> = ({ size = 52 }) => {
  const uid = useId().replace(/:/g, '');
  const ringGrad = `agy-helm-ring-${uid}`;
  const orbitGrad = `agy-helm-orbit-${uid}`;
  const coreGrad = `agy-helm-core-${uid}`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={ringGrad} x1="16" y1="8" x2="48" y2="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--fg-primary, #18181b)" stopOpacity="0.72" />
          <stop offset="100%" stopColor="var(--fg-tertiary, #94949f)" stopOpacity="0.34" />
        </linearGradient>
        <linearGradient id={orbitGrad} x1="8" y1="42" x2="56" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--primary, #3b5bdb)" stopOpacity="0.14" />
          <stop offset="55%" stopColor="var(--primary, #3b5bdb)" stopOpacity="0.62" />
          <stop offset="100%" stopColor="var(--primary, #3b5bdb)" stopOpacity="0.18" />
        </linearGradient>
        <radialGradient id={coreGrad} cx="0.35" cy="0.3" r="0.75">
          <stop offset="0%" stopColor="#74c0fc" />
          <stop offset="55%" stopColor="var(--primary, #3b5bdb)" />
          <stop offset="100%" stopColor="#2b45b8" />
        </radialGradient>
      </defs>
      <g stroke={`url(#${ringGrad})`} strokeLinecap="round">
        <line x1="18" y1="18" x2="46" y2="46" strokeWidth="2.3" />
        <line x1="46" y1="18" x2="18" y2="46" strokeWidth="2.3" />
        <line x1="32" y1="9" x2="32" y2="55" strokeWidth="3.2" />
        <line x1="9" y1="32" x2="55" y2="32" strokeWidth="3.2" />
        <circle cx="32" cy="9" r="2.4" fill="var(--primary, #3b5bdb)" stroke="none" fillOpacity="0.85" />
        <circle cx="55" cy="32" r="2" fill={`url(#${ringGrad})`} stroke="none" />
        <circle cx="32" cy="55" r="2" fill={`url(#${ringGrad})`} stroke="none" />
        <circle cx="9" cy="32" r="2" fill={`url(#${ringGrad})`} stroke="none" />
      </g>
      <circle cx="32" cy="32" r="15.5" stroke={`url(#${ringGrad})`} strokeWidth="4" />
      <circle cx="32" cy="32" r="9.6" stroke="var(--primary, #3b5bdb)" strokeOpacity="0.28" strokeWidth="1.3" />
      <ellipse cx="32" cy="32" rx="25" ry="8.2" transform="rotate(-24 32 32)" stroke={`url(#${orbitGrad})`} strokeWidth="1.6" />
      <circle cx="52.6" cy="23.4" r="2.2" fill="var(--primary, #3b5bdb)" fillOpacity="0.82" />
      <circle cx="32" cy="32" r="5.2" fill={`url(#${coreGrad})`} />
    </svg>
  );
};

export const IconCompass: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 3.2V5M12 19V20.8M3.2 12H5M19 12H20.8" strokeOpacity="0.45" strokeWidth="1.4" />
    <path d="M15.4 8.6L10.3 10.3L8.6 15.4L13.7 13.7L15.4 8.6Z" />
    <path d="M15.4 8.6L10.3 10.3L13.7 13.7L15.4 8.6Z" fill="currentColor" fillOpacity="0.28" stroke="none" />
    <circle cx="12" cy="12" r="1.15" fill="currentColor" stroke="none" />
  </svg>
);

export const IconAnchor: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="5.2" r="2.1" />
    <path d="M12 7.3V20.5M8.2 10.2H15.8" />
    <path d="M4.8 13.5C4.8 17.5 8 20.5 12 20.5C16 20.5 19.2 17.5 19.2 13.5" />
    <path d="M4 14.4L5 12.8L6.6 14M20 14.4L19 12.8L17.4 14" />
  </svg>
);

export const IconOrbit: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="2.6" fill="currentColor" fillOpacity="0.25" />
    <circle cx="12" cy="12" r="2.6" />
    <ellipse cx="12" cy="12" rx="9.2" ry="4" transform="rotate(-28 12 12)" />
    <ellipse cx="12" cy="12" rx="9.2" ry="4" transform="rotate(28 12 12)" strokeOpacity="0.55" />
    <circle cx="19.3" cy="8.2" r="1.4" fill="currentColor" stroke="none" />
  </svg>
);

export const IconArrowDown: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 5V19M6 13L12 19L18 13" />
  </svg>
);

export const IconEffort: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13 3L5.5 13.5H12L11 21L18.5 10.5H12L13 3Z" />
  </svg>
);

export const IconInbox: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 13V6.5C4 5.39543 4.89543 4.5 6 4.5H18C19.1046 4.5 20 5.39543 20 6.5V13" />
    <path d="M4 13H8.2C8.6 13 8.96 13.22 9.14 13.58L9.86 15.02C10.04 15.38 10.4 15.6 10.8 15.6H13.2C13.6 15.6 13.96 15.38 14.14 15.02L14.86 13.58C15.04 13.22 15.4 13 15.8 13H20V17.5C20 18.6046 19.1046 19.5 18 19.5H6C4.89543 19.5 4 18.6046 4 17.5V13Z" />
  </svg>
);

export const IconCheckSquare: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="3.5" width="17" height="17" rx="3" />
    <path d="M8.5 12.2L10.9 14.6L15.8 9.5" />
  </svg>
);

export const IconActivity: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 12H7L9.8 5.5L14.2 18.5L17 12H21" />
  </svg>
);

export const IconBrain: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 5.5C9.8 4 6.5 4.8 5.7 7.4C4.2 8.2 3.5 10.1 4.2 11.8C3.6 13.5 4.4 15.5 6 16.3C6.5 18.4 8.6 19.8 10.8 19.3C11.3 19.2 11.7 19 12 18.7" />
    <path d="M12 5.5C14.2 4 17.5 4.8 18.3 7.4C19.8 8.2 20.5 10.1 19.8 11.8C20.4 13.5 19.6 15.5 18 16.3C17.5 18.4 15.4 19.8 13.2 19.3C12.7 19.2 12.3 19 12 18.7" />
    <path d="M12 5.5V18.7" />
    <path d="M8.5 9.5C9.4 9.5 10.1 10.1 10.1 11M15.5 9.5C14.6 9.5 13.9 10.1 13.9 11" />
  </svg>
);

export const IconClock: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12L15 14" />
  </svg>
);

export const IconUsers: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="9" cy="8.5" r="3" />
    <path d="M3.5 18.5C3.5 15.7 6 13.8 9 13.8C12 13.8 14.5 15.7 14.5 18.5" />
    <circle cx="16.5" cy="9.5" r="2.3" />
    <path d="M15.8 14.2C18.3 14.5 20.5 16.2 20.5 18.5" />
  </svg>
);

export const IconPause: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M9 6V18M15 6V18" />
  </svg>
);

export const IconPlay: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7.5 5.5L18.5 12L7.5 18.5V5.5Z" />
  </svg>
);

export const IconSparkles: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3L13.7 8.3L19 10L13.7 11.7L12 17L10.3 11.7L5 10L10.3 8.3L12 3Z" />
    <path d="M18.5 15.5L19.3 17.7L21.5 18.5L19.3 19.3L18.5 21.5L17.7 19.3L15.5 18.5L17.7 17.7L18.5 15.5Z" />
  </svg>
);

export const IconFile: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 3.5H14L19 8.5V19C19 20.1046 18.1046 21 17 21H7C5.89543 21 5 20.1046 5 19V5.5C5 4.39543 5.89543 3.5 7 3.5Z" />
    <path d="M14 3.5V8.5H19" />
  </svg>
);

export const IconUndo: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 14L4 9L9 4" />
    <path d="M4 9H14.5C17.5376 9 20 11.4624 20 14.5C20 17.5376 17.5376 20 14.5 20H11" />
  </svg>
);

export const IconCloud: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M17.5 19H7C4.79086 19 3 17.2091 3 15C3 13.0637 4.37655 11.4488 6.20445 11.0785C6.65249 7.64815 9.58302 5 13.125 5C16.922 5 20 8.07804 20 11.875C20 12.0185 19.9956 12.161 19.9869 12.3023C21.1749 12.8819 22 14.0992 22 15.5C22 17.433 20.433 19 18.5 19H17.5Z" />
  </svg>
);

export const IconExpand: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 3H21V9" />
    <path d="M9 21H3V15" />
    <path d="M21 3L14 10" />
    <path d="M3 21L10 14" />
  </svg>
);

export const IconCode: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M16 18L22 12L16 6" />
    <path d="M8 6L2 12L8 18" />
    <path d="M13.5 4.5L10.5 19.5" />
  </svg>
);

export const IconExternalLink: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 13V19C18 20.1046 17.1046 21 16 21H5C3.89543 21 3 20.1046 3 19V8C3 6.89543 3.89543 6 5 6H11" />
    <path d="M15 3H21V9" />
    <path d="M10 14L21 3" />
  </svg>
);

export const IconInfo: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 16V11.5" />
    <circle cx="12" cy="8" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

export const IconAlertTriangle: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10.29 3.86L1.82 18A2 2 0 0 0 3.55 21H20.45A2 2 0 0 0 22.18 18L13.71 3.86A2 2 0 0 0 10.29 3.86Z" />
    <path d="M12 9V13.5" />
    <circle cx="12" cy="17" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

/* --- Incremental v3 Icons --- */

export const IconImage: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <circle cx="9" cy="9.5" r="1.5" />
    <path d="M20.5 15.5L15.8 10.8L8 18.5" />
  </svg>
);

export const IconPaperclip: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21.44 11.05L12.25 20.24a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </svg>
);

export const IconTerminal: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="M7.5 9.5L10.5 12L7.5 14.5" />
    <path d="M12.5 14.5H16.5" />
  </svg>
);

export const IconDiff: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4" width="17" height="16" rx="2.5" />
    <path d="M9.5 9.5H14.5M12 7V12M9.5 15.5H14.5" />
  </svg>
);

export const IconSun: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="4" />
    <path d="M12 3V5M12 19V21M4.22 4.22L5.64 5.64M18.36 18.36L19.78 19.78M3 12H5M19 12H21M4.22 19.78L5.64 18.36M18.36 5.64L19.78 4.22" />
  </svg>
);

export const IconMoon: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.8 6.8 0 0 0 11 11z" />
  </svg>
);

export const IconMonitor: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M8.5 20H15.5M12 16V20" />
  </svg>
);

export const IconCommand: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3z" />
  </svg>
);

export const IconDrive: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 14.5L6.5 6.5C6.8 5.6 7.6 5 8.5 5H15.5C16.4 5 17.2 5.6 17.5 6.5L20 14.5" />
    <rect x="3.5" y="14.5" width="17" height="5" rx="2" />
    <circle cx="16.5" cy="17" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

export const IconGitMerge: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="18" cy="18" r="2.5" />
    <circle cx="6" cy="6" r="2.5" />
    <path d="M6 8.5V19.5" />
    <path d="M6 8.5C6 12.5 9.5 18 15.5 18" />
  </svg>
);

export const IconBeacon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="8.5" r="1.9" fill="currentColor" stroke="none" />
    <path d="M8.6 5.4a4.8 4.8 0 0 0 0 6.2M15.4 5.4a4.8 4.8 0 0 1 0 6.2" />
    <path d="M5.7 3.3a8.5 8.5 0 0 0 0 10.4M18.3 3.3a8.5 8.5 0 0 1 0 10.4" strokeOpacity="0.55" />
    <path d="M9.8 11.8L8.2 20.5H15.8L14.2 11.8" />
    <path d="M6.5 20.5H17.5" />
  </svg>
);

export const IconRadar: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="5" strokeOpacity="0.5" />
    <path d="M12 12L18.2 5.8" />
    <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="16.2" cy="14.4" r="1.25" fill="currentColor" stroke="none" />
  </svg>
);

export const IconCpu: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <rect x="6" y="6" width="12" height="12" rx="2.2" />
    <rect x="9.5" y="9.5" width="5" height="5" rx="0.8" fill="currentColor" fillOpacity="0.22" />
    <path d="M9.5 3V6M14.5 3V6M9.5 18V21M14.5 18V21M3 9.5H6M3 14.5H6M18 9.5H21M18 14.5H21" />
  </svg>
);

export const IconRocket: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M19.5 4.5C16.2 4.3 12.2 6.4 9.1 10.1L13.9 14.9C17.6 11.8 19.7 7.8 19.5 4.5Z" />
    <path d="M9.1 10.1L5.4 10.8L4.1 13.4L7.7 13.7" />
    <path d="M13.9 14.9L13.2 18.6L10.6 19.9L10.3 16.3" />
    <circle cx="14.5" cy="9.5" r="1.35" fill="currentColor" stroke="none" />
    <path d="M7.6 16.4L4.6 19.4" />
  </svg>
);

export const IconBolt: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13 2.8L5.2 13.2H11.6L10.6 21.2L18.8 10.8H12.4L13 2.8Z" fill="currentColor" fillOpacity="0.16" />
  </svg>
);

export const IconLayers: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3.5L3.5 8L12 12.5L20.5 8L12 3.5Z" />
    <path d="M3.5 12L12 16.5L20.5 12" />
    <path d="M3.5 16L12 20.5L20.5 16" />
  </svg>
);

export const IconCube: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3L19.8 7.5V16.5L12 21L4.2 16.5V7.5L12 3Z" />
    <path d="M12 12L19.8 7.5M12 12L4.2 7.5M12 12V21" />
  </svg>
);

export const IconTelescope: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4.5 13.2L16.8 5.2L19.5 9.4L7.2 17.4L4.5 13.2Z" />
    <path d="M13.5 7.4L16.2 11.6" />
    <path d="M11 14.8L8.2 20.5M11 14.8L13.8 20.5M11 14.8V20.5" />
  </svg>
);

export const IconPin: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15.5 4.5L19.5 8.5L15 13V16L12.5 13.5L8.5 17.5L6.5 15.5L10.5 11.5L8 9H11L15.5 4.5Z" />
    <path d="M4.5 19.5L8.5 15.5" />
  </svg>
);

export const IconTag: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3H5A2 2 0 0 0 3 5V12L11.5 20.5A2 2 0 0 0 14.3 20.5L20.5 14.3A2 2 0 0 0 20.5 11.5L12 3Z" />
    <circle cx="7.5" cy="7.5" r="1.2" fill="currentColor" stroke="none" />
  </svg>
);

export const IconUpload: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 15V4M7.5 8.5L12 4L16.5 8.5" />
    <path d="M4 15.5V18A2 2 0 0 0 6 20H18A2 2 0 0 0 20 18V15.5" />
  </svg>
);

export const IconPalette: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3.5A8.5 8.5 0 1 0 20.5 12C20.5 13.7 19.1 14.5 17.5 14.5H15.2A1.7 1.7 0 0 0 13.6 16.8C13.9 17.6 14 18.6 13.3 19.5A8.5 8.5 0 0 0 12 3.5Z" />
    <circle cx="8" cy="10" r="1" fill="currentColor" stroke="none" />
    <circle cx="11.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
    <circle cx="15.5" cy="9.5" r="1" fill="currentColor" stroke="none" />
  </svg>
);

export type AvatarPresetKey = AvatarIconKey;

export const AVATAR_PRESET_KEYS: AvatarPresetKey[] = AVATAR_PRESETS.map((p) => p.id);

export const AVATAR_PRESET_LABELS: Record<AvatarPresetKey, string> = AVATAR_PRESETS.reduce(
  (acc, item) => {
    acc[item.id] = item.label;
    return acc;
  },
  {} as Record<AvatarPresetKey, string>,
);

export const AVATAR_PRESET_ICONS: Record<AvatarIconKey, React.FC<IconProps>> = {
  helm: IconHelm,
  compass: IconCompass,
  anchor: IconAnchor,
  orbit: IconOrbit,
  spark: IconSparkles,
  beacon: IconBeacon,
  radar: IconRadar,
  shield: IconShield,
  terminal: IconTerminal,
  cpu: IconCpu,
  rocket: IconRocket,
  bolt: IconBolt,
  branch: IconBranch,
  layers: IconLayers,
  cube: IconCube,
  telescope: IconTelescope,
};

export type CaptainAvatarStatus = 'working' | 'needs_you' | 'paused' | 'idle';

export interface CaptainAvatarProps {
  avatar?: string | null;
  name: string;
  size?: number;
  accentColor?: string | null;
  status?: CaptainAvatarStatus;
  className?: string;
}

export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  try {
    if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
      const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      const parts: string[] = [];
      for (const item of seg.segment(text)) {
        parts.push(item.segment);
      }
      return parts;
    }
  } catch {
    // fallback below
  }
  return Array.from(text);
}

/** Extract 1–2 concise display characters from a Captain name. */
export function extractCaptainInitials(name: string, maxChars = 2): string {
  const clean = (name || '').trim();
  if (!clean) return 'C';
  const words = clean.split(/[\s\-_/·]+/).filter(Boolean);
  if (words.length >= 2 && maxChars >= 2) {
    const first = splitGraphemes(words[0])[0] ?? '';
    const second = splitGraphemes(words[1])[0] ?? '';
    const combined = `${first}${second}`.toUpperCase();
    if (combined) return combined;
  }
  const graphemes = splitGraphemes(clean);
  if (graphemes.length === 0) return 'C';
  return graphemes.slice(0, Math.max(1, maxChars)).join('').toUpperCase();
}

interface ParsedRgb {
  r: number;
  g: number;
  b: number;
  hex: string;
}

export function parseHexColor(raw?: string | null): ParsedRgb | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(trimmed);
  if (!match) return null;
  const digits = match[1];
  const full =
    digits.length === 3
      ? `${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`
      : digits;
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  return { r, g, b, hex: `#${full.toLowerCase()}` };
}

function mixRgb(rgb: ParsedRgb, target: number, ratio: number): string {
  const r = Math.round(rgb.r + (target - rgb.r) * ratio);
  const g = Math.round(rgb.g + (target - rgb.g) * ratio);
  const b = Math.round(rgb.b + (target - rgb.b) * ratio);
  return `rgb(${r}, ${g}, ${b})`;
}

function getContrastForeground(rgb: ParsedRgb): string {
  const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
  return luminance >= 0.65 ? '#18181b' : '#ffffff';
}

function resolveAvatarAssetUrl(urlPath: string): string {
  const endpoint = bridge.getState().endpoint;
  if (typeof window !== 'undefined') {
    const { protocol, hostname, port } = window.location;
    const isLocalOrigin =
      (protocol === 'http:' || protocol === 'https:') &&
      (hostname === '127.0.0.1' || hostname === 'localhost');
    if (isLocalOrigin && (!endpoint?.port || port === String(endpoint.port))) {
      return urlPath;
    }
  }
  if (endpoint?.port) {
    return `http://127.0.0.1:${endpoint.port}${urlPath}`;
  }
  return urlPath;
}

export const CaptainAvatar: React.FC<CaptainAvatarProps> = ({
  avatar,
  name,
  size = 28,
  accentColor,
  status,
  className,
}) => {
  const radius = size >= 36 ? 10 : size >= 28 ? 8 : size >= 20 ? 6 : 5;
  const iconSize = Math.round(size * 0.56);
  const spec = parseCaptainAvatarSpec(avatar);
  const resolvedAssetUrl = spec.kind === 'asset' ? resolveAvatarAssetUrl(spec.url) : null;
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [imgStatus, setImgStatus] = useState<'loading' | 'loaded' | 'error'>('loading');

  useEffect(() => {
    if (!resolvedAssetUrl) return;
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setImgStatus('loaded');
    } else {
      setImgStatus('loading');
    }
  }, [resolvedAssetUrl]);

  const parsedAccent = parseHexColor(accentColor);
  const trimmedAccent = (accentColor ?? '').trim();
  const fallbackInitial = extractCaptainInitials(name, 1);

  const renderInitialContent = (text?: string) => {
    const displayText = text ? splitGraphemes(text).slice(0, 2).join('') : fallbackInitial;
    const graphemeCount = splitGraphemes(displayText).length;
    const fontSize =
      graphemeCount >= 2 ? Math.max(8, Math.round(size * 0.36)) : Math.max(9, Math.round(size * 0.45));
    return (
      <span
        className="captain-avatar-initial"
        style={{
          fontSize,
          lineHeight: 1,
          letterSpacing: graphemeCount >= 2 ? '-0.02em' : undefined,
        }}
      >
        {displayText}
      </span>
    );
  };

  let inner: React.ReactNode;
  let badgeStyle: React.CSSProperties = {
    width: size,
    height: size,
    borderRadius: radius,
  };

  if (spec.kind === 'asset' && resolvedAssetUrl && imgStatus !== 'error') {
    inner = (
      <>
        {imgStatus !== 'loaded' && renderInitialContent()}
        <img
          ref={imgRef}
          src={resolvedAssetUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          className={`captain-avatar-img ${imgStatus === 'loaded' ? 'is-loaded' : ''}`}
          onLoad={() => setImgStatus('loaded')}
          onError={() => setImgStatus('error')}
        />
      </>
    );
    if (parsedAccent) {
      badgeStyle = {
        ...badgeStyle,
        borderColor: `rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.55)`,
        boxShadow: `0 0 0 1px rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.2), 0 2px 8px rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.18)`,
      };
    } else if (trimmedAccent) {
      badgeStyle = { ...badgeStyle, borderColor: trimmedAccent };
    }
  } else if (spec.kind === 'preset') {
    const PresetIcon = AVATAR_PRESET_ICONS[spec.id] ?? IconHelm;
    inner = <PresetIcon size={iconSize} />;
    if (parsedAccent) {
      badgeStyle = {
        ...badgeStyle,
        background: `rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.14)`,
        color: parsedAccent.hex,
        borderColor: `rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.34)`,
        boxShadow: `0 2px 8px rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.14)`,
      };
    } else if (trimmedAccent) {
      badgeStyle = {
        ...badgeStyle,
        color: trimmedAccent,
        borderColor: trimmedAccent,
      };
    } else {
      badgeStyle = {
        ...badgeStyle,
        background: spec.preset.bg,
        color: spec.preset.color,
        borderColor: `${spec.preset.color}33`,
      };
    }
  } else if (spec.kind === 'emoji') {
    const emojiChars = splitGraphemes(spec.emoji).length;
    const emojiSize =
      emojiChars >= 2 ? Math.max(10, Math.round(size * 0.42)) : Math.max(11, Math.round(size * 0.54));
    inner = (
      <span className="captain-avatar-emoji" style={{ fontSize: emojiSize, lineHeight: 1 }}>
        {spec.emoji}
      </span>
    );
    if (parsedAccent) {
      badgeStyle = {
        ...badgeStyle,
        background: `rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.15)`,
        borderColor: `rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.36)`,
        boxShadow: `0 2px 8px rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.14)`,
      };
    } else if (trimmedAccent) {
      badgeStyle = { ...badgeStyle, borderColor: trimmedAccent };
    } else {
      badgeStyle = {
        ...badgeStyle,
        background: 'var(--bg-secondary)',
        borderColor: 'var(--border-primary)',
      };
    }
  } else {
    // 'initial' or failed 'asset' fallback
    const initialText = spec.kind === 'initial' ? spec.text : undefined;
    inner = renderInitialContent(initialText);
    if (parsedAccent) {
      badgeStyle = {
        ...badgeStyle,
        background: `linear-gradient(145deg, ${mixRgb(parsedAccent, 255, 0.14)} 0%, ${parsedAccent.hex} 100%)`,
        color: getContrastForeground(parsedAccent),
        borderColor: `rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.55)`,
        boxShadow: `0 2px 8px rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.22)`,
      };
    } else if (trimmedAccent) {
      badgeStyle = {
        ...badgeStyle,
        background: trimmedAccent,
        color: '#ffffff',
        borderColor: trimmedAccent,
      };
    }
  }

  const badge = (
    <span
      className={`captain-avatar-badge ${!status && className ? className : ''}`}
      style={badgeStyle}
    >
      {inner}
    </span>
  );

  if (!status) {
    return badge;
  }

  const dotSize = Math.max(6, Math.min(13, Math.round(size * 0.34)));
  const statusLabel =
    status === 'working'
      ? '执行中'
      : status === 'needs_you'
        ? '待处理'
        : status === 'paused'
          ? '已暂停'
          : '空闲待命';

  return (
    <span
      className={`captain-avatar-wrap is-status-${status} ${className ?? ''}`}
      style={{ width: size, height: size, borderRadius: radius }}
      data-status={status}
      aria-label={`${name}（${statusLabel}）`}
    >
      {badge}
      <span
        className={`captain-avatar-status-dot is-${status}`}
        style={{
          width: dotSize,
          height: dotSize,
        }}
        title={statusLabel}
      >
        {status === 'paused' && size >= 24 && (
          <IconPause size={Math.max(6, Math.round(dotSize * 0.62))} />
        )}
      </span>
    </span>
  );
};

export const DotMatrix3x3: React.FC<{ small?: boolean }> = ({ small }) => (
  <span className={`dot-matrix-3x3 ${small ? 'sm' : ''}`} aria-label="运行中">
    <span />
    <span />
    <span />
    <span />
    <span />
    <span />
    <span />
    <span />
    <span />
  </span>
);

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

let sharedTickListeners = new Set<() => void>();
let sharedTickInterval: number | null = null;
let sharedTickNow = Date.now();

function subscribeSecondTick(listener: () => void): () => void {
  sharedTickListeners.add(listener);
  if (sharedTickInterval === null && typeof window !== 'undefined') {
    sharedTickNow = Date.now();
    sharedTickInterval = window.setInterval(() => {
      sharedTickNow = Date.now();
      for (const cb of sharedTickListeners) {
        cb();
      }
    }, 1000);
  }
  return () => {
    sharedTickListeners.delete(listener);
    if (sharedTickListeners.size === 0 && sharedTickInterval !== null && typeof window !== 'undefined') {
      window.clearInterval(sharedTickInterval);
      sharedTickInterval = null;
    }
  };
}

export const LiveTimer: React.FC<{ startedAt: string | null }> = React.memo(({ startedAt }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt) return;
    setNow(sharedTickNow);
    return subscribeSecondTick(() => setNow(sharedTickNow));
  }, [startedAt]);

  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return null;
  const sec = Math.max(0, Math.floor((now - start) / 1000));
  if (sec < 60) return <span className="live-timer">{sec}s</span>;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return (
    <span className="live-timer">
      {min}m{rem}s
    </span>
  );
});
