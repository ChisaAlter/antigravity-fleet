import React, { useEffect, useId, useRef, useState } from 'react';
import {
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
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M12 5.5V12M12 12V18.5M12 12H5.5M12 12H18.5" />
  </svg>
);

export const IconNewThread: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M11 4H8.8C7.11984 4 6.27976 4 5.63803 4.32698C5.07354 4.6146 4.6146 5.07354 4.32698 5.63803C4 6.27976 4 7.11984 4 8.8V15.2C4 16.8802 4 17.7202 4.32698 18.362C4.6146 18.9265 5.07354 19.3854 5.63803 19.673C6.27976 20 7.11984 20 8.8 20H15.2C16.8802 20 17.7202 20 18.362 19.673C18.9265 19.3854 19.3854 18.9265 19.673 18.362C20 17.7202 20 16.8802 20 15.2V13" />
    <path d="M13 11V7.99998L17.5 3.49998C18.3284 2.67156 19.6716 2.67156 20.5 3.49998C21.3284 4.32841 21.3284 5.67155 20.5 6.49998L16 11H13Z" />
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
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="4" cy="12" r="1" />
    <circle cx="12" cy="12" r="1" />
    <circle cx="20" cy="12" r="1" />
  </svg>
);

export const IconSplit: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <line x1="12" y1="4.5" x2="12" y2="19.5" />
  </svg>
);

export const IconSettings: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="round">
    <path d="M10.53 3.82729C11.4432 3.31361 12.5583 3.31361 13.4715 3.82729L18.4716 6.63977C19.4162 7.17112 20.0008 8.17067 20.0008 9.2545L20.0008 14.7454C20.0008 15.8292 19.4162 16.8288 18.4715 17.3601L13.4715 20.1726C12.5583 20.6863 11.4432 20.6863 10.53 20.1726L5.53008 17.3604C4.58539 16.8291 4.00077 15.8295 4.00077 14.7456L4.00077 9.25448C4.00077 8.17065 4.58536 7.17109 5.53 6.63974L10.53 3.82729Z" />
    <path d="M18.4708 6.63975L13.4708 3.82728C12.5575 3.3136 11.4425 3.3136 10.5292 3.82728L5.52924 6.63973C4.58459 7.17108 4 8.17064 4 9.25447V14.7456C4 15.8295 4.58463 16.8291 5.52931 17.3604L10.5293 20.1726C11.4425 20.6863 12.5575 20.6863 13.4707 20.1726L18.4708 17.3601C19.4154 16.8288 20 15.8292 20 14.7454V9.25449C20 8.17066 19.4154 7.17111 18.4708 6.63975Z" />
    <path d="M12 15C13.6569 15 15 13.6569 15 12C15 10.3431 13.6569 9 12 9C10.3431 9 9 10.3431 9 12C9 13.6569 10.3431 15 12 15Z" />
  </svg>
);

export const IconThread: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4.5" width="17" height="14" rx="2.5" />
    <path d="M8 9.5h8M8 13.5h5" />
  </svg>
);

export const IconBranch: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="6.5" cy="6" r="2" />
    <circle cx="6.5" cy="18" r="2" />
    <circle cx="17.5" cy="6" r="2" />
    <path d="M6.5 8V16" />
    <path d="M17.5 8V9C17.5 10.6569 16.1569 12 14.5 12H9.5C7.84315 12 6.5 13.3431 6.5 15V16" />
  </svg>
);

export const IconSend: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12.5916 20.8249C13.0032 22.2656 15.0401 22.279 15.4706 20.8438L19.9483 5.91824C20.2915 4.77403 19.2247 3.70722 18.0805 4.05048L3.15492 8.52816C1.7198 8.95869 1.7332 10.9956 3.17385 11.4072L9.69747 13.2711C10.1958 13.4135 10.5853 13.803 10.7277 14.3013L12.5916 20.8249Z" />
  </svg>
);

export const IconStop: React.FC<IconProps> = ({ size = 11, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
    <rect x="5" y="5" width="14" height="14" rx="3" />
  </svg>
);

export const IconOverview: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none">
    <circle cx="4.5" cy="6" r="1.5" fill="currentColor" />
    <path d="M10 6L20 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    <circle cx="4.5" cy="12" r="1.5" fill="currentColor" />
    <path d="M10 12L20 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    <circle cx="4.5" cy="18" r="1.5" fill="currentColor" />
    <path d="M10 18L20 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

export const IconFolder: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7V16C3 17.6569 4.34315 19 6 19H18C19.6569 19 21 17.6569 21 16V10C21 8.34315 19.6569 7 18 7H13.0704C12.4017 7 11.7772 6.6658 11.4063 6.1094L10.5937 4.8906C10.2228 4.3342 9.59834 4 8.92963 4H6C4.34315 4 3 5.34315 3 7Z" />
  </svg>
);

export const IconFolderPlus: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7C3 5.89543 3.89543 5 5 5H9.58579C9.851 5 10.1054 5.10536 10.2929 5.29289L12 7H19C20.1046 7 21 7.89543 21 9V17C21 18.1046 20.1046 19 19 19H5C3.89543 19 3 18.1046 3 17V7Z" />
    <path d="M12 10.5V15.5M9.5 13H14.5" />
  </svg>
);

