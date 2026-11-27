import React, { useEffect, useState } from 'react';
import { AVATAR_PRESETS, findAvatarPreset } from '../../shared/protocol';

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
    <circle cx="12" cy="12" r="6.5" />
    <circle cx="12" cy="12" r="2" />
    <path d="M12 2.5V5.5M12 18.5V21.5M2.5 12H5.5M18.5 12H21.5M5.3 5.3L7.4 7.4M16.6 16.6L18.7 18.7M18.7 5.3L16.6 7.4M7.4 16.6L5.3 18.7" />
  </svg>
);

/* Antigravity-style soft light-gray gradient monochrome helm emblem (~52px) */
export const IconAntigravityHelm: React.FC<{ size?: number }> = ({ size = 52 }) => (
  <svg width={size} height={size} viewBox="0 0 56 56" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="agy-helm-grad" x1="28" y1="4" x2="28" y2="52" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="var(--fg-tertiary, #9aa0a6)" stopOpacity="0.65" />
        <stop offset="100%" stopColor="var(--border-primary, #dadce0)" stopOpacity="0.35" />
      </linearGradient>
    </defs>
    <circle cx="28" cy="28" r="15.5" stroke="url(#agy-helm-grad)" strokeWidth="3.2" />
    <circle cx="28" cy="28" r="5" fill="url(#agy-helm-grad)" />
    <path
      d="M28 5.5V12.5M28 43.5V50.5M5.5 28H12.5M43.5 28H50.5M12.1 12.1L17.1 17.1M38.9 38.9L43.9 43.9M43.9 12.1L38.9 17.1M17.1 38.9L12.1 43.9"
      stroke="url(#agy-helm-grad)"
      strokeWidth="3.2"
      strokeLinecap="round"
    />
  </svg>
);

export const IconCompass: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9" />
    <path d="M14.7 8.7L10.6 9.8C10.2 9.9 9.9 10.2 9.8 10.6L8.7 14.7C8.6 15 9 15.4 9.3 15.3L13.4 14.2C13.8 14.1 14.1 13.8 14.2 13.4L15.3 9.3C15.4 9 15 8.6 14.7 8.7Z" />
  </svg>
);

export const IconAnchor: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="5.5" r="2" />
    <path d="M12 7.5V20M8 10.5H16M5 13.5C5 17.5 8 20 12 20C16 20 19 17.5 19 13.5" />
  </svg>
);

export const IconOrbit: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="2.5" />
    <ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(-28 12 12)" />
    <ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(28 12 12)" />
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

export type AvatarPresetKey = 'helm' | 'compass' | 'anchor' | 'orbit' | 'spark';

export const AVATAR_PRESET_KEYS: AvatarPresetKey[] = [
  'helm',
  'compass',
  'anchor',
  'orbit',
  'spark',
];

export const AVATAR_PRESET_LABELS: Record<AvatarPresetKey, string> = {
  helm: '船舵',
  compass: '罗盘',
  anchor: '船锚',
  orbit: '星轨',
  spark: '星芒',
};

function countGraphemes(text: string): number {
  if (!text) return 0;
  try {
    if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
      const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      let count = 0;
      for (const _ of seg.segment(text)) {
        count += 1;
        if (count > 3) break;
      }
      return count;
    }
  } catch {
    // fallback below
  }
  return Array.from(text).length;
}

const PRESET_KEY_SET = new Set<string>(AVATAR_PRESETS.map((p) => p.id));

export const CaptainAvatar: React.FC<{
  avatar?: string | null;
  name: string;
  size?: number;
}> = ({ avatar, name, size = 28 }) => {
  const radius = size >= 28 ? 8 : size >= 20 ? 6 : 5;
  const iconSize = Math.round(size * 0.56);
  const initialChar = (name || 'C').trim().charAt(0).toUpperCase();
  const trimmedAvatar = avatar?.trim() ?? '';
  const matchedPreset = PRESET_KEY_SET.has(trimmedAvatar)
    ? findAvatarPreset(trimmedAvatar)
    : !trimmedAvatar || trimmedAvatar === '🧭'
      ? findAvatarPreset('helm')
      : null;

  let inner: React.ReactNode;
  if (!trimmedAvatar || trimmedAvatar === '🧭' || trimmedAvatar === 'helm') {
    inner = <IconHelm size={iconSize} />;
  } else if (trimmedAvatar === 'compass') {
    inner = <IconCompass size={iconSize} />;
  } else if (trimmedAvatar === 'anchor') {
    inner = <IconAnchor size={iconSize} />;
  } else if (trimmedAvatar === 'orbit') {
    inner = <IconOrbit size={iconSize} />;
  } else if (trimmedAvatar === 'spark') {
    inner = <IconSparkles size={iconSize} />;
  } else if (trimmedAvatar === 'initial') {
    inner = <span style={{ fontSize: Math.round(size * 0.44), lineHeight: 1 }}>{initialChar}</span>;
  } else {
    const graphemeCount = countGraphemes(trimmedAvatar);
    const isShortAvatar =
      graphemeCount >= 1 &&
      graphemeCount <= 2 &&
      trimmedAvatar.length <= 16 &&
      !/\s/.test(trimmedAvatar);
    inner = isShortAvatar ? (
      <span style={{ fontSize: Math.round(size * 0.48), lineHeight: 1 }}>{trimmedAvatar}</span>
    ) : (
      <span style={{ fontSize: Math.round(size * 0.44), lineHeight: 1 }}>{initialChar}</span>
    );
  }

  return (
    <span
      className="captain-avatar-badge"
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        ...(matchedPreset
          ? {
              background: matchedPreset.bg,
              color: matchedPreset.color,
              borderColor: `${matchedPreset.color}33`,
            }
          : {}),
      }}
    >
      {inner}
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

export const LiveTimer: React.FC<{ startedAt: string | null }> = ({ startedAt }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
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
};
