import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AVATAR_PRESETS,
  parseCaptainAvatarSpec,
  type CaptainId,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { formatShortcut } from '../platform';
import {
  AVATAR_PRESET_ICONS,
  CaptainAvatar,
  IconAlertCircle,
  IconCheck,
  IconClose,
  IconImage,
  IconPalette,
  IconRefresh,
  IconSparkles,
  IconUpload,
  extractCaptainInitials,
  parseHexColor,
  splitGraphemes,
} from './Icons';

export type AvatarStudioTab = 'preset' | 'emoji' | 'initial' | 'image';

export interface AvatarStudioHandle {
  /**
   * Commit any unapplied crop on the custom image tab via `desktop.saveAvatar`
   * and return the resolved avatar spec for form submission.
   */
  commitPendingAvatar: () => Promise<string>;
}

export interface AvatarStudioProps {
  /** Current persisted avatar spec (`helm`, `preset:helm`, `emoji:🚀`, `initial:架构`, `asset:...`) */
  avatar: string;
  /** Current accent color (`#RRGGBB` or `''`) */
  accentColor?: string;
  /** Captain name used for live preview & auto-suggested initial text */
  captainName?: string;
  /** Optional captainId forwarded to `desktop.saveAvatar` */
  captainId?: CaptainId;
  /** Display mode: `'full'` (default) or `'compact'` for creation/promotion modals */
  mode?: 'full' | 'compact';
  /** Disable interactions while parent form is submitting */
  disabled?: boolean;
  /** Called whenever avatar spec changes (including saved `asset:<hash>.<ext>`) */
  onAvatarChange: (nextAvatar: string) => void;
  /** Called whenever accentColor changes (`''` resets to preset default) */
  onAccentColorChange?: (nextColor: string) => void;
  /** Notifies parent when async avatar upload starts or completes */
  onUploadingChange?: (uploading: boolean) => void;
}

export const AVATAR_ACCENT_PALETTE: Array<{ hex: string; label: string }> = [
  { hex: '#3b5bdb', label: '钴蓝' },
  { hex: '#1a73e8', label: '海蓝' },
  { hex: '#0891b2', label: '青碧' },
  { hex: '#0d9488', label: '松石' },
  { hex: '#188038', label: '青松' },
  { hex: '#ca8a04', label: '琥珀' },
  { hex: '#ea580c', label: '赤橙' },
  { hex: '#e11d48', label: '绯红' },
  { hex: '#7c3aed', label: '星紫' },
  { hex: '#334155', label: '玄铁' },
];

const EMOJI_GROUPS: Array<{ label: string; items: string[] }> = [
  {
    label: '舰队航海',
    items: ['🧭', '⚓', '🚀', '🛸', '🛰️', '⛵', '🗼', '🔭'],
  },
  {
    label: '工程研发',
    items: ['⚡', '🛠️', '⚙️', '🧪', '🔬', '🧩', '🧱', '🛡️'],
  },
  {
    label: '角色职能',
    items: ['🧠', '🏗️', '🎨', '🔍', '📡', '📊', '📝', '🔐'],
  },
  {
    label: '星海标识',
    items: ['🔥', '✨', '💎', '🌟', '🌊', '🌲', '🦊', '🦉'],
  },
];

const ALLOWED_IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
const ALLOWED_IMAGE_MIME_SET = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);
const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024;
const TARGET_PREFERRED_AVATAR_BYTES = 128 * 1024;
const HARD_MAX_AVATAR_BYTES = 256 * 1024;
const EXPORT_AVATAR_PX = 256;

interface CropSourceState {
  image: HTMLImageElement;
  naturalWidth: number;
  naturalHeight: number;
  sourceLabel: string;
  isGif: boolean;
  objectUrl?: string;
}

interface CropViewportTransform {
  zoom: number;
  offsetX: number;
  offsetY: number;
}