export const IconShield: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3L4.5 6.2V11.5C4.5 16.4 7.7 20.5 12 21.8C16.3 20.5 19.5 16.4 19.5 11.5V6.2L12 3Z" />
  </svg>
);

export const IconCopy: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
    <path d="M15 5H16C17.6569 5 19 6.34315 19 8V18C19 19.6569 17.6569 21 16 21H8C6.34315 21 5 19.6569 5 18V8C5 6.34315 6.34315 5 8 5H9M15 7V6C15 4.34315 13.6569 3 12 3C10.3431 3 9 4.34315 9 6V7H15Z" />
  </svg>
);

export const IconRefresh: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M23 4v6h-6" />
    <path d="M1 20v-6h6" />
    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
  </svg>
);

export const IconCheck: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12.75L10 19L19 5" />
  </svg>
);

export const IconTrash: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 7H20" />
    <path d="M9 7V4.5C9 3.94772 9.44772 3.5 10 3.5H14C14.5523 3.5 15 3.94772 15 4.5V7" />
    <path d="M6.5 7L7.4 19.2C7.44 19.93 8.05 20.5 8.79 20.5H15.21C15.95 20.5 16.56 19.93 16.6 19.2L17.5 7" />
  </svg>
);

export const IconEdit: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13.5 5.99997L15.25 4.24997C16.4926 3.00733 18.5074 3.00733 19.75 4.24997C20.9926 5.49261 20.9926 7.50733 19.75 8.74997L18 10.5L7.79289 20.7071C7.60536 20.8946 7.351 21 7.08579 21H3V16.9142C3 16.649 3.10536 16.3946 3.29289 16.2071L13.5 5.99997Z" />
    <path d="M13.5 6L18 10.5" />
  </svg>
);

export const IconSearch: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="11" cy="11" r="7" />
    <path d="M20 20L16.05 16.05" />
  </svg>
);

export const IconArchive: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
    <path d="M20 15.2V10.6C20 10.0399 20 9.75992 19.891 9.54601C19.7951 9.35785 19.6422 9.20487 19.454 9.10899C19.2401 9 18.9601 9 18.4 9H5.6C5.03995 9 4.75992 9 4.54601 9.10899C4.35785 9.20487 4.20487 9.35785 4.10899 9.54601C4 9.75992 4 10.0399 4 10.6V15.2C4 16.8802 4 17.7202 4.32698 18.362C4.6146 18.9265 5.07354 19.3854 5.63803 19.673C6.27976 20 7.11984 20 8.8 20H15.2C16.8802 20 17.7202 20 18.362 19.673C18.9265 19.3854 19.3854 18.9265 19.673 18.362C20 17.7202 20 16.8802 20 15.2Z" strokeLinecap="square" />
    <path d="M6 8V4C6 3.44772 6.44772 3 7 3H10.0858C10.351 3 10.6054 3.10536 10.7929 3.29289L12.2071 4.70711C12.3946 4.89464 12.649 5 12.9142 5H17C17.5523 5 18 5.44772 18 6V8" strokeLinecap="round" />
    <path d="M8 13L12 13" strokeLinecap="round" />
  </svg>
);

export const IconAlertCircle: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 8V12.5" />
    <circle cx="12" cy="16" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

export const IconModel: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3L14.6 8.6L20.5 9.4L16.2 13.6L17.3 19.5L12 16.6L6.7 19.5L7.8 13.6L3.5 9.4L9.4 8.6L12 3Z" />
  </svg>
);

export const IconHelm: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="6" />
    <circle cx="12" cy="12" r="2.1" fill="currentColor" stroke="none" />
    <path d="M12 2.6V6M12 18V21.4M2.6 12H6M18 12H21.4" />
    <path d="M5.4 5.4L7.7 7.7M16.3 16.3L18.6 18.6M18.6 5.4L16.3 7.7M7.7 16.3L5.4 18.6" />
    <path d="M4.2 15.2C6.4 16.4 9.5 16.3 13 14.9C16.6 13.5 19.2 11.4 20.1 9.6" strokeOpacity="0.55" strokeWidth="2" />
  </svg>
);

export const IconBrandBadge: React.FC<IconProps> = ({ size = 20, className }) => {
  const uid = useId().replace(/:/g, '');
  const bgId = `wh-bg-${uid}`;
  const bevelId = `wh-bevel-${uid}`;
  const petalAId = `wh-pa-${uid}`;
  const petalBId = `wh-pb-${uid}`;
  const bladeClipId = `wh-seam-${uid}`;
  const bladePath =
    'M 32 21.25 A 20 20 0 0 1 51.69 37.72 A 20.5 20.5 0 0 1 26.28 51.69 A 20 20 0 0 0 42.75 32 A 10.75 10.75 0 0 0 32 21.25 Z';

  return (
    <svg className={className} width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={bgId} x1="32" y1="2" x2="32" y2="62" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#272930" />
          <stop offset="48%" stopColor="#16181d" />
          <stop offset="100%" stopColor="#0b0c10" />
        </linearGradient>
        <linearGradient id={bevelId} x1="32" y1="2" x2="32" y2="62" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.22" />
          <stop offset="45%" stopColor="#ffffff" stopOpacity="0.06" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.35" />
        </linearGradient>
        <linearGradient id={petalAId} x1="16" y1="14" x2="48" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="55%" stopColor="#eef1f6" />
          <stop offset="100%" stopColor="#c5ccd7" />
        </linearGradient>
        <linearGradient id={petalBId} x1="48" y1="16" x2="18" y2="50" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#f6f8fb" />
          <stop offset="55%" stopColor="#dde2eb" />
          <stop offset="100%" stopColor="#b8c0cd" />
        </linearGradient>
        <clipPath id={bladeClipId}>
          <path d="M 32 32 L 44 32 L 44 54 L 22 54 Z" />
        </clipPath>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="15" fill={`url(#${bgId})`} />
      <circle cx="32" cy="32" r="20.5" fill="#d5dce6" />
      <path d={bladePath} fill={`url(#${petalBId})`} />
      <g transform="rotate(270 32 32)">
        <path d={bladePath} fill={`url(#${petalAId})`} />
      </g>
      <g transform="rotate(180 32 32)">
        <path d={bladePath} fill={`url(#${petalAId})`} />
      </g>
      <g transform="rotate(90 32 32)">
        <path d={bladePath} fill={`url(#${petalBId})`} />
      </g>
      <g clipPath={`url(#${bladeClipId})`}>
        <path d={bladePath} fill={`url(#${petalBId})`} />
      </g>
      <path d="M 32 21.25 A 20 20 0 0 1 51.69 37.72" stroke="#ffffff" strokeOpacity="0.65" strokeWidth="0.7" />
      <path d="M 42.75 32 A 20 20 0 0 1 26.28 51.69" stroke="#0b0c10" strokeOpacity="0.22" strokeWidth="0.8" />
      <path d="M 32 42.75 A 20 20 0 0 1 12.31 26.28" stroke="#ffffff" strokeOpacity="0.75" strokeWidth="0.7" />
      <path d="M 21.25 32 A 20 20 0 0 1 37.72 12.31" stroke="#0b0c10" strokeOpacity="0.18" strokeWidth="0.8" />
      <circle cx="32" cy="32" r="11" stroke="#e0f2fe" strokeOpacity="0.4" strokeWidth="0.9" />
      <circle cx="32" cy="32" r="10.75" fill="#15171d" />
      <circle cx="32" cy="32" r="7" fill="#ffffff" />
      <rect x="2.5" y="2.5" width="59" height="59" rx="14.5" stroke={`url(#${bevelId})`} strokeWidth="1" />
    </svg>
  );
};

export const IconCompass: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
    <path d="M21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12Z" />
    <path d="M14.6558 8.73023L10.5513 9.84965C10.2097 9.94281 9.94281 10.2097 9.84965 10.5513L8.73023 14.6558C8.62843 15.0291 8.97092 15.3716 9.34417 15.2698L13.4487 14.1504C13.7903 14.0572 14.0572 13.7903 14.1504 13.4487L15.2698 9.34417C15.3716 8.97092 15.0291 8.62843 14.6558 8.73023Z" />
  </svg>
);

export const IconAnchor: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="5.2" r="2.1" />
    <path d="M12 7.3V20.5M8.2 10.2H15.8" />
    <path d="M4.8 13.5C4.8 17.5 8 20.5 12 20.5C16 20.5 19.2 17.5 19.2 13.5" />
    <path d="M4 14.4L5 12.8L6.6 14M20 14.4L19 12.8L17.4 14" />
  </svg>
);

export const IconOrbit: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="2.6" fill="currentColor" fillOpacity="0.25" />
    <circle cx="12" cy="12" r="2.6" />
    <ellipse cx="12" cy="12" rx="9.2" ry="4" transform="rotate(-28 12 12)" />
    <ellipse cx="12" cy="12" rx="9.2" ry="4" transform="rotate(28 12 12)" strokeOpacity="0.55" />
    <circle cx="19.3" cy="8.2" r="1.4" fill="currentColor" stroke="none" />
  </svg>
);

export const IconArrowDown: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 5V19M6 13L12 19L18 13" />
  </svg>
);

export const IconArrowUp: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 19V5M6 11L12 5L18 11" />
  </svg>
);

export const IconInbox: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12Z" strokeDasharray="3 4" />
  </svg>
);

export const IconCheckSquare: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="3.5" width="17" height="17" rx="3" />
    <path d="M8.5 12.2L10.9 14.6L15.8 9.5" />
  </svg>
);

export const IconClock: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 8V12L14.5 14.5M21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12Z" />
  </svg>
);

export const IconUsers: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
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
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7.5 5.5L18.5 12L7.5 18.5V5.5Z" />
  </svg>
);

export const IconSparkles: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3L13.7 8.3L19 10L13.7 11.7L12 17L10.3 11.7L5 10L10.3 8.3L12 3Z" />
    <path d="M18.5 15.5L19.3 17.7L21.5 18.5L19.3 19.3L18.5 21.5L17.7 19.3L15.5 18.5L17.7 17.7L18.5 15.5Z" />
  </svg>
);

export const IconFile: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 3.5H14L19 8.5V19C19 20.1046 18.1046 21 17 21H7C5.89543 21 5 20.1046 5 19V5.5C5 4.39543 5.89543 3.5 7 3.5Z" />
    <path d="M14 3.5V8.5H19" />
  </svg>
);

export const IconUndo: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 14L4 9L9 4" />
    <path d="M4 9H14.5C17.5376 9 20 11.4624 20 14.5C20 17.5376 17.5376 20 14.5 20H11" />
  </svg>
);