function clampNumber(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function getFileExtension(nameOrPath: string): string {
  const clean = nameOrPath.split(/[?#]/)[0] ?? '';
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx < 0) return '';
  return clean.slice(dotIdx + 1).toLowerCase();
}

function isAllowedImageFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase();
  if (mime === 'image/svg+xml') return false;
  if (mime && ALLOWED_IMAGE_MIME_SET.has(mime)) return true;
  const ext = getFileExtension(file.name);
  return ALLOWED_IMAGE_EXTS.includes(ext);
}

function decodedBase64BytesFromDataUrl(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return 0;
  const b64 = dataUrl.slice(commaIdx + 1).trim();
  if (!b64) return 0;
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function parseMimeFromDataUrl(dataUrl: string): string {
  const match = /^data:([^;,]+);base64,/i.exec(dataUrl);
  return match ? match[1].toLowerCase() : '';
}

function computeClampedCropGeometry(
  naturalWidth: number,
  naturalHeight: number,
  viewSize: number,
  transform: CropViewportTransform,
): {
  zoom: number;
  drawW: number;
  drawH: number;
  offsetX: number;
  offsetY: number;
  dx: number;
  dy: number;
} {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  const zoom = clampNumber(transform.zoom, 1, 4);
  const baseScale = Math.max(viewSize / safeW, viewSize / safeH);
  const scale = baseScale * zoom;
  const drawW = safeW * scale;
  const drawH = safeH * scale;
  const maxOffsetX = Math.max(0, (drawW - viewSize) / 2);
  const maxOffsetY = Math.max(0, (drawH - viewSize) / 2);
  const offsetX = clampNumber(transform.offsetX, -maxOffsetX, maxOffsetX);
  const offsetY = clampNumber(transform.offsetY, -maxOffsetY, maxOffsetY);
  const dx = (viewSize - drawW) / 2 + offsetX;
  const dy = (viewSize - drawH) / 2 + offsetY;
  return { zoom, drawW, drawH, offsetX, offsetY, dx, dy };
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function renderCroppedCanvas(
  source: CropSourceState,
  transform: CropViewportTransform,
  viewSize: number,
  targetSize: number,
  fillBackground?: string,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = targetSize;
  canvas.height = targetSize;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('浏览器不支持 Canvas 2D 裁切上下文');
  }
  ctx.clearRect(0, 0, targetSize, targetSize);
  if (fillBackground) {
    ctx.fillStyle = fillBackground;
    ctx.fillRect(0, 0, targetSize, targetSize);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const geom = computeClampedCropGeometry(
    source.naturalWidth,
    source.naturalHeight,
    viewSize,
    transform,
  );
  const ratio = targetSize / viewSize;
  ctx.drawImage(
    source.image,
    geom.dx * ratio,
    geom.dy * ratio,
    geom.drawW * ratio,
    geom.drawH * ratio,
  );
  return canvas;
}

function exportCroppedAvatarDataUrl(
  source: CropSourceState,
  transform: CropViewportTransform,
  viewSize: number,
): { dataUrl: string; mimeType: string; bytes: number } {
  const canvas = renderCroppedCanvas(source, transform, viewSize, EXPORT_AVATAR_PX);

  const webpQualities = [0.9, 0.82, 0.72, 0.6, 0.48, 0.36];
  let bestWebp: { dataUrl: string; mimeType: string; bytes: number } | null = null;
  for (const q of webpQualities) {
    const dataUrl = canvas.toDataURL('image/webp', q);
    const mimeType = parseMimeFromDataUrl(dataUrl);
    if (mimeType !== 'image/webp') break;
    const bytes = decodedBase64BytesFromDataUrl(dataUrl);
    if (bytes > 0 && bytes <= TARGET_PREFERRED_AVATAR_BYTES) {
      return { dataUrl, mimeType, bytes };
    }
    if (bytes > 0 && bytes <= HARD_MAX_AVATAR_BYTES && !bestWebp) {
      bestWebp = { dataUrl, mimeType, bytes };
    }
  }
  if (bestWebp) {
    return bestWebp;
  }

  // Fallback to PNG if WebP encoding wasn't supported or stayed over target
  const pngUrl = canvas.toDataURL('image/png');
  const pngMime = parseMimeFromDataUrl(pngUrl);
  const pngBytes = decodedBase64BytesFromDataUrl(pngUrl);
  if (pngMime === 'image/png' && pngBytes > 0 && pngBytes <= HARD_MAX_AVATAR_BYTES) {
    return { dataUrl: pngUrl, mimeType: 'image/png', bytes: pngBytes };
  }

  // Fallback to JPEG (opaque background) if PNG also exceeded 256 KiB
  const jpegCanvas = renderCroppedCanvas(source, transform, viewSize, EXPORT_AVATAR_PX, '#ffffff');
  for (const q of [0.88, 0.76, 0.64, 0.5]) {
    const jpgUrl = jpegCanvas.toDataURL('image/jpeg', q);
    const jpgMime = parseMimeFromDataUrl(jpgUrl);
    const jpgBytes = decodedBase64BytesFromDataUrl(jpgUrl);
    if (jpgMime === 'image/jpeg' && jpgBytes > 0 && jpgBytes <= HARD_MAX_AVATAR_BYTES) {
      return { dataUrl: jpgUrl, mimeType: 'image/jpeg', bytes: jpgBytes };
    }
  }

  // Last-resort downscale to 192x192 WebP/JPEG to strictly guarantee <= 256 KiB
  const smallCanvas = renderCroppedCanvas(source, transform, viewSize, 192);
  const smallWebp = smallCanvas.toDataURL('image/webp', 0.72);
  const smallWebpBytes = decodedBase64BytesFromDataUrl(smallWebp);
  if (
    parseMimeFromDataUrl(smallWebp) === 'image/webp' &&
    smallWebpBytes > 0 &&
    smallWebpBytes <= HARD_MAX_AVATAR_BYTES
  ) {
    return { dataUrl: smallWebp, mimeType: 'image/webp', bytes: smallWebpBytes };
  }

  const smallJpgCanvas = renderCroppedCanvas(source, transform, viewSize, 192, '#ffffff');
  const smallJpg = smallJpgCanvas.toDataURL('image/jpeg', 0.72);
  const smallJpgBytes = decodedBase64BytesFromDataUrl(smallJpg);
  if (smallJpgBytes > 0 && smallJpgBytes <= HARD_MAX_AVATAR_BYTES) {
    return { dataUrl: smallJpg, mimeType: 'image/jpeg', bytes: smallJpgBytes };
  }

  throw new Error('裁切后的图片体积超过 256 KiB 限制，请尝试缩放或换一张图片');
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve(img);
      } else {
        reject(new Error('图片尺寸无效'));
      }
    };
    img.onerror = () => reject(new Error('无法解码该图片，请确认文件未损坏且为 PNG/JPEG/WebP/GIF'));
    img.src = src;
  });
}

function specToStudioTab(avatar: string): AvatarStudioTab {
  const spec = parseCaptainAvatarSpec(avatar);
  if (spec.kind === 'emoji') return 'emoji';
  if (spec.kind === 'initial') return 'initial';
  if (spec.kind === 'asset') return 'image';
  return 'preset';
}

function tabKindLabel(tab: AvatarStudioTab): string {
  switch (tab) {
    case 'preset':
      return '舰队图标';
    case 'emoji':
      return 'Emoji 徽章';
    case 'initial':
      return '文字徽章';
    case 'image':
      return '自定义图片';
  }
}

export const AvatarStudio = forwardRef<AvatarStudioHandle, AvatarStudioProps>(function AvatarStudio(
  {
    avatar,
    accentColor = '',
    captainName = '',
    captainId,
    mode = 'full',
    disabled = false,
    onAvatarChange,
    onAccentColorChange,
    onUploadingChange,
  },
  ref,
) {
  const compact = mode === 'compact';
  const cropViewSize = compact ? 168 : 200;
  const spec = useMemo(() => parseCaptainAvatarSpec(avatar), [avatar]);

  const [activeTab, setActiveTab] = useState<AvatarStudioTab>(() => specToStudioTab(avatar));
  const [emojiInput, setEmojiInput] = useState(() => (spec.kind === 'emoji' ? spec.emoji : ''));
  const [initialInput, setInitialInput] = useState(() =>
    spec.kind === 'initial' ? spec.text ?? '' : extractCaptainInitials(captainName || '船长', 2),
  );
  const [initialTouched, setInitialTouched] = useState(
    () => spec.kind === 'initial' && Boolean(spec.text),
  );
  const [hexDraft, setHexDraft] = useState(() => accentColor.trim());

  const [cropSource, setCropSource] = useState<CropSourceState | null>(null);
  const [cropTransform, setCropTransform] = useState<CropViewportTransform>({
    zoom: 1,
    offsetX: 0,
    offsetY: 0,
  });
  const [isDraggingCrop, setIsDraggingCrop] = useState(false);
  const [isDropOver, setIsDropOver] = useState(false);
  const [savingImage, setSavingImage] = useState(false);
  const [savedSizeHint, setSavedSizeHint] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const studioRootRef = useRef<HTMLDivElement | null>(null);
  const dropZoneRef = useRef<HTMLDivElement | null>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewThumbRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragOriginRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    baseOffsetX: number;
    baseOffsetY: number;
  } | null>(null);
  const activeTabRef = useRef(activeTab);
  const avatarRef = useRef(avatar);
  const cropSourceRef = useRef(cropSource);
  const cropTransformRef = useRef(cropTransform);
  const captainIdRef = useRef(captainId);
  const onAvatarChangeRef = useRef(onAvatarChange);
  const inFlightSaveRef = useRef<Promise<string> | null>(null);

  activeTabRef.current = activeTab;
  avatarRef.current = avatar;
  cropSourceRef.current = cropSource;
  cropTransformRef.current = cropTransform;
  captainIdRef.current = captainId;
  onAvatarChangeRef.current = onAvatarChange;

  // Keep hexDraft in sync when parent resets or switches captain
  useEffect(() => {
    setHexDraft(accentColor.trim());
  }, [accentColor]);

  // Sync mode-specific inputs when switching captain or receiving an external spec update
  useEffect(() => {
    setActiveTab(specToStudioTab(avatar));
    setCropSource(null);
    setSavedSizeHint(null);
    setErrorMsg(null);
    const parsed = parseCaptainAvatarSpec(avatar);
    setInitialTouched(parsed.kind === 'initial' && Boolean(parsed.text));
    if (parsed.kind === 'initial') {
      setInitialInput(parsed.text ?? extractCaptainInitials(captainName || '船长', 2));
    }
  }, [captainId]);

  useEffect(() => {
    const parsed = parseCaptainAvatarSpec(avatar);
    if (parsed.kind === 'emoji') {
      setEmojiInput(parsed.emoji);
    } else if (parsed.kind === 'initial' && parsed.text !== undefined) {
      setInitialInput(parsed.text);
    }
  }, [avatar]);

  useEffect(() => {
    onUploadingChange?.(savingImage);
  }, [savingImage, onUploadingChange]);

  // Cleanup any blob object URL on replace or unmount
  useEffect(() => {
    const urlToRevoke = cropSource?.objectUrl;
    return () => {
      if (urlToRevoke) {
        URL.revokeObjectURL(urlToRevoke);
      }
    };
  }, [cropSource]);

  const normalizedHex = parseHexColor(accentColor)?.hex ?? '';
  const colorPickerValue = normalizedHex || (spec.kind === 'preset' ? spec.preset.color : '#3b5bdb');

  const handleSelectTab = (tab: AvatarStudioTab) => {
    if (disabled || savingImage) return;
    setErrorMsg(null);
    setActiveTab(tab);
    if (tab === 'initial' && spec.kind !== 'initial') {
      const nextText = initialTouched
        ? splitGraphemes(initialInput.trim()).slice(0, 2).join('')
        : extractCaptainInitials(captainName || '船长', 2);
      setInitialInput(nextText);
      onAvatarChange(nextText ? `initial:${nextText}` : 'initial');
    } else if (tab === 'emoji' && spec.kind !== 'emoji') {
      const nextEmoji = emojiInput.trim() || '🚀';
      setEmojiInput(nextEmoji);
      onAvatarChange(`emoji:${nextEmoji}`);
    } else if (tab === 'preset' && spec.kind !== 'preset') {
      onAvatarChange(AVATAR_PRESETS[0].id);
    }
  };

  const applyAccentHex = (nextHex: string) => {
    setHexDraft(nextHex);
    onAccentColorChange?.(nextHex);
  };

  const handleHexDraftChange = (raw: string) => {
    setHexDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      onAccentColorChange?.('');
      return;
    }
    const parsed = parseHexColor(trimmed.startsWith('#') ? trimmed : `#${trimmed}`);
    if (parsed) {
      onAccentColorChange?.(parsed.hex);
    }
  };

  const handleEmojiTextChange = (raw: string) => {
    setEmojiInput(raw);
    const trimmed = raw.replace(/\s+/g, '');
    if (!trimmed) return;
    const picked = splitGraphemes(trimmed).slice(0, 2).join('');
    if (picked) {
      onAvatarChange(`emoji:${picked}`);
    }
  };

  const handleInitialTextChange = (raw: string) => {
    setInitialTouched(true);
    const trimmed = raw.trimStart();
    const limited = splitGraphemes(trimmed).slice(0, 2).join('');
    setInitialInput(limited);
    const clean = limited.trim();
    onAvatarChange(clean ? `initial:${clean}` : 'initial');
  };

  const handleAutoExtractInitials = () => {
    setInitialTouched(false);
    const extracted = extractCaptainInitials(captainName || '船长', 2);
    setInitialInput(extracted);
    onAvatarChange(extracted ? `initial:${extracted}` : 'initial');
  };

  const loadDataUrlIntoCropper = useCallback(
    async (src: string, sourceLabel: string, isGif: boolean, objectUrl?: string) => {
      setErrorMsg(null);
      setSavedSizeHint(null);
      try {
        const image = await loadImageElement(src);
        setCropSource({
          image,
          naturalWidth: image.naturalWidth,
          naturalHeight: image.naturalHeight,
          sourceLabel,
          isGif,
          objectUrl,
        });
        setCropTransform({ zoom: 1, offsetX: 0, offsetY: 0 });
        setActiveTab('image');
      } catch (err) {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [],
  );

  const handleLocalFileObject = useCallback(
    async (file: File) => {
      if (!isAllowedImageFile(file)) {
        setErrorMsg('仅支持 PNG、JPEG、WebP 或 GIF 图片（不支持 SVG/脚本文件）');
        return;
      }
      if (file.size <= 0) {
        setErrorMsg('所选图片文件为空');
        return;
      }
      if (file.size > MAX_SOURCE_IMAGE_BYTES) {
        setErrorMsg('源图片体积超过 10 MiB 限制，请选择更小的图片');
        return;
      }
      const isGif =
        file.type.toLowerCase() === 'image/gif' || getFileExtension(file.name) === 'gif';
      const objectUrl = URL.createObjectURL(file);
      await loadDataUrlIntoCropper(objectUrl, file.name || '剪贴板图片', isGif, objectUrl);
    },
    [loadDataUrlIntoCropper],
  );

  const handleLocalFilePath = useCallback(
    async (filePath: string) => {
      const cleanPath = filePath.trim();
      if (!cleanPath) return;
      const ext = getFileExtension(cleanPath);
      if (ext && !ALLOWED_IMAGE_EXTS.includes(ext)) {
        setErrorMsg('仅支持 PNG、JPEG、WebP 或 GIF 本地图片');
        return;
      }
      setErrorMsg(null);
      try {
        const preview = await bridge.readFilePreview(cleanPath);
        if (!preview.isImage || !preview.data) {
          setErrorMsg('所选文件不是有效的可读图片');
          return;
        }
        const isGif =
          preview.mimeType.toLowerCase() === 'image/gif' || ext === 'gif';
        await loadDataUrlIntoCropper(preview.data, preview.name || cleanPath, isGif);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [loadDataUrlIntoCropper],
  );

  const handlePickNativeFile = async () => {
    if (disabled || savingImage) return;
    setErrorMsg(null);
    try {
      const picked = await bridge.pickFile({
        title: '选择船长头像图片',
        extensions: ALLOWED_IMAGE_EXTS,
      });
      if (!picked) return;
      await handleLocalFilePath(picked);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  // Native MyGo drag-and-drop support when Image tab is active
  useEffect(() => {
    if (activeTab !== 'image' || disabled) return;
    return bridge.onFileDrop((ev) => {
      if (ev.paths.length === 0) return;
      const hasCoords = typeof ev.x === 'number' && typeof ev.y === 'number';
      if (hasCoords) {
        const target = document.elementFromPoint(ev.x!, ev.y!);
        const dropZone = dropZoneRef.current;
        const root = studioRootRef.current;
        if ((!dropZone || !target || !dropZone.contains(target)) && (!root || !target || !root.contains(target))) {
          return;
        }
      }
      const firstImagePath = ev.paths.find((p) => {
        const ext = getFileExtension(p);
        return !ext || ALLOWED_IMAGE_EXTS.includes(ext);
      });
      if (firstImagePath) {
        void handleLocalFilePath(firstImagePath);
      } else {
        setErrorMsg('仅支持拖入 PNG、JPEG、WebP 或 GIF 图片文件');
      }
    });
  }, [activeTab, disabled, handleLocalFilePath]);

  // Draw main interactive cropper canvas + live preview canvas
  useEffect(() => {
    if (!cropSource) return;
    const canvas = cropCanvasRef.current;
    if (!canvas) return;
    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const pxSize = Math.round(cropViewSize * dpr);
    if (canvas.width !== pxSize || canvas.height !== pxSize) {
      canvas.width = pxSize;
      canvas.height = pxSize;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cropViewSize, cropViewSize);

    const geom = computeClampedCropGeometry(
      cropSource.naturalWidth,
      cropSource.naturalHeight,
      cropViewSize,
      cropTransform,
    );
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cropSource.image, geom.dx, geom.dy, geom.drawW, geom.drawH);

    // Subtle darkened vignette outside rounded avatar preview frame
    const pad = 6;
    const frameSize = cropViewSize - pad * 2;
    const frameRadius = Math.round(frameSize * 0.24);
    ctx.save();
    ctx.fillStyle = 'rgba(10, 12, 18, 0.34)';
    ctx.beginPath();
    ctx.rect(0, 0, cropViewSize, cropViewSize);
    drawRoundedRectPath(ctx, pad, pad, frameSize, frameSize, frameRadius);
    ctx.fill('evenodd');
    ctx.restore();

    // Crisp inner border + rule-of-thirds guides while dragging
    ctx.save();
    drawRoundedRectPath(ctx, pad, pad, frameSize, frameSize, frameRadius);
    ctx.strokeStyle = isDraggingCrop ? 'rgba(255, 255, 255, 0.92)' : 'rgba(255, 255, 255, 0.65)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    if (isDraggingCrop) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
      ctx.lineWidth = 1;
      for (const frac of [1 / 3, 2 / 3]) {
        const pos = pad + frameSize * frac;
        ctx.beginPath();
        ctx.moveTo(pos, pad);
        ctx.lineTo(pos, pad + frameSize);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(pad, pos);
        ctx.lineTo(pad + frameSize, pos);
        ctx.stroke();
      }
    }
    ctx.restore();
    ctx.restore();

    // Update live rounded preview thumbnail
    const thumb = previewThumbRef.current;
    if (thumb) {
      const thumbSize = 44;
      const thumbPx = Math.round(thumbSize * dpr);
      if (thumb.width !== thumbPx || thumb.height !== thumbPx) {
        thumb.width = thumbPx;
        thumb.height = thumbPx;
      }
      const tctx = thumb.getContext('2d');
      if (tctx) {
        const ratio = thumbSize / cropViewSize;
        tctx.save();
        tctx.scale(dpr, dpr);
        tctx.clearRect(0, 0, thumbSize, thumbSize);
        tctx.imageSmoothingEnabled = true;
        tctx.imageSmoothingQuality = 'high';
        tctx.drawImage(
          cropSource.image,
          geom.dx * ratio,
          geom.dy * ratio,
          geom.drawW * ratio,
          geom.drawH * ratio,
        );
        tctx.restore();
      }
    }
  }, [cropSource, cropTransform, cropViewSize, isDraggingCrop]);

  // Attach non-passive wheel listener to zoom smoothly inside cropper without scrolling modal
  useEffect(() => {
    const canvasEl = cropCanvasRef.current;
    if (!canvasEl || !cropSource) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const step = e.deltaY < 0 ? 0.12 : -0.12;
      setCropTransform((prev) => {
        const nextZoom = clampNumber(Number((prev.zoom + step).toFixed(2)), 1, 4);
        const clamped = computeClampedCropGeometry(
          cropSource.naturalWidth,
          cropSource.naturalHeight,
          cropViewSize,
          { ...prev, zoom: nextZoom },
        );
        return { zoom: clamped.zoom, offsetX: clamped.offsetX, offsetY: clamped.offsetY };
      });
    };
    canvasEl.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvasEl.removeEventListener('wheel', handleWheel);
  }, [cropSource, cropViewSize]);

  const handleCropPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!cropSource || disabled || savingImage) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      baseOffsetX: cropTransform.offsetX,
      baseOffsetY: cropTransform.offsetY,
    };
    setIsDraggingCrop(true);
  };

  const handleCropPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId || !cropSource) return;
    const dx = e.clientX - origin.startX;
    const dy = e.clientY - origin.startY;
    const clamped = computeClampedCropGeometry(
      cropSource.naturalWidth,
      cropSource.naturalHeight,
      cropViewSize,
      {
        zoom: cropTransform.zoom,
        offsetX: origin.baseOffsetX + dx,
        offsetY: origin.baseOffsetY + dy,
      },
    );
    setCropTransform((prev) => ({
      zoom: prev.zoom,
      offsetX: clamped.offsetX,
      offsetY: clamped.offsetY,
    }));
  };

  const handleCropPointerEnd = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) return;
    dragOriginRef.current = null;
    setIsDraggingCrop(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleZoomChange = (nextZoom: number) => {
    if (!cropSource) return;
    const clamped = computeClampedCropGeometry(
      cropSource.naturalWidth,
      cropSource.naturalHeight,
      cropViewSize,
      { ...cropTransform, zoom: nextZoom },
    );
    setCropTransform({
      zoom: clamped.zoom,
      offsetX: clamped.offsetX,
      offsetY: clamped.offsetY,
    });
  };

  const commitCropSource = useCallback((): Promise<string> => {
    if (inFlightSaveRef.current) {
      return inFlightSaveRef.current;
    }
    const source = cropSourceRef.current;
    if (activeTabRef.current !== 'image' || !source) {
      return Promise.resolve(avatarRef.current);
    }
    const transform = cropTransformRef.current;
    const targetCaptainId = captainIdRef.current;
    const run = (async () => {
      setSavingImage(true);
      setErrorMsg(null);
      try {
        const exported = exportCroppedAvatarDataUrl(source, transform, cropViewSize);
        const saved = await bridge.saveAvatar({
          data: exported.dataUrl,
          mimeType: exported.mimeType,
          ...(targetCaptainId ? { captainId: targetCaptainId } : {}),
        });
        avatarRef.current = saved.avatar;
        cropSourceRef.current = null;
        onAvatarChangeRef.current(saved.avatar);
        setCropSource(null);
        setSavedSizeHint(`已应用裁切 (${formatByteSize(exported.bytes)})，提交后生效`);
        return saved.avatar;
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        throw err;
      } finally {
        inFlightSaveRef.current = null;
        setSavingImage(false);
      }
    })();
    inFlightSaveRef.current = run;
    return run;
  }, [cropViewSize]);

  useImperativeHandle(
    ref,
    () => ({
      commitPendingAvatar: commitCropSource,
    }),
    [commitCropSource],
  );

  const handleConfirmCropSave = async () => {
    if (!cropSource || disabled || savingImage) return;
    try {
      await commitCropSource();
    } catch {
      // Error banner is populated inside commitCropSource.
    }
  };

  const handlePasteEvent = (e: React.ClipboardEvent<HTMLElement>) => {
    if (disabled || savingImage) return;
    const targetEl = e.target as HTMLElement | null;
    const isTextInput =
      targetEl instanceof HTMLInputElement &&
      targetEl.type !== 'file' &&
      targetEl.type !== 'range' &&
      targetEl.type !== 'color';
    if (isTextInput && activeTab !== 'image') return;

    const items = Array.from(e.clipboardData?.items ?? []);
    const imgItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
    if (imgItem) {
      const file = imgItem.getAsFile();
      if (file) {
        e.preventDefault();
        e.stopPropagation();
        void handleLocalFileObject(file);
        return;
      }
    }
    const files = Array.from(e.clipboardData?.files ?? []);
    const imgFile = files.find((f) => f.type.startsWith('image/') || ALLOWED_IMAGE_EXTS.includes(getFileExtension(f.name)));
    if (imgFile) {
      e.preventDefault();
      e.stopPropagation();
      void handleLocalFileObject(imgFile);
      return;
    }
    if (activeTab === 'image' && !isTextInput) {
      setErrorMsg(`剪贴板中未检测到图片内容（可截图后 ${formatShortcut('V')} 粘贴）`);
    }
  };

  const handleDropZoneDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDropOver(false);
    if (disabled || savingImage) return;

    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) {
      void handleLocalFileObject(files[0]);
      return;
    }

    const uriList = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '';
    const firstLine = uriList
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#'));
    if (firstLine) {
      void handleLocalFilePath(firstLine);
      return;
    }
    setErrorMsg('未检测到有效的图片文件，请拖入 PNG、JPEG、WebP 或 GIF 文件');
  };

  const renderAccentPalette = (label: string, allowAutoDefaultLabel = '默认') => {
    if (!onAccentColorChange) return null;
    return (
      <div className="avatar-accent-section">
        <div className="avatar-section-head">
          <span className="avatar-section-title">
            <IconPalette size={12.5} />
            <span>{label}</span>
          </span>
          <div className="avatar-color-custom-group">
            <label className="avatar-color-picker-chip" title="自定义主题色">
              <input
                type="color"
                value={colorPickerValue}
                disabled={disabled}
                onChange={(e) => applyAccentHex(e.target.value)}
                aria-label="自定义主题颜色取色器"
              />
              <span
                className="avatar-color-picker-swatch"
                style={{ background: colorPickerValue }}
              />
              <span className="avatar-color-hex">{normalizedHex || '自定义'}</span>
            </label>
            {normalizedHex && (
              <button
                type="button"
                className="avatar-color-reset-btn"
                disabled={disabled}
                onClick={() => applyAccentHex('')}
              >
                {allowAutoDefaultLabel}
              </button>
            )}
          </div>
        </div>
        <div className="avatar-accent-swatches">
          <button
            type="button"
            className={`avatar-swatch-default ${!normalizedHex ? 'active' : ''}`}
            disabled={disabled}
            title="恢复默认色"
            onClick={() => applyAccentHex('')}
          >
            {allowAutoDefaultLabel}
          </button>
          {AVATAR_ACCENT_PALETTE.map((c) => {
            const active = normalizedHex === c.hex;
            return (
              <button
                key={c.hex}
                type="button"
                className={`avatar-swatch-btn ${active ? 'active' : ''}`}
                style={{ background: c.hex }}
                title={`${c.label} (${c.hex})`}
                aria-label={`${c.label} ${c.hex}`}
                disabled={disabled}
                onClick={() => applyAccentHex(c.hex)}
              >
                {active && <IconCheck size={10} />}
              </button>
            );
          })}
          {!compact && (
            <input
              type="text"
              className="avatar-hex-input"
              value={hexDraft}
              disabled={disabled}
              placeholder="#3b5bdb"
              maxLength={7}
              aria-label="主题色 Hex 值"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
                  e.preventDefault();
                }
              }}
              onChange={(e) => handleHexDraftChange(e.target.value)}
            />
          )}
        </div>
      </div>
    );
  };

  const displayName = captainName.trim() || '船长';
  const hasPendingImageCrop = activeTab === 'image' && Boolean(cropSource);

  return (
    <div
      ref={studioRootRef}
      className={`avatar-studio ${compact ? 'is-compact' : ''}`}
      onPaste={handlePasteEvent}
    >
      {/* Live Size Comparison Preview Strip */}
      <div className="avatar-preview-strip">
        <div className="avatar-preview-sizes">
          {hasPendingImageCrop ? (
            <div className="avatar-preview-item">
              <canvas
                ref={previewThumbRef}
                className="avatar-crop-live-thumb"
                style={{ width: 44, height: 44, borderRadius: 4 }}
              />
              <span className="avatar-preview-cap">裁切实时预览</span>
            </div>
          ) : (
            <>
              <div className="avatar-preview-item">
                <CaptainAvatar
                  avatar={avatar}
                  name={displayName}
                  accentColor={accentColor}
                  size={compact ? 38 : 44}
                  flat
                />
                {!compact && <span className="avatar-preview-cap">大尺寸</span>}
              </div>
              <div className="avatar-preview-item">
                <CaptainAvatar
                  avatar={avatar}
                  name={displayName}
                  accentColor={accentColor}
                  size={compact ? 26 : 32}
                  flat
                />
                {!compact && <span className="avatar-preview-cap">侧栏</span>}
              </div>
              <div className="avatar-preview-item">
                <CaptainAvatar
                  avatar={avatar}
                  name={displayName}
                  accentColor={accentColor}
                  size={18}
                  flat
                />
                {!compact && <span className="avatar-preview-cap">标签页</span>}
              </div>
            </>
          )}
        </div>

        <div className="avatar-preview-meta">
          <div className="avatar-preview-kind">
            <span className="avatar-preview-kind-label">
              {hasPendingImageCrop ? '自定义图片 · 待保存' : tabKindLabel(specToStudioTab(avatar))}
            </span>
            {normalizedHex && (
              <span className="avatar-preview-color-meta">
                <span
                  className="avatar-preview-color-dot"
                  style={{ background: normalizedHex }}
                />
                <span>{normalizedHex}</span>
              </span>
            )}
          </div>
          {spec.kind === 'asset' && !hasPendingImageCrop && savedSizeHint && (
            <span className="avatar-saved-hint">{savedSizeHint}</span>
          )}
        </div>
      </div>

      {/* 4-Mode Segmented Tab Switcher */}
      <div className="segmented-row avatar-studio-tabs" role="tablist" aria-label="船长头像模式">
        {(
          [
            { id: 'preset', label: '图标预设' },
            { id: 'emoji', label: 'Emoji 徽章' },
            { id: 'initial', label: '文字徽章' },
            { id: 'image', label: '自定义图片' },
          ] as Array<{ id: AvatarStudioTab; label: string }>
        ).map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              disabled={disabled || savingImage}
              className={`segmented-opt ${active ? 'active' : ''}`}
              onClick={() => handleSelectTab(tab.id)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab 1: 16 Fleet Icons + Curated Palette */}
      {activeTab === 'preset' && (
        <div className="avatar-tab-panel">
          <div className="avatar-preset-grid">
            {AVATAR_PRESETS.map((preset) => {
              const active = spec.kind === 'preset' && spec.id === preset.id;
              const IconComp = AVATAR_PRESET_ICONS[preset.id];
              const activeColor = normalizedHex || preset.color;
              const rgb = parseHexColor(activeColor);
              return (
                <button
                  key={preset.id}
                  type="button"
                  disabled={disabled}
                  title={preset.label}
                  aria-label={preset.label}
                  className={`avatar-preset-tile ${active ? 'active' : ''}`}
                  style={{
                    color: active && rgb ? rgb.hex : preset.color,
                    background:
                      active && rgb
                        ? `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.14)`
                        : preset.bg,
                    borderColor:
                      active && rgb
                        ? rgb.hex
                        : 'transparent',
                  }}
                  onClick={() => {
                    setErrorMsg(null);
                    onAvatarChange(preset.id);
                  }}
                >
                  <IconComp size={compact ? 16 : 18} />
                </button>
              );
            })}
          </div>
          {renderAccentPalette('图标主题色', '图标原色')}
        </div>
      )}

      {/* Tab 2: Emoji Grid + Custom Emoji Input + Soft Background */}
      {activeTab === 'emoji' && (
        <div className="avatar-tab-panel">
          <div className="avatar-inline-input-row">
            <input
              type="text"
              className="field-input"
              value={emojiInput}
              disabled={disabled}
              placeholder="输入或粘贴任意 Emoji，如 🚀"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
                  e.preventDefault();
                }
              }}
              onChange={(e) => handleEmojiTextChange(e.target.value)}
            />
            <span className="avatar-input-hint">支持任意 Unicode Emoji</span>
          </div>

          <div className="avatar-emoji-groups">
            {EMOJI_GROUPS.map((group) => (
              <div key={group.label} className="avatar-emoji-group">
                <div className="avatar-emoji-group-label">{group.label}</div>
                <div className="avatar-emoji-row">
                  {group.items.map((emoji) => {
                    const active = spec.kind === 'emoji' && spec.emoji === emoji;
                    return (
                      <button
                        key={emoji}
                        type="button"
                        disabled={disabled}
                        className={`avatar-emoji-btn ${active ? 'active' : ''}`}
                        onClick={() => {
                          setErrorMsg(null);
                          setEmojiInput(emoji);
                          onAvatarChange(`emoji:${emoji}`);
                        }}
                      >
                        {emoji}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          {renderAccentPalette('徽章柔和底色', '中性浅底')}
        </div>
      )}

      {/* Tab 3: Text / Initials Badge + Solid/Gradient Background */}
      {activeTab === 'initial' && (
        <div className="avatar-tab-panel">
          <div className="avatar-inline-input-row">
            <input
              type="text"
              className="field-input"
              value={initialInput}
              disabled={disabled}
              placeholder="1–2 字简称（如：架构 / 前端 / AC）"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
                  e.preventDefault();
                }
              }}
              onChange={(e) => handleInitialTextChange(e.target.value)}
            />
            <button
              type="button"
              className="btn sm"
              disabled={disabled}
              title="根据船长名称自动提取 1–2 字简称"
              onClick={handleAutoExtractInitials}
            >
              <IconSparkles size={12} />
              <span>自动提取</span>
            </button>
          </div>

          <div className="avatar-text-quick-row">
            <span className="avatar-input-hint">建议简称：</span>
            {[
              extractCaptainInitials(displayName, 2),
              extractCaptainInitials(displayName, 1),
              '架构',
              '前端',
              '后端',
              '审查',
            ]
              .filter((item, idx, arr) => Boolean(item) && arr.indexOf(item) === idx)
              .map((chip) => {
                const active = spec.kind === 'initial' && (spec.text ?? '') === chip;
                return (
                  <button
                    key={chip}
                    type="button"
                    disabled={disabled}
                    className={`avatar-quick-text-chip ${active ? 'active' : ''}`}
                    onClick={() => {
                      setInitialInput(chip);
                      onAvatarChange(`initial:${chip}`);
                    }}
                  >
                    {chip}
                  </button>
                );
              })}
          </div>

          {renderAccentPalette('徽章渐变底色', '默认钴蓝')}
        </div>
      )}

      {/* Tab 4: Custom Image Import (Pick / Drop / Ctrl+V) + Native Canvas Cropper */}
      {activeTab === 'image' && (
        <div className="avatar-tab-panel">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) {
                void handleLocalFileObject(file);
              }
            }}
          />

          {cropSource ? (
            <div className="avatar-cropper-shell">
              <div
                ref={dropZoneRef}
                className={`avatar-crop-stage ${isDropOver ? 'is-drag-over' : ''}`}
                tabIndex={0}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!isDropOver) setIsDropOver(true);
                }}
                onDragLeave={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setIsDropOver(false);
                }}
                onDrop={handleDropZoneDrop}
              >
                <canvas
                  ref={cropCanvasRef}
                  className={`avatar-crop-canvas ${isDraggingCrop ? 'is-grabbing' : ''}`}
                  style={{ width: cropViewSize, height: cropViewSize }}
                  onPointerDown={handleCropPointerDown}
                  onPointerMove={handleCropPointerMove}
                  onPointerUp={handleCropPointerEnd}
                  onPointerCancel={handleCropPointerEnd}
                />
                <div className="avatar-crop-controls">
                  <div className="avatar-crop-file-meta">
                    <span className="avatar-crop-file-name" title={cropSource.sourceLabel}>
                      {cropSource.sourceLabel}
                    </span>
                    <span className="avatar-crop-dim">
                      {cropSource.naturalWidth}×{cropSource.naturalHeight}
                    </span>
                  </div>

                  {cropSource.isGif && (
                    <div className="avatar-crop-gif-note">
                      动态图将截取首帧并导出为 256×256 静态头像
                    </div>
                  )}

                  <label className="avatar-zoom-row">
                    <span className="avatar-zoom-label">缩放 {cropTransform.zoom.toFixed(2)}×</span>
                    <input
                      type="range"
                      min={1}
                      max={4}
                      step={0.05}
                      value={cropTransform.zoom}
                      disabled={disabled || savingImage}
                      onChange={(e) => handleZoomChange(Number(e.target.value))}
                    />
                  </label>

                  <div className="avatar-crop-hint">
                    拖拽平移构图 · 滚轮缩放 · 提交表单时自动裁切保存
                  </div>

                  <div className="avatar-crop-actions">
                    <button
                      type="button"
                      className="btn sm"
                      disabled={disabled || savingImage}
                      onClick={() => setCropTransform({ zoom: 1, offsetX: 0, offsetY: 0 })}
                    >
                      <IconRefresh size={12} />
                      <span>重置</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={disabled || savingImage}
                      onClick={() => setCropSource(null)}
                    >
                      <IconClose size={11} />
                      <span>取消裁切</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={disabled || savingImage}
                      onClick={() => void handleConfirmCropSave()}
                    >
                      <IconCheck size={12} />
                      <span>{savingImage ? '处理中…' : '应用裁切'}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div
              ref={dropZoneRef}
              tabIndex={0}
              className={`avatar-image-dropzone ${isDropOver ? 'is-drag-over' : ''}`}
              onClick={() => void handlePickNativeFile()}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!isDropOver) setIsDropOver(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setIsDropOver(false);
              }}
              onDrop={handleDropZoneDrop}
            >
              <div className="avatar-dropzone-icon">
                {spec.kind === 'asset' ? <IconImage size={20} /> : <IconUpload size={20} />}
              </div>
              <div className="avatar-dropzone-title">
                {spec.kind === 'asset'
                  ? '已启用本地自定义头像 · 点击更换新图片'
                  : `点击选择本地图片、拖拽图片到此框，或聚焦按 ${formatShortcut('V')} 粘贴`}
              </div>
              <div className="avatar-dropzone-sub">
                支持 PNG / JPEG / WebP / GIF（≤ 10 MiB），自动裁切压缩至 256×256（≤ 256 KiB）
              </div>
              <div
                className="avatar-dropzone-btns"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={disabled || savingImage}
                  onClick={() => void handlePickNativeFile()}
                >
                  <IconUpload size={12} />
                  <span>选择本地图片…</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={disabled || savingImage}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <IconImage size={12} />
                  <span>浏览器文件…</span>
                </button>
              </div>
            </div>
          )}

          {renderAccentPalette('图片边框色', '默认边框')}
        </div>
      )}

      {errorMsg && (
        <div className="avatar-studio-error" role="alert">
          <IconAlertCircle size={13} />
          <span>{errorMsg}</span>
        </div>
      )}
    </div>
  );
});

AvatarStudio.displayName = 'AvatarStudio';