export const IconCloud: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 19C4.23858 19 2 16.7614 2 14C2 11.4673 3.88316 9.37436 6.32568 9.04508C7.13649 6.69118 9.37075 5 12 5C15.3137 5 18 7.68629 18 11C20.2091 11 22 12.7909 22 15C22 17.2091 20.2091 19 18 19H7Z" />
  </svg>
);

export const IconExpand: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14 4H20V10" />
    <path d="M4 14V20H10" />
    <path d="M19.25 4.75L14 10" />
    <path d="M10 14L4.75 19.25" />
  </svg>
);

export const IconCode: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M16 18L22 12L16 6" />
    <path d="M8 6L2 12L8 18" />
    <path d="M13.5 4.5L10.5 19.5" />
  </svg>
);

export const IconExternalLink: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 13V19C18 20.1046 17.1046 21 16 21H5C3.89543 21 3 20.1046 3 19V8C3 6.89543 3.89543 6 5 6H11" />
    <path d="M15 3H21V9" />
    <path d="M10 14L21 3" />
  </svg>
);

export const IconInfo: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 16V11.5" />
    <circle cx="12" cy="8" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

export const IconAlertTriangle: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10.29 3.86L1.82 18A2 2 0 0 0 3.55 21H20.45A2 2 0 0 0 22.18 18L13.71 3.86A2 2 0 0 0 10.29 3.86Z" />
    <path d="M12 9V13.5" />
    <circle cx="12" cy="17" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

/* --- Incremental v3 Icons --- */

export const IconImage: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <circle cx="9" cy="9.5" r="1.5" />
    <path d="M20.5 15.5L15.8 10.8L8 18.5" />
  </svg>
);

export const IconPaperclip: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21.44 11.05L12.25 20.24a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </svg>
);

export const IconTerminal: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7.5 8L9.25 9.75L7.5 11.5M12 11.5H14M7 20H17C18.6569 20 20 18.6569 20 17V7C20 5.34315 18.6569 4 17 4H7C5.34315 4 4 5.34315 4 7V17C4 18.6569 5.34315 20 7 20Z" />
  </svg>
);

export const IconDiff: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4" width="17" height="16" rx="2.5" />
    <path d="M9.5 9.5H14.5M12 7V12M9.5 15.5H14.5" />
  </svg>
);

export const IconSun: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="4" />
    <path d="M12 3V5M12 19V21M4.22 4.22L5.64 5.64M18.36 18.36L19.78 19.78M3 12H5M19 12H21M4.22 19.78L5.64 18.36M18.36 5.64L19.78 4.22" />
  </svg>
);

export const IconMoon: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.8 6.8 0 0 0 11 11z" />
  </svg>
);

export const IconMonitor: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M8.5 20H15.5M12 16V20" />
  </svg>
);

export const IconDrive: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M11 3H13.7574C14.553 3 15.3161 3.31607 15.8787 3.87868L19.1213 7.12132C19.6839 7.68393 20 8.44699 20 9.24264V15C20 16.6569 18.6569 18 17 18H11C9.34315 18 8 16.6569 8 15V6C8 4.34315 9.34315 3 11 3Z" />
    <path d="M17 18C17 19.6569 15.6569 21 14 21H8C6.34315 21 5 19.6569 5 18V9C5 7.34315 6.34315 6 8 6" />
    <path d="M15 3V6C15 7.10457 15.8954 8 17 8H20" />
  </svg>
);

export const IconGitMerge: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="18" cy="18" r="2.5" />
    <circle cx="6" cy="6" r="2.5" />
    <path d="M6 8.5V19.5" />
    <path d="M6 8.5C6 12.5 9.5 18 15.5 18" />
  </svg>
);

export const IconBeacon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="8.5" r="1.9" fill="currentColor" stroke="none" />
    <path d="M8.6 5.4a4.8 4.8 0 0 0 0 6.2M15.4 5.4a4.8 4.8 0 0 1 0 6.2" />
    <path d="M5.7 3.3a8.5 8.5 0 0 0 0 10.4M18.3 3.3a8.5 8.5 0 0 1 0 10.4" strokeOpacity="0.55" />
    <path d="M9.8 11.8L8.2 20.5H15.8L14.2 11.8" />
    <path d="M6.5 20.5H17.5" />
  </svg>
);

export const IconRadar: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="5" strokeOpacity="0.5" />
    <path d="M12 12L18.2 5.8" />
    <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="16.2" cy="14.4" r="1.25" fill="currentColor" stroke="none" />
  </svg>
);

export const IconCpu: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="6" y="6" width="12" height="12" rx="2.2" />
    <rect x="9.5" y="9.5" width="5" height="5" rx="0.8" fill="currentColor" fillOpacity="0.22" />
    <path d="M9.5 3V6M14.5 3V6M9.5 18V21M14.5 18V21M3 9.5H6M3 14.5H6M18 9.5H21M18 14.5H21" />
  </svg>
);

export const IconRocket: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M19.5 4.5C16.2 4.3 12.2 6.4 9.1 10.1L13.9 14.9C17.6 11.8 19.7 7.8 19.5 4.5Z" />
    <path d="M9.1 10.1L5.4 10.8L4.1 13.4L7.7 13.7" />
    <path d="M13.9 14.9L13.2 18.6L10.6 19.9L10.3 16.3" />
    <circle cx="14.5" cy="9.5" r="1.35" fill="currentColor" stroke="none" />
    <path d="M7.6 16.4L4.6 19.4" />
  </svg>
);

export const IconBolt: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13 2.8L5.2 13.2H11.6L10.6 21.2L18.8 10.8H12.4L13 2.8Z" fill="currentColor" fillOpacity="0.16" />
  </svg>
);

export const IconLayers: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3.5L3.5 8L12 12.5L20.5 8L12 3.5Z" />
    <path d="M3.5 12L12 16.5L20.5 12" />
    <path d="M3.5 16L12 20.5L20.5 16" />
  </svg>
);

export const IconCube: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3L19.8 7.5V16.5L12 21L4.2 16.5V7.5L12 3Z" />
    <path d="M12 12L19.8 7.5M12 12L4.2 7.5M12 12V21" />
  </svg>
);

export const IconTelescope: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4.5 13.2L16.8 5.2L19.5 9.4L7.2 17.4L4.5 13.2Z" />
    <path d="M13.5 7.4L16.2 11.6" />
    <path d="M11 14.8L8.2 20.5M11 14.8L13.8 20.5M11 14.8V20.5" />
  </svg>
);

export const IconPin: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15.5 4.5L19.5 8.5L15 13V16L12.5 13.5L8.5 17.5L6.5 15.5L10.5 11.5L8 9H11L15.5 4.5Z" />
    <path d="M4.5 19.5L8.5 15.5" />
  </svg>
);

export const IconTag: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3H5A2 2 0 0 0 3 5V12L11.5 20.5A2 2 0 0 0 14.3 20.5L20.5 14.3A2 2 0 0 0 20.5 11.5L12 3Z" />
    <circle cx="7.5" cy="7.5" r="1.2" fill="currentColor" stroke="none" />
  </svg>
);

export const IconUpload: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 15V4M7.5 8.5L12 4L16.5 8.5" />
    <path d="M4 15.5V18A2 2 0 0 0 6 20H18A2 2 0 0 0 20 18V15.5" />
  </svg>
);

export const IconPalette: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3.5A8.5 8.5 0 1 0 20.5 12C20.5 13.7 19.1 14.5 17.5 14.5H15.2A1.7 1.7 0 0 0 13.6 16.8C13.9 17.6 14 18.6 13.3 19.5A8.5 8.5 0 0 0 12 3.5Z" />
    <circle cx="8" cy="10" r="1" fill="currentColor" stroke="none" />
    <circle cx="11.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
    <circle cx="15.5" cy="9.5" r="1" fill="currentColor" stroke="none" />
  </svg>
);

export const IconReply: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
    <path d="M2.23598 11.2833L9.30253 4.40271C9.93624 3.78568 11.0001 4.23469 11.0001 5.11918V7.99977C11.0001 8.27591 11.228 8.49935 11.5041 8.50341C19.4593 8.6202 21.9154 11.5656 21.998 19.5722C21.9991 19.6777 21.8568 19.7147 21.8087 19.6208C20.4299 16.9313 19.1878 15.5583 11.5051 15.5016C11.2289 15.4996 11.0001 15.7236 11.0001 15.9998V18.8804C11.0001 19.7648 9.93624 20.2139 9.30252 19.5968L2.23598 12.7162C1.8328 12.3237 1.8328 11.6759 2.23598 11.2833Z" />
  </svg>
);

export const IconDownload: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 4V15M7.5 10.5L12 15L16.5 10.5" />
    <path d="M4 16V18.5A2 2 0 0 0 6 20.5H18A2 2 0 0 0 20 18.5V16" />
  </svg>
);

export const IconBookmark: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6.5 4.5H17.5A1.5 1.5 0 0 1 19 6V20L12 15.5L5 20V6A1.5 1.5 0 0 1 6.5 4.5Z" />
  </svg>
);

export const IconArrowLeft: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10 6L4 12L10 18" />
    <path d="M5 12H20" />
  </svg>
);

export const IconLaptop: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="round">
    <path d="M2 16H22V17.5C22 18.8807 20.8807 20 19.5 20H4.5C3.11929 20 2 18.8807 2 17.5V16Z" />
    <path d="M20 15.75V7C20 5.34315 18.6569 4 17 4H7C5.34315 4 4 5.34315 4 7V15.75" />
  </svg>
);

export const IconSliders: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5.95117 20.004V14.0015" />
    <path d="M5.95117 9.99999V3.99707" />
    <path d="M12 20.0038V13.0005" />
    <path d="M12 8.99915V3.99707" />
    <path d="M18.0488 20.0036V16.002" />
    <path d="M18.0488 12.0008V3.99707" />
    <path d="M10.0449 8.99902H13.9553" />
    <path d="M16.0938 16.002H20.0041" />
    <path d="M3.99609 14.0015H7.90643" />
  </svg>
);

export const IconGitPullRequest: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="6" cy="6" r="2" />
    <circle cx="6" cy="18" r="2" />
    <circle cx="18" cy="18" r="2" />
    <path d="M6 8V16" />
    <path d="M13 6H15C16.6569 6 18 7.34315 18 9V16" />
    <path d="M14 4L12 6L14 8" />
  </svg>
);

export const IconAutomation: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.75879 10.1637L3.62703 15.0877C3.91474 16.7194 5.47072 17.8089 7.1024 17.5212L10.0972 16.9931M2.75879 10.1637L2.58514 9.17888C2.29743 7.5472 3.38694 5.99122 5.01862 5.70351L11.9123 4.48797C13.544 4.20026 15.0999 5.28977 15.3876 6.92145C15.4835 7.46535 15.1204 7.984 14.5765 8.07991L2.75879 10.1637Z" />
    <path d="M16 20C19.3137 20 22 17.3137 22 14C22 10.6863 19.3137 8 16 8C12.6863 8 10 10.6863 10 14C10 17.3137 12.6863 20 16 20Z" />
    <path d="M16 12V14L17.6667 15.6667" />
  </svg>
);

export const IconEyeToggle: React.FC<{ visible: boolean; size?: number; className?: string }> = ({
  visible,
  size = 14,
  className,
}) =>
  visible ? (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 12C15 13.6569 13.6569 15 12 15C10.3431 15 9 13.6569 9 12C9 10.3431 10.3431 9 12 9C13.6569 9 15 10.3431 15 12Z" />
      <path d="M21.2246 10.6522C16.4094 3.11588 7.59077 3.11597 2.77557 10.6523C2.25157 11.4724 2.25157 12.5277 2.77557 13.3478C7.59077 20.8841 16.4094 20.884 21.2246 13.3477C21.7486 12.5276 21.7486 11.4723 21.2246 10.6522Z" />
    </svg>
  ) : (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <path d="M10.7424 5.08581C14.5545 4.56441 18.5221 6.42082 21.2263 10.6551C21.7501 11.4753 21.7503 12.5244 21.2265 13.3446C20.932 13.8057 20.6226 14.2386 20.3 14.6434" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3.70711 2.29289C3.31658 1.90237 2.68342 1.90237 2.29289 2.29289C1.90237 2.68342 1.90237 3.31658 2.29289 3.70711L3.70711 2.29289ZM20.2929 21.7071C20.6834 22.0976 21.3166 22.0976 21.7071 21.7071C22.0976 21.3166 22.0976 20.6834 21.7071 20.2929L20.2929 21.7071ZM2.29289 3.70711L20.2929 21.7071L21.7071 20.2929L3.70711 2.29289L2.29289 3.70711Z" fill="currentColor" />
      <path d="M10.3327 10.8948C10.6385 10.4349 10.5136 9.81418 10.0537 9.50839C9.59377 9.20261 8.97305 9.32755 8.66727 9.78745L10.3327 10.8948ZM14.2126 15.3328C14.6725 15.027 14.7974 14.4063 14.4916 13.9463C14.1858 13.4864 13.5651 13.3615 13.1052 13.6673L14.2126 15.3328ZM12 14C10.8954 14 10 13.1046 10 12H8C8 14.2092 9.79086 16 12 16V14ZM10 12C10 11.5897 10.1225 11.211 10.3327 10.8948L8.66727 9.78745C8.24565 10.4216 8 11.1836 8 12H10ZM13.1052 13.6673C12.789 13.8775 12.4103 14 12 14V16C12.8164 16 13.5785 15.7544 14.2126 15.3328L13.1052 13.6673Z" fill="currentColor" />
      <path d="M6.12804 7C4.8897 7.90878 3.74923 9.12726 2.77333 10.6554C2.24952 11.4757 2.25027 12.5258 2.77416 13.346C6.35039 18.9448 12.1359 20.3855 16.8491 17.6681" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );

export const IconTaskStatus: React.FC<{ status: string; size?: number; className?: string }> = ({
  status,
  size = 14,
  className,
}) => {
  if (status === 'needs_you' || status === 'ask' || status === 'failed' || status === 'error') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        style={{ color: 'var(--destructive, var(--danger))' }}
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" />
        <path d="M12 8V12.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        <circle cx="12" cy="15.7996" r="1.2" fill="currentColor" />
      </svg>
    );
  }
  if (status === 'in_progress' || status === 'in_review') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        style={{ color: 'var(--success)' }}
        aria-hidden="true"
      >
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M12 2C17.5228 2 22 6.47715 22 12C22 17.5228 17.5228 22 12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2ZM12 12H5C5 15.866 8.13401 19 12 19C15.866 19 19 15.866 19 12C19 8.13401 15.866 5 12 5V12Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (status === 'done') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        style={{ color: 'var(--success)' }}
        aria-hidden="true"
      >
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M12 2C17.5228 2 22 6.47715 22 12C22 17.5228 17.5228 22 12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2ZM15.5586 8.1709C15.1005 7.8626 14.4794 7.98355 14.1709 8.44141L10.4727 13.9336L8.70703 12.168C8.31651 11.7774 7.68349 11.7774 7.29297 12.168C6.90244 12.5585 6.90244 13.1915 7.29297 13.582L9.91797 16.207C10.1293 16.4183 10.4243 16.5239 10.7217 16.4951C11.0188 16.4662 11.2873 16.3062 11.4541 16.0586L15.8291 9.55859C16.1374 9.10055 16.0165 8.47937 15.5586 8.1709Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (status === 'canceled' || status === 'cancelled') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ color: 'var(--fg-tertiary, currentColor)' }}
        aria-hidden="true"
      >
        <path d="M15 9L9 15M15 15L9 9M21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12Z" />
      </svg>
    );
  }
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      style={{ color: 'var(--fg-tertiary, currentColor)' }}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
    </svg>
  );
};

export const IconPriority: React.FC<{ priority: string; size?: number; className?: string }> = ({
  priority,
  size = 14,
  className,
}) => {
  if (priority === 'urgent') {
    return (
      <svg
        className={className}
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        style={{ color: 'var(--destructive, var(--danger))' }}
        aria-hidden="true"
      >
        <rect x="1.5" y="1.5" width="13" height="13" rx="3" fill="currentColor" />
        <rect x="7.25" y="4" width="1.5" height="5" rx="0.75" fill="white" />
        <circle cx="8" cy="11.25" r="0.9" fill="white" />
      </svg>
    );
  }
  const activeBars = priority === 'high' ? 3 : priority === 'medium' || priority === 'normal' ? 2 : 1;
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="10" width="3" height="4" rx="1" fill="currentColor" opacity={activeBars >= 1 ? 1 : 0.25} />
      <rect x="6.5" y="6.5" width="3" height="7.5" rx="1" fill="currentColor" opacity={activeBars >= 2 ? 1 : 0.25} />
      <rect x="11" y="3" width="3" height="11" rx="1" fill="currentColor" opacity={activeBars >= 3 ? 1 : 0.25} />
    </svg>
  );
};

export const IconProviderLogo: React.FC<{ provider?: string; size?: number; className?: string }> = ({
  provider,
  size = 16,
  className,
}) => {
  const key = (provider ?? '').trim().toLowerCase();
  if (key.includes('deepseek')) {
    return (
      <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" />
      </svg>
    );
  }
  if (key.includes('anthropic') || key.includes('claude')) {
    return (
      <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d="M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z" />
      </svg>
    );
  }
  if (key.includes('google') || key.includes('gemini')) {
    return (
      <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" />
      </svg>
    );
  }
  if (key.includes('openai') || key.includes('gpt') || key.includes('codex')) {
    return (
      <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d="M21.55 10.004a5.416 5.416 0 00-.478-4.501c-1.217-2.09-3.662-3.166-6.05-2.66A5.59 5.59 0 0010.831 1C8.39.995 6.224 2.546 5.473 4.838A5.553 5.553 0 001.76 7.496a5.487 5.487 0 00.691 6.5 5.416 5.416 0 00.477 4.502c1.217 2.09 3.662 3.165 6.05 2.66A5.586 5.586 0 0013.168 23c2.443.006 4.61-1.546 5.361-3.84a5.553 5.553 0 003.715-2.66 5.488 5.488 0 00-.693-6.497v.001zm-8.381 11.558a4.199 4.199 0 01-2.675-.954c.034-.018.093-.05.132-.074l4.44-2.53a.71.71 0 00.364-.623v-6.176l1.877 1.069c.02.01.033.029.036.05v5.115c-.003 2.274-1.87 4.118-4.174 4.123zM4.192 17.78a4.059 4.059 0 01-.498-2.763c.032.02.09.055.131.078l4.44 2.53c.225.13.504.13.73 0l5.42-3.088v2.138a.068.068 0 01-.027.057L9.9 19.288c-1.999 1.136-4.552.46-5.707-1.51h-.001zM3.023 8.216A4.15 4.15 0 015.198 6.41l-.002.151v5.06a.711.711 0 00.364.624l5.42 3.087-1.876 1.07a.067.067 0 01-.063.005l-4.489-2.559c-1.995-1.14-2.679-3.658-1.53-5.63h.001zm15.417 3.54l-5.42-3.088L14.896 7.6a.067.067 0 01.063-.006l4.489 2.557c1.998 1.14 2.683 3.662 1.529 5.633a4.163 4.163 0 01-2.174 1.807V12.38a.71.71 0 00-.363-.623zm1.867-2.773a6.04 6.04 0 00-.132-.078l-4.44-2.53a.731.731 0 00-.729 0l-5.42 3.088V7.325a.068.068 0 01.027-.057L14.1 4.713c2-1.137 4.555-.46 5.707 1.513.487.833.664 1.809.499 2.757h.001zm-11.741 3.81l-1.877-1.068a.065.065 0 01-.036-.051V6.559c.001-2.277 1.873-4.122 4.181-4.12.976 0 1.92.338 2.671.954-.034.018-.092.05-.131.073l-4.44 2.53a.71.71 0 00-.365.623l-.003 6.173v.002zm1.02-2.168L12 9.25l2.414 1.375v2.75L12 14.75l-2.415-1.375v-2.75z" />
      </svg>
    );
  }
  if (key.includes('glm') || key.includes('zhipu') || key.includes('z.ai') || key.includes('zai')) {
    return (
      <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d="M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z" />
      </svg>
    );
  }
  return <IconModel size={size} className={className} />;
};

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

export interface CaptainAvatarProps {
  avatar?: string | null;
  name: string;
  size?: number;
  accentColor?: string | null;
  className?: string;
  flat?: boolean;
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
  className,
  flat = true,
}) => {
  const radius = flat ? (size <= 18 ? 2 : 3) : size >= 36 ? 10 : size >= 28 ? 8 : size >= 20 ? 6 : 4;
  const compactAvatar = flat || size <= 20;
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
    if (compactAvatar) {
      badgeStyle = {
        ...badgeStyle,
        border: 'none',
        boxShadow: 'none',
      };
    } else if (parsedAccent) {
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
        borderColor: compactAvatar ? 'transparent' : `rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.34)`,
        boxShadow: compactAvatar ? undefined : `0 2px 8px rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.14)`,
      };
    } else if (trimmedAccent) {
      badgeStyle = {
        ...badgeStyle,
        color: trimmedAccent,
        borderColor: compactAvatar ? 'transparent' : trimmedAccent,
      };
    } else {
      badgeStyle = {
        ...badgeStyle,
        background: spec.preset.bg,
        color: spec.preset.color,
        borderColor: compactAvatar ? 'transparent' : `${spec.preset.color}33`,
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
        borderColor: compactAvatar ? 'transparent' : `rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.36)`,
        boxShadow: compactAvatar ? undefined : `0 2px 8px rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.14)`,
      };
    } else if (trimmedAccent) {
      badgeStyle = { ...badgeStyle, borderColor: compactAvatar ? 'transparent' : trimmedAccent };
    } else {
      badgeStyle = {
        ...badgeStyle,
        background: 'var(--bg-secondary)',
        borderColor: compactAvatar ? 'transparent' : 'var(--border-primary)',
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
        borderColor: compactAvatar ? 'transparent' : `rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.55)`,
        boxShadow: compactAvatar ? undefined : `0 2px 8px rgba(${parsedAccent.r}, ${parsedAccent.g}, ${parsedAccent.b}, 0.22)`,
      };
    } else if (trimmedAccent) {
      badgeStyle = {
        ...badgeStyle,
        background: trimmedAccent,
        color: '#ffffff',
        borderColor: compactAvatar ? 'transparent' : trimmedAccent,
      };
    }
  }

  return (
    <span
      className={`captain-avatar-badge${flat ? ' is-flat' : ''}${className ? ` ${className}` : ''}`}
      style={badgeStyle}
    >
      {inner}
    </span>
  );
};

export type DotMatrixState = 'working' | 'waiting' | 'needs_you' | 'needs-you' | 'failed';
export type DotMatrixTone = 'muted' | 'primary' | 'danger' | 'inherit';

export interface ThreadVisualStatus {
  dotGrid: 'working' | 'waiting' | 'needs_you' | 'failed' | null;
  showAttentionDot: boolean;
  emphasizeTitle: boolean;
}

export function resolveThreadVisualStatus(params: {
  status?: string;
  paused?: boolean;
  hasWorkingCrew?: boolean;
  needsYou?: boolean;
  unread?: boolean;
}): ThreadVisualStatus {
  if (params.paused) {
    return { dotGrid: null, showAttentionDot: false, emphasizeTitle: false };
  }
  if (params.status === 'error' || params.status === 'failed') {
    return { dotGrid: 'failed', showAttentionDot: false, emphasizeTitle: false };
  }
  if (params.status === 'working') {
    return { dotGrid: 'working', showAttentionDot: false, emphasizeTitle: false };
  }
  const isWaiting = params.status === 'waiting' || Boolean(params.hasWorkingCrew);
  return {
    dotGrid: isWaiting ? 'waiting' : null,
    showAttentionDot: Boolean(params.needsYou) || Boolean(params.unread),
    emphasizeTitle: Boolean(params.unread),
  };
}

const DOT_GRID_POINTS: ReadonlyArray<readonly [number, number]> = [
  [3, 3],
  [7, 3],
  [11, 3],
  [11, 7],
  [11, 11],
  [7, 11],
  [3, 11],
  [3, 7],
  [7, 7],
];

export interface DotMatrix3x3Props {
  state?: DotMatrixState;
  tone?: DotMatrixTone;
  small?: boolean;
  size?: number;
  label?: string;
  className?: string;
}

export const DotMatrix3x3: React.FC<DotMatrix3x3Props> = ({
  state = 'working',
  tone = 'muted',
  small,
  size,
  label,
  className,
}) => {
  const px = size ?? (small ? 12 : 14);
  const domState = state === 'needs_you' ? 'needs-you' : state;
  const resolvedLabel =
    label ??
    (state === 'working'
      ? '运行中'
      : state === 'waiting'
        ? '等待中'
        : state === 'needs_you' || state === 'needs-you'
          ? '待你处理'
          : '异常');
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [offscreen, setOffscreen] = useState(false);

  useEffect(() => {
    const el = svgRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setOffscreen(false);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setOffscreen(!entry.isIntersecting);
        }
      },
      { threshold: 0 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <svg
      ref={svgRef}
      viewBox="0 0 14 14"
      width={px}
      height={px}
      role="img"
      aria-label={resolvedLabel}
      data-state={domState}
      data-offscreen={offscreen ? 'true' : undefined}
      className={`dot-grid tone-${tone}${className ? ` ${className}` : ''}`}
    >
      {DOT_GRID_POINTS.map(([cx, cy], idx) => (
        <circle
          key={idx}
          data-dot=""
          data-ring={idx < 8 ? idx : undefined}
          data-row={cy === 7 ? 'middle' : undefined}
          data-col={cx === 3 ? 0 : cx === 7 ? 1 : 2}
          data-tier={idx === 8 ? 0 : idx % 2 === 1 ? 1 : 2}
          cx={cx}
          cy={cy}
          r={1}
          fill="currentColor"
        />
      ))}
    </svg>
  );
};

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
      {min}m {rem}s
    </span>
  );
});
