import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_MODEL,
  DEFAULT_ORCHESTRATOR_CONFIG,
  EFFORT_LABELS,
  getSupportedEfforts,
  isOrchestratorModelId,
  resolveModelFamilies,
  resolveModelId,
  splitModelId,
  type AcpMode,
  type AntigravityModelFamily,
  type AntigravityModelInfo,
  type AppSettings,
  type ChatAttachment,
  type EffortTier,
  type OrchestratorConfig,
  type RuntimeStatus,
  type SkillCatalogItem,
  type WorkspaceFileEntry,
  type WorkspaceOption,
} from '../../shared/protocol';
import {
  IconAlertTriangle,
  IconArrowUp,
  IconChevDown,
  IconChevUp,
  IconClose,
  IconFile,
  IconFolder,
  IconImage,
  IconMonitor,
  IconPaperclip,
  IconPlus,
  IconProviderLogo,
  IconRefresh,
  IconSearch,
  IconSettings,
} from './Icons';
import {
  ModelEffortPopover,
  deriveModelSelectionMeta,
  formatOrchestratorShortSummary,
  resolveModelProvider,
} from './chat/ModelEffortPopover';
import { WorkspacePickerPopover } from './chat/WorkspacePickerPopover';
import {
  ComposerAttachmentChips,
  DEFAULT_SLASH_COMMANDS,
  applySlashInsertion,
  findSlashCommandAtCursor,
  loadAttachmentFromPath,
  readFileAsBase64,
} from './chat/TranscriptChrome';
import {
  applyMentionInsertion,
  buildMentionCatalog,
  findMentionSpanAtCursor,
  type MentionOption,
} from './chat/ComposerState';
import { OverflowFadeText } from './chrome/AnchoredPortalMenu';
import { registerEscapeHandler } from './chrome/overlayEscapeStack';
import { bridge } from '../bridge';
import { formatShortcut } from '../platform';
import { formatBytes, pathBasename, toAcpThoughtLevel } from '../utils/paths';
import { emitCaptainToast } from './Toast';

export interface HomeDraft {
  text: string;
  workspacePath: string;
  modelId?: string | null;
  thoughtLevel?: string | null;
  permissionMode?: AcpMode | string | null;
  attachments?: ChatAttachment[];
}

const homeDraftMap = new Map<string, HomeDraft>();
const homeDraftListeners = new Map<string, Set<() => void>>();

function notifyHomeDraftListeners(tabKey: string): void {
  const listeners = homeDraftListeners.get(tabKey);
  if (!listeners) return;
  for (const cb of listeners) {
    cb();
  }
}

export function getHomeDraft(tabKey: string): HomeDraft {
  return homeDraftMap.get(tabKey) ?? { text: '', workspacePath: '' };
}

export function hasHomeDraft(tabKey: string | null): boolean {
  if (!tabKey) return false;
  const d = homeDraftMap.get(tabKey);
  return Boolean(
    d &&
      (d.text.trim().length > 0 ||
        d.workspacePath.trim().length > 0 ||
        (d.attachments?.length ?? 0) > 0 ||
        Boolean(d.modelId) ||
        Boolean(d.thoughtLevel) ||
        Boolean(d.permissionMode)),
  );
}

export function patchHomeDraft(
  tabKey: string,
  patch: Partial<HomeDraft> | ((cur: HomeDraft) => HomeDraft),
): HomeDraft {
  const cur = getHomeDraft(tabKey);
  const next: HomeDraft =
    typeof patch === 'function'
      ? patch(cur)
      : {
          text: patch.text !== undefined ? patch.text : cur.text,
          workspacePath:
            patch.workspacePath !== undefined ? patch.workspacePath : cur.workspacePath,
          modelId: patch.modelId !== undefined ? patch.modelId : cur.modelId,
          thoughtLevel:
            patch.thoughtLevel !== undefined ? patch.thoughtLevel : cur.thoughtLevel,
          permissionMode:
            patch.permissionMode !== undefined ? patch.permissionMode : cur.permissionMode,
          attachments: patch.attachments !== undefined ? patch.attachments : cur.attachments,
        };
  homeDraftMap.set(tabKey, next);
  notifyHomeDraftListeners(tabKey);
  return next;
}

export function deleteHomeDraft(tabKey: string): void {
  if (homeDraftMap.delete(tabKey)) {
    notifyHomeDraftListeners(tabKey);
  }
}

export function pruneHomeDrafts(validKeys: Set<string>): void {
  for (const key of Array.from(homeDraftMap.keys())) {
    if (!validKeys.has(key)) {
      homeDraftMap.delete(key);
    }
  }
}

export interface HomeComposerSubmitPayload {
  text: string;
  workspacePath?: string;
  model?: string;
  thoughtLevel?: string;
  acpMode?: AcpMode | string;
  attachments?: ChatAttachment[];
}

export interface HomeComposerStageProps {
  tabKey?: string;
  runtimeStatus: RuntimeStatus | null;
  probingRuntime: boolean;
  submitting?: boolean;
  recentWorkspaces: WorkspaceOption[];
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  onPickWorkspace: () => Promise<void> | void;
  onWorkspacePathChange?: (tabKey: string, nextPath: string) => void;
  onProbeRuntime: () => Promise<void> | void;
  onOpenSettings: () => void;
  onCopyLoginCmd: () => void;
  onNewCaptain: () => void;
  onSubmitPrompt: (payload: HomeComposerSubmitPayload) => Promise<void>;
}

type HomeMenuKind = 'env' | 'plus' | 'model' | null;

const LazyImageLightbox = React.lazy(() =>
  import('./ImageLightbox').then((m) => ({ default: m.ImageLightbox })),
);

const EMPTY_HOME_ATTACHMENTS: ChatAttachment[] = [];

export const HomeComposerStage: React.FC<HomeComposerStageProps> = ({
  tabKey = '__home_fallback__',
  runtimeStatus,
  probingRuntime,
  submitting: submittingProp,
  recentWorkspaces,
  settings,
  models,
  onPickWorkspace,
  onWorkspacePathChange,
  onProbeRuntime,
  onOpenSettings,
  onCopyLoginCmd,
  onNewCaptain,
  onSubmitPrompt,
}) => {
  const [draftState, setDraftState] = useState<HomeDraft>(() => getHomeDraft(tabKey));

  useEffect(() => {
    setDraftState(getHomeDraft(tabKey));
    let set = homeDraftListeners.get(tabKey);
    if (!set) {
      set = new Set();
      homeDraftListeners.set(tabKey, set);
    }
    const sync = () => setDraftState(getHomeDraft(tabKey));
    set.add(sync);
    return () => {
      const cur = homeDraftListeners.get(tabKey);
      if (!cur) return;
      cur.delete(sync);
      if (cur.size === 0) {
        homeDraftListeners.delete(tabKey);
      }
    };
  }, [tabKey]);

  const draft = draftState.text;
  const workspacePath = draftState.workspacePath;
  const selectedModelId = draftState.modelId ?? null;
  const selectedThought = draftState.thoughtLevel ?? null;
  const selectedMode = draftState.permissionMode ?? null;
  const attachments = draftState.attachments ?? EMPTY_HOME_ATTACHMENTS;

  const updateDraft = useCallback(
    (next: string | ((prev: string) => string)) => {
      patchHomeDraft(tabKey, (cur) => ({
        ...cur,
        text: typeof next === 'function' ? next(cur.text) : next,
      }));
    },
    [tabKey],
  );

  const updateAttachments = useCallback(
    (updater: (prev: ChatAttachment[]) => ChatAttachment[]) => {
      patchHomeDraft(tabKey, (cur) => ({
        ...cur,
        attachments: updater(cur.attachments ?? EMPTY_HOME_ATTACHMENTS),
      }));
    },
    [tabKey],
  );

  const [localSubmitting, setLocalSubmitting] = useState(false);
  const submitting = submittingProp !== undefined ? submittingProp : localSubmitting;
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [openMenu, setOpenMenu] = useState<HomeMenuKind>(null);
  const [modelQuery, setModelQuery] = useState('');
  const [savingOrchestratorConfig, setSavingOrchestratorConfig] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const [previewImage, setPreviewImage] = useState<{ src: string; alt?: string } | null>(null);

  const handlePreviewImage = useCallback((src: string, alt?: string) => {
    setPreviewImage({ src, alt });
  }, []);

  // Plus file picker
  const [attachFilePickerMode, setAttachFilePickerMode] = useState(false);
  const [attachFileQuery, setAttachFileQuery] = useState('');
  const [attachFiles, setAttachFiles] = useState<WorkspaceFileEntry[]>([]);
  const [attachFilesLoading, setAttachFilesLoading] = useState(false);

  // Slash & @ Mention states
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState('');
  const [activeSlashIdx, setActiveSlashIdx] = useState(0);
  const [skillCatalog, setSkillCatalog] = useState<SkillCatalogItem[]>([]);

  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionFiles, setMentionFiles] = useState<WorkspaceFileEntry[]>([]);
  const [mentionTruncated, setMentionTruncated] = useState(false);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [activeMentionIdx, setActiveMentionIdx] = useState(0);

  const updateSelectedModelId = useCallback(
    (next: string | null) => {
      patchHomeDraft(tabKey, { modelId: next });
    },
    [tabKey],
  );
  const updateSelectedThought = useCallback(
    (next: string | null) => {
      patchHomeDraft(tabKey, { thoughtLevel: next });
    },
    [tabKey],
  );
  const updateWorkspacePath = useCallback(
    (nextPath: string) => {
      patchHomeDraft(tabKey, { workspacePath: nextPath });
      onWorkspacePathChange?.(tabKey, nextPath);
    },
    [onWorkspacePathChange, tabKey],
  );

  const stageRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const envAnchorRef = useRef<HTMLButtonElement>(null);
  const plusAnchorRef = useRef<HTMLButtonElement>(null);
  const modelAnchorRef = useRef<HTMLButtonElement>(null);
  const portalMenuRef = useRef<HTMLDivElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const mentionMenuRef = useRef<HTMLDivElement>(null);
  const slashItemRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const mentionItemRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const [menuPos, setMenuPos] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });

  const modelCatalog = useMemo(
    () => resolveModelFamilies(undefined, models),
    [models],
  );

  const effectiveModelId =
    selectedModelId ?? settings?.defaultModel ?? modelCatalog.currentModelValue ?? DEFAULT_MODEL;

  const {
    activeFamily,
    isActiveCustomModel,
    customSupportsThinking,
    supportedEfforts,
    hasDynamicThoughtOptions,
    canAdjustEffort,
    currentThoughtValue,
    activeEffortTier,
  } = useMemo(
    () =>
      deriveModelSelectionMeta({
        effectiveModelId,
        families: modelCatalog.families,
        thoughtOverride: selectedThought,
        fallbackThought: settings?.defaultThoughtLevel,
      }),
    [effectiveModelId, modelCatalog.families, selectedThought, settings?.defaultThoughtLevel],
  );

  const currentMode: AcpMode | string =
    selectedMode ?? settings?.defaultMode ?? 'accept-edits';
  const isOrchestratorModel = !isActiveCustomModel && isOrchestratorModelId(activeFamily.id);
  const orchestratorShortSummary = useMemo(
    () =>
      isOrchestratorModel
        ? formatOrchestratorShortSummary(settings?.orchestratorConfig, modelCatalog.families)
        : '',
    [isOrchestratorModel, settings?.orchestratorConfig, modelCatalog.families],
  );
  const orchestratorEffortLabel = useMemo(() => {
    if (!isOrchestratorModel) return '';
    const plannerId = settings?.orchestratorConfig?.planner?.trim() || DEFAULT_ORCHESTRATOR_CONFIG.planner;
    const { effort } = splitModelId(plannerId, modelCatalog.families);
    return EFFORT_LABELS[effort]?.short || effort;
  }, [isOrchestratorModel, settings?.orchestratorConfig?.planner, modelCatalog.families]);

  const activeProvider = useMemo(() => resolveModelProvider(activeFamily).provider, [activeFamily]);

  const handleChangeOrchestratorConfig = useCallback(
    async (next: OrchestratorConfig) => {
      if (savingOrchestratorConfig) return;
      setSavingOrchestratorConfig(true);
      try {
        await bridge.updateSettings({ orchestratorConfig: next });
      } catch (err) {
        emitCaptainToast(
          `保存 Orchestrator 组合失败：${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      } finally {
        setSavingOrchestratorConfig(false);
      }
    },
    [savingOrchestratorConfig],
  );

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(224, Math.max(76, el.scrollHeight))}px`;
  }, []);

  useEffect(() => {
    resizeTextarea();
  }, [draft, resizeTextarea]);

  useEffect(() => {
    const handleFocusComposer = () => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      try {
        el.setSelectionRange(len, len);
      } catch {
        // ignore selection errors
      }
    };
    window.addEventListener('captain-focus-composer', handleFocusComposer);
    return () => window.removeEventListener('captain-focus-composer', handleFocusComposer);
  }, []);

  useLayoutEffect(() => {
    if (!openMenu || openMenu === 'env') {
      setMenuPos((p) => (p.ready ? { ...p, ready: false } : p));
      return;
    }
    const updatePosition = () => {
      const anchor = openMenu === 'plus' ? plusAnchorRef.current : modelAnchorRef.current;
      const menu = portalMenuRef.current;
      if (!anchor || !menu) return;
      const rect = anchor.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pad = 8;

      let left = rect.left;
      if (left + menuRect.width > vw - pad) {
        left = vw - menuRect.width - pad;
      }
      if (left < pad) left = pad;

      let top = rect.top - menuRect.height - 8;
      if (top < pad) {
        top = rect.bottom + 8;
      }
      if (top + menuRect.height > vh - pad) {
        top = Math.max(pad, vh - menuRect.height - pad);
      }
      if (top < pad) top = pad;
      setMenuPos({ left, top, ready: true });
    };

    const raf = window.requestAnimationFrame(updatePosition);
    window.addEventListener('resize', updatePosition);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', updatePosition);
    };
  }, [openMenu, modelQuery, attachFilePickerMode, attachFiles.length, workspacePath]);

  useEffect(() => {
    if ((!openMenu || openMenu === 'env') && !slashOpen && !mentionOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (openMenu && openMenu !== 'env') {
        if (portalMenuRef.current?.contains(target)) return;
        const anchor = openMenu === 'plus' ? plusAnchorRef.current : modelAnchorRef.current;
        if (anchor?.contains(target)) return;
        setOpenMenu(null);
      }
      if (slashOpen && !slashMenuRef.current?.contains(target) && !textareaRef.current?.contains(target)) {
        setSlashOpen(false);
      }
      if (mentionOpen && !mentionMenuRef.current?.contains(target) && !textareaRef.current?.contains(target)) {
        setMentionOpen(false);
      }
    };
    const unregisterEscape = registerEscapeHandler(() => {
      if (openMenu && openMenu !== 'env') {
        setOpenMenu(null);
        return true;
      }
      if (slashOpen) {
        setSlashOpen(false);
        return true;
      }
      if (mentionOpen) {
        setMentionOpen(false);
        return true;
      }
      return false;
    });
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      unregisterEscape();
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [openMenu, slashOpen, mentionOpen]);

  // Fetch slash skill catalog when '/' opens
  useEffect(() => {
    if (!slashOpen) return;
    let cancelled = false;
    void bridge
      .listSkills()
      .then((res) => {
        if (!cancelled && Array.isArray(res?.skills)) {
          setSkillCatalog(res.skills);
        }
      })
      .catch(() => {
        // fallback to DEFAULT_SLASH_COMMANDS
      });
    return () => {
      cancelled = true;
    };
  }, [slashOpen]);

  const slashEntries = useMemo(() => {
    const map = new Map<string, { name: string; description: string }>();
    for (const cmd of DEFAULT_SLASH_COMMANDS) {
      const name = cmd.name.replace(/^\//, '').trim();
      if (name) map.set(name.toLowerCase(), { name, description: cmd.description ?? '' });
    }
    for (const sk of skillCatalog) {
      const name = (sk.slashCommand || sk.name || '').replace(/^\//, '').trim();
      if (!name) continue;
      const lower = name.toLowerCase();
      if (!map.has(lower)) {
        map.set(lower, { name, description: sk.description?.trim() || '技能 / 命令' });
      }
    }
    const q = slashQuery.trim().toLowerCase();
    const list = Array.from(map.values()).filter(
      (entry) =>
        !q ||
        entry.name.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q),
    );
    if (q) {
      list.sort((a, b) => {
        const aPref = a.name.toLowerCase().startsWith(q) ? 0 : 1;
        const bPref = b.name.toLowerCase().startsWith(q) ? 0 : 1;
        return aPref !== bPref ? aPref - bPref : a.name.localeCompare(b.name, 'en');
      });
    }
    return list;
  }, [skillCatalog, slashQuery]);

  useEffect(() => {
    setActiveSlashIdx(0);
  }, [slashQuery, slashOpen]);

  useEffect(() => {
    if (!slashOpen) return;
    slashItemRefs.current[activeSlashIdx]?.scrollIntoView({ block: 'nearest' });
  }, [activeSlashIdx, slashOpen]);

  // @ Mention file search
  useEffect(() => {
    if (!mentionOpen) return;
    if (!workspacePath.trim()) {
      setMentionFiles([]);
      setMentionTruncated(false);
      setMentionLoading(false);
      setActiveMentionIdx(0);
      return;
    }
    let cancelled = false;
    setMentionTruncated(false);
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void bridge
        .listWorkspaceFiles({
          path: workspacePath,
          query: mentionQuery.trim() || undefined,
          limit: 30,
        })
        .then((res) => {
          if (cancelled) return;
          setMentionFiles(res.files ?? []);
          setMentionTruncated(Boolean(res.truncated));
          setActiveMentionIdx(0);
        })
        .catch(() => {
          if (cancelled) return;
          setMentionFiles([]);
          setMentionTruncated(false);
        })
        .finally(() => {
          if (!cancelled) setMentionLoading(false);
        });
    }, 110);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mentionOpen, workspacePath, mentionQuery]);

  // + Menu file browser search
  useEffect(() => {
    if (openMenu !== 'plus' || !attachFilePickerMode) return;
    if (!workspacePath.trim()) {
      setAttachFiles([]);
      setAttachFilesLoading(false);
      return;
    }
    let cancelled = false;
    setAttachFilesLoading(true);
    const timer = window.setTimeout(() => {
      void bridge
        .listWorkspaceFiles({
          path: workspacePath,
          query: attachFileQuery.trim() || undefined,
          limit: 30,
        })
        .then((res) => {
          if (!cancelled) {
            setAttachFiles((res.files ?? []).filter((f) => !f.isDir));
          }
        })
        .catch(() => {
          if (!cancelled) setAttachFiles([]);
        })
        .finally(() => {
          if (!cancelled) setAttachFilesLoading(false);
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [openMenu, attachFilePickerMode, attachFileQuery, workspacePath]);

  const mentionCatalog = useMemo(
    () =>
      buildMentionCatalog({
        query: mentionQuery,
        isCaptainContext: false,
        isUsingDriveOnly: !workspacePath.trim(),
        canAttachDriveDocs: false,
        crewList: [],
        tasks: [],
        driveFiles: [],
        workspaceFiles: mentionFiles,
      }),
    [mentionQuery, workspacePath, mentionFiles],
  );
  const mentionOptions = mentionCatalog.items;
  const mentionSections = mentionCatalog.sections;
  const safeMentionIdx =
    mentionOptions.length > 0 ? Math.min(activeMentionIdx, mentionOptions.length - 1) : 0;

  useEffect(() => {
    if (!mentionOpen) return;
    mentionItemRefs.current[safeMentionIdx]?.scrollIntoView({ block: 'nearest' });
  }, [safeMentionIdx, mentionOpen]);

  const syncDraftMenus = useCallback((val: string, cursor: number) => {
    const slashMatch = findSlashCommandAtCursor(val, cursor);
    if (slashMatch) {
      setSlashOpen(true);
      setSlashQuery(slashMatch.query);
      setMentionOpen(false);
      return;
    }
    setSlashOpen(false);

    const mentionMatch = findMentionSpanAtCursor(val, cursor);
    if (mentionMatch) {
      setMentionOpen(true);
      setMentionQuery(mentionMatch.query);
    } else {
      setMentionOpen(false);
    }
  }, []);

  const applySlashCommand = useCallback(
    (entry: { name: string }) => {
      const el = textareaRef.current;
      const cursor = el?.selectionStart ?? draft.length;
      const { nextValue, nextCursor } = applySlashInsertion(draft, cursor, `/${entry.name} `);
      updateDraft(nextValue);
      setSlashOpen(false);
      setSlashQuery('');
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(nextCursor, nextCursor);
      });
    },
    [draft, updateDraft],
  );

  const attachPaths = useCallback(
    async (paths: string[]) => {
      for (const rawPath of paths) {
        const trimmed = rawPath.trim();
        if (!trimmed) continue;
        try {
          const att = await loadAttachmentFromPath(trimmed);
          updateAttachments((prev) => {
            if (prev.some((p) => p.path && p.path === att.path)) return prev;
            return [...prev, att];
          });
        } catch (err) {
          emitCaptainToast(
            `无法附加文件「${pathBasename(trimmed) || trimmed}」：${err instanceof Error ? err.message : String(err)}`,
            'error',
          );
        }
      }
    },
    [updateAttachments],
  );

  const applyMentionOption = useCallback(
    (option: MentionOption, opts?: { attachContent?: boolean }) => {
      const el = textareaRef.current;
      const cursor = el?.selectionStart ?? draft.length;
      const { nextValue, nextCursor } = applyMentionInsertion(draft, cursor, option.insertText);
      updateDraft(nextValue);
      setMentionOpen(false);
      setMentionQuery('');
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(nextCursor, nextCursor);
      });

      if (opts?.attachContent && option.canAttach && option.group === 'file' && !option.file.isDir) {
        const rel = option.file.path;
        const fullPath =
          /^[A-Za-z]:[\\/]|^\//.test(rel) || !workspacePath
            ? rel
            : `${workspacePath.replace(/[\\/]+$/, '')}\\${rel.replace(/\//g, '\\')}`;
        void attachPaths([fullPath]);
      }
    },
    [draft, updateDraft, workspacePath, attachPaths],
  );

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
      if (imageFiles.length === 0) return;
      e.preventDefault();
      for (const file of imageFiles) {
        try {
          const b64 = await readFileAsBase64(file);
          const name =
            file.name ||
            `截图-${new Date().toLocaleTimeString('zh-CN', { hour12: false }).replace(/:/g, '')}.png`;
          updateAttachments((prev) => [
            ...prev,
            {
              id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              kind: 'image',
              name,
              mimeType: file.type || 'image/png',
              data: b64,
              size: file.size,
            },
          ]);
        } catch {
          setSubmitError('粘贴图片读取失败');
        }
      }
    },
    [updateAttachments],
  );

  const handleImageFileSelect = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (!files || files.length === 0) return;
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        try {
          const b64 = await readFileAsBase64(file);
          updateAttachments((prev) => [
            ...prev,
            {
              id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              kind: 'image',
              name: file.name,
              mimeType: file.type || 'image/png',
              data: b64,
              size: file.size,
            },
          ]);
        } catch {
          setSubmitError(`无法读取图片 ${file.name}`);
        }
      }
      e.target.value = '';
      setOpenMenu(null);
    },
    [updateAttachments],
  );

  const handleSelectFamily = useCallback(
    (fam: AntigravityModelFamily) => {
      const efforts = getSupportedEfforts(fam);
      const nextTier: EffortTier = efforts.includes(activeEffortTier)
        ? activeEffortTier
        : fam.defaultEffort ?? efforts[0] ?? 'high';
      const nextModel = resolveModelId(fam.id, nextTier, modelCatalog.families);
      patchHomeDraft(tabKey, {
        modelId: nextModel,
        thoughtLevel: toAcpThoughtLevel(nextTier) ?? 'high',
      });
      setOpenMenu(null);
    },
    [activeEffortTier, modelCatalog.families, tabKey],
  );

  const handleSelectThoughtLevel = useCallback(
    (acpThought: string, tier: EffortTier) => {
      patchHomeDraft(tabKey, {
        thoughtLevel: acpThought,
        modelId: resolveModelId(activeFamily.id, tier, modelCatalog.families),
      });
    },
    [activeFamily.id, modelCatalog.families, tabKey],
  );

  const handleSelectModelWithThought = useCallback(
    (fam: AntigravityModelFamily, acpThought: string, tier: EffortTier) => {
      patchHomeDraft(tabKey, {
        modelId: resolveModelId(fam.id, tier, modelCatalog.families),
        thoughtLevel: acpThought,
      });
      setOpenMenu(null);
    },
    [modelCatalog.families, tabKey],
  );

  const canSubmit = (draft.trim().length > 0 || attachments.length > 0) && !submitting;

  const handleSubmit = useCallback(async () => {
    const cleanText = draft.trim();
    if ((!cleanText && attachments.length === 0) || submitting) return;
    setLocalSubmitting(true);
    setSubmitError(null);
    setOpenMenu(null);
    setSlashOpen(false);
    setMentionOpen(false);
    try {
      await onSubmitPrompt({
        text: cleanText,
        workspacePath: workspacePath || undefined,
        model: effectiveModelId,
        thoughtLevel: canAdjustEffort ? currentThoughtValue : undefined,
        acpMode: currentMode,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      deleteHomeDraft(tabKey);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '发送失败，请重试');
    } finally {
      setLocalSubmitting(false);
    }
  }, [
    draft,
    attachments,
    submitting,
    onSubmitPrompt,
    tabKey,
    workspacePath,
    effectiveModelId,
    canAdjustEffort,
    currentThoughtValue,
    currentMode,
  ]);

  const handleDropFilesOrDirs = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      try {
        const res = await bridge.inspectPaths(paths);
        const items = res.items ?? [];
        const droppedDir = items.find((it) => it.exists && it.isDir);
        const droppedFiles = items.filter((it) => it.exists && it.isFile);
        if (droppedDir) {
          const isHiddenDot = /(?:^|[\\/])\.[^\\/]+(?:[\\/]|$)/.test(droppedDir.path);
          if (isHiddenDot) {
            emitCaptainToast('不支持将 .git/.agents 等隐藏点目录直接绑定为工作区', 'warning');
          } else {
            updateWorkspacePath(droppedDir.path);
            emitCaptainToast(`已选定工作区「${pathBasename(droppedDir.path) || droppedDir.path}」`, 'success');
          }
        }
        if (droppedFiles.length > 0) {
          await attachPaths(droppedFiles.map((f) => f.path));
        }
      } catch (err) {
        emitCaptainToast(
          `识别拖入路径失败：${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [updateWorkspacePath, attachPaths],
  );

  const isAcpReady = Boolean(runtimeStatus?.acpReady && !runtimeStatus?.authRequired);
  const envDotTone = isAcpReady ? 'is-ready' : runtimeStatus?.authRequired ? 'is-warn' : 'is-err';
  const workspaceLabel = workspacePath ? pathBasename(workspacePath) : '';

  const envFooterExtra = (
    <div className="ws-picker-runtime-row">
      <div className="ws-picker-runtime-status">
        <span className={`capy-home-env-dot ${envDotTone}`} aria-hidden="true" />
        <OverflowFadeText style={{ minWidth: 0 }}>
          {isAcpReady
            ? `Antigravity ACP${runtimeStatus?.acpVersion ? ` v${runtimeStatus.acpVersion}` : ''}`
            : runtimeStatus?.authRequired
              ? 'CLI 未登录'
              : 'ACP 未就绪'}
        </OverflowFadeText>
      </div>
      <div className="ws-picker-runtime-actions">
        {!isAcpReady && (
          <button
            type="button"
            className="btn sm"
            disabled={probingRuntime}
            onClick={() => void onProbeRuntime()}
          >
            <IconRefresh size={12} />
            <span>{probingRuntime ? '探测中' : '重测'}</span>
          </button>
        )}
        {runtimeStatus?.authRequired && (
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              onCopyLoginCmd();
              setOpenMenu(null);
            }}
          >
            <IconAlertTriangle size={12} />
            <span>复制登录</span>
          </button>
        )}
        <button
          type="button"
          className="btn sm ghost"
          onClick={() => {
            setOpenMenu(null);
            onOpenSettings();
          }}
        >
          <IconSettings size={12} />
          <span>环境设置</span>
        </button>
      </div>
    </div>
  );

  return (
    <div
      ref={stageRef}
      className={`capy-home-canvas ${isDragOver ? 'drag-over' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (!isDragOver) setIsDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setIsDragOver(false);
      }}
      onDrop={(e) => {
        setIsDragOver(false);
        const files = Array.from(e.dataTransfer?.files ?? []);
        const paths = files
          .map((f) => (f as File & { path?: string }).path)
          .filter((p): p is string => typeof p === 'string' && p.length > 0);
        if (paths.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          void handleDropFilesOrDirs(paths);
        }
      }}
    >
      <div className="capy-home-center">
        <div className={`composer-shell ${attachments.length > 0 ? 'is-grounded' : ''}`}>
          {slashOpen && (
            <div ref={slashMenuRef} className="slash-menu is-drop-down" role="listbox" aria-label="斜杠命令">
              <div className="slash-menu-scroll">
                {slashEntries.length === 0 ? (
                  <div className="model-popover-empty">未找到匹配的斜杠命令</div>
                ) : (
                  slashEntries.map((entry, idx) => (
                    <button
                      key={entry.name}
                      ref={(el) => {
                        slashItemRefs.current[idx] = el;
                      }}
                      type="button"
                      role="option"
                      aria-selected={idx === activeSlashIdx}
                      className={`slash-menu-item ${idx === activeSlashIdx ? 'active' : ''}`}
                      onMouseEnter={() => setActiveSlashIdx(idx)}
                      onClick={() => applySlashCommand(entry)}
                    >
                      <span className="slash-menu-cmd">/{entry.name}</span>
                      <span className="slash-menu-desc">{entry.description}</span>
                    </button>
                  ))
                )}
              </div>
              <div className="slash-menu-footer">
                <span className="capy-kbd-hint"><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
                <span className="capy-kbd-hint"><kbd>↵</kbd> 插入</span>
                <span className="capy-kbd-hint"><kbd>Esc</kbd> 关闭</span>
              </div>
            </div>
          )}

          {mentionOpen && (
            <div
              ref={mentionMenuRef}
              className="mention-popup is-drop-down"
              role="listbox"
              aria-label="引用工作区文件"
            >
              {!workspacePath.trim() ? (
                <div className="model-popover-empty">请先下方选择本地目录以检索工作区文件</div>
              ) : mentionSections.length === 0 ? (
                <div className="model-popover-empty">
                  {mentionLoading ? '检索中…' : '未找到匹配文件'}
                </div>
              ) : (
                <div className="mention-popup-list">
                  {mentionSections.map((section) => (
                    <React.Fragment key={section.key}>
                      <div className="popover-section-label capy-slash-group-label">
                        {section.label}
                        {mentionLoading ? '（检索中…）' : ''}
                      </div>
                      {section.items.map(({ item, idx }) => {
                        const isActive = idx === safeMentionIdx;
                        const icon =
                          item.group === 'file' && item.file.isDir ? (
                            <IconFolder size={14} />
                          ) : (
                            <IconFile size={14} />
                          );
                        return (
                          <div
                            key={item.id}
                            ref={(el) => {
                              mentionItemRefs.current[idx] = el;
                            }}
                            role="option"
                            aria-selected={isActive}
                            tabIndex={-1}
                            className={`mention-item ${isActive ? 'active' : ''}`}
                            onMouseEnter={() => setActiveMentionIdx(idx)}
                            onClick={() => applyMentionOption(item, { attachContent: false })}
                          >
                            <span className="capy-mention-item-icon" aria-hidden="true">
                              {icon}
                            </span>
                            <OverflowFadeText className="mention-item-path" title={item.label}>
                              {item.label}
                            </OverflowFadeText>
                            {item.group === 'file' && item.file.size ? (
                              <span className="mention-item-size">{formatBytes(item.file.size)}</span>
                            ) : null}
                          </div>
                        );
                      })}
                    </React.Fragment>
                  ))}
                </div>
              )}
              <div className="slash-menu-footer">
                <span className="capy-kbd-hint"><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
                <span className="capy-kbd-hint"><kbd>↵</kbd> 插入</span>
                {mentionTruncated && <span className="text-warning">结果已截断</span>}
                <span className="capy-kbd-hint"><kbd>Esc</kbd> 关闭</span>
              </div>
            </div>
          )}

          <div className="capy-home-composer">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => void handleImageFileSelect(e)}
            />

            {submitError && (
              <div className="composer-error-bar" role="alert">
                <span>{submitError}</span>
                <button
                  type="button"
                  className="icon-btn sm"
                  onClick={() => setSubmitError(null)}
                  aria-label="关闭错误提示"
                >
                  <IconClose size={12} />
                </button>
              </div>
            )}

            <ComposerAttachmentChips
              attachments={attachments}
              onRemove={(idx) =>
                updateAttachments((prev) => prev.filter((_, i) => i !== idx))
              }
              onPreviewImage={handlePreviewImage}
            />

            <div className="composer-input-wrap">
              <textarea
                ref={textareaRef}
                className="capy-home-textarea"
                rows={3}
                autoFocus
                disabled={submitting}
                aria-label="问点什么"
                value={draft}
                onChange={(e) => {
                  const val = e.target.value;
                  const cursor = e.target.selectionStart ?? val.length;
                  setSubmitError(null);
                  updateDraft(val);
                  if (!isComposingRef.current) {
                    syncDraftMenus(val, cursor);
                  }
                }}
                onPaste={(e) => void handlePaste(e)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                  setIsComposing(true);
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  setIsComposing(false);
                  const el = e.currentTarget;
                  syncDraftMenus(el.value, el.selectionStart ?? el.value.length);
                }}
                onBlur={() => {
                  isComposingRef.current = false;
                  setIsComposing(false);
                }}
                onKeyDown={(e) => {
                  if (isComposingRef.current || e.nativeEvent.isComposing) return;

                  if (slashOpen && slashEntries.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setActiveSlashIdx((i) => (i + 1) % slashEntries.length);
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setActiveSlashIdx((i) => (i - 1 + slashEntries.length) % slashEntries.length);
                      return;
                    }
                    if (e.key === 'Enter' || e.key === 'Tab') {
                      e.preventDefault();
                      const item = slashEntries[activeSlashIdx];
                      if (item) applySlashCommand(item);
                      return;
                    }
                  }

                  if (mentionOpen && mentionOptions.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setActiveMentionIdx((i) => (i + 1) % mentionOptions.length);
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setActiveMentionIdx((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
                      return;
                    }
                    if (e.key === 'Enter' || e.key === 'Tab') {
                      e.preventDefault();
                      const item = mentionOptions[safeMentionIdx];
                      if (item) {
                        const wantsAttach = e.key !== 'Tab' && (e.shiftKey || e.altKey) && item.canAttach;
                        applyMentionOption(item, { attachContent: wantsAttach });
                      }
                      return;
                    }
                  }

                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
              />
              {!draft && !isComposing && (
                <div className="composer-placeholder" aria-hidden="true">
                  问点什么
                  <span className="composer-placeholder-suffix">
                    ，输入 / 使用命令，@ 引用上下文
                  </span>
                </div>
              )}
            </div>

            <div className="capy-home-toolbar">
              <div className="composer-picker-anchor">
                <button
                  ref={plusAnchorRef}
                  type="button"
                  className={`icon-btn sm composer-plus-btn ${openMenu === 'plus' ? 'active' : ''}`}
                  title="添加附件或更多操作"
                  aria-label="添加附件或更多操作"
                  onClick={() => {
                    setAttachFilePickerMode(false);
                    setOpenMenu((m) => (m === 'plus' ? null : 'plus'));
                  }}
                >
                  <IconPlus size={14} />
                </button>

                {openMenu === 'plus' &&
                  typeof document !== 'undefined' &&
                  createPortal(
                    <div
                      ref={portalMenuRef}
                      className="attach-popover"
                      role="menu"
                      style={{
                        position: 'fixed',
                        left: menuPos.left,
                        top: menuPos.top,
                        bottom: 'auto',
                        right: 'auto',
                        zIndex: 'var(--z-popover)' as unknown as number,
                        ...(menuPos.ready ? {} : { visibility: 'hidden' }),
                      }}
                    >
                      {!attachFilePickerMode ? (
                        <>
                          <button
                            type="button"
                            className="popover-menu-item"
                            onClick={() => fileInputRef.current?.click()}
                          >
                            <IconImage size={14} />
                            <span>添加图片（本地选择 / {formatShortcut('V')} 粘贴）</span>
                          </button>
                          {workspacePath.trim() && (
                            <button
                              type="button"
                              className="popover-menu-item"
                              onClick={() => {
                                setAttachFilePickerMode(true);
                                setAttachFileQuery('');
                              }}
                            >
                              <IconPaperclip size={14} />
                              <span>附加工作区文件…</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="popover-menu-item"
                            onClick={() => {
                              setOpenMenu(null);
                              void onPickWorkspace();
                            }}
                          >
                            <IconFolder size={14} />
                            <span>选择工作区目录…</span>
                          </button>
                          <button
                            type="button"
                            className="popover-menu-item"
                            onClick={() => {
                              setOpenMenu(null);
                              onNewCaptain();
                            }}
                          >
                            <IconPlus size={14} />
                            <span>创建常驻船长…</span>
                          </button>
                        </>
                      ) : (
                        <div className="attach-file-picker">
                          <div className="model-popover-search">
                            <IconSearch size={14} />
                            <input
                              type="text"
                              className="model-search-input"
                              placeholder="搜索仓库文件"
                              value={attachFileQuery}
                              autoFocus
                              onChange={(e) => setAttachFileQuery(e.target.value)}
                            />
                            <button
                              type="button"
                              className="icon-btn sm"
                              onClick={() => setAttachFilePickerMode(false)}
                              title="返回"
                            >
                              <IconClose size={12} />
                            </button>
                          </div>
                          <div className="attach-file-list">
                            {attachFilesLoading ? (
                              <div className="model-popover-empty">加载中…</div>
                            ) : attachFiles.length === 0 ? (
                              <div className="model-popover-empty">暂无可附加文件</div>
                            ) : (
                              attachFiles.map((f) => (
                                <button
                                  key={f.path}
                                  type="button"
                                  className="mention-item"
                                  onClick={() => {
                                    const fullPath =
                                      /^[A-Za-z]:[\\/]|^\//.test(f.path) || !workspacePath
                                        ? f.path
                                        : `${workspacePath.replace(/[\\/]+$/, '')}\\${f.path.replace(/\//g, '\\')}`;
                                    void attachPaths([fullPath]);
                                    setOpenMenu(null);
                                    setAttachFilePickerMode(false);
                                  }}
                                >
                                  <IconFile size={14} />
                                  <OverflowFadeText className="mention-item-path">{f.path}</OverflowFadeText>
                                </button>
                              ))
                            )}
                          </div>
                        </div>
                      )}
                    </div>,
                    document.body,
                  )}
              </div>

              <div className="composer-picker-anchor is-model">
                <button
                  ref={modelAnchorRef}
                  type="button"
                  className={`composer-picker-btn composer-model-unified-btn ${openMenu === 'model' ? 'open' : ''}`}
                  title={
                    isOrchestratorModel
                      ? `Orchestrator 组合：${orchestratorShortSummary}（点击配置规划与执行模型）`
                      : `模型：${activeFamily.displayName}`
                  }
                  onClick={() => {
                    setModelQuery('');
                    setOpenMenu((m) => (m === 'model' ? null : 'model'));
                  }}
                >
                  <IconProviderLogo provider={activeProvider} size={14} />
                  <OverflowFadeText className="composer-picker-label">{activeFamily.displayName}</OverflowFadeText>
                  {isOrchestratorModel ? (
                    orchestratorEffortLabel && (
                      <span className="composer-effort-inline">{orchestratorEffortLabel}</span>
                    )
                  ) : (
                    canAdjustEffort && (
                      <span className="composer-effort-inline">
                        {EFFORT_LABELS[activeEffortTier]?.short || activeEffortTier}
                      </span>
                    )
                  )}
                  <IconChevDown size={14} className="composer-picker-chev" />
                </button>

                {openMenu === 'model' && (
                  <ModelEffortPopover
                    popoverRef={portalMenuRef}
                    portal
                    style={{
                      position: 'fixed',
                      left: menuPos.left,
                      top: menuPos.top,
                      bottom: 'auto',
                      right: 'auto',
                      zIndex: 'var(--z-popover)' as unknown as number,
                      ...(menuPos.ready ? {} : { visibility: 'hidden' }),
                    }}
                    families={modelCatalog.families}
                    activeFamily={activeFamily}
                    isActiveCustomModel={isActiveCustomModel}
                    customSupportsThinking={customSupportsThinking}
                    supportedEfforts={supportedEfforts}
                    hasDynamicThoughtOptions={hasDynamicThoughtOptions}
                    canAdjustEffort={canAdjustEffort}
                    currentThoughtValue={currentThoughtValue}
                    activeEffortTier={activeEffortTier}
                    orchestratorConfig={settings?.orchestratorConfig}
                    savingOrchestratorConfig={savingOrchestratorConfig}
                    modelQuery={modelQuery}
                    onModelQueryChange={setModelQuery}
                    onSelectModelFamily={handleSelectFamily}
                    onSelectThoughtLevel={handleSelectThoughtLevel}
                    onSelectModelWithThought={handleSelectModelWithThought}
                    onChangeOrchestratorConfig={(next) =>
                      void handleChangeOrchestratorConfig(next)
                    }
                    onClose={() => setOpenMenu(null)}
                  />
                )}
              </div>

              <div style={{ flex: 1, minWidth: 6 }} />

              <button
                type="button"
                className={`capy-home-send-btn send-btn ${!canSubmit ? 'is-idle-empty' : ''}`}
                disabled={submitting}
                aria-disabled={!canSubmit}
                onClick={() => {
                  if (!canSubmit) {
                    textareaRef.current?.focus();
                    return;
                  }
                  void handleSubmit();
                }}
                title="发送并新建会话 (Enter)"
                aria-label="发送"
              >
                <IconArrowUp size={14} />
              </button>
            </div>
          </div>
        </div>

        <div className="composer-meta-footer capy-composer-bottom-bar">
          <button
            ref={envAnchorRef}
            type="button"
            className={`composer-env-link ${openMenu === 'env' ? 'open' : ''}`}
            title={
              workspacePath
                ? `${workspacePath} · ${
                    isAcpReady
                      ? `Antigravity ACP${runtimeStatus?.acpVersion ? ` v${runtimeStatus.acpVersion}` : ''} 已就绪`
                      : runtimeStatus?.authRequired
                        ? 'Antigravity CLI 尚未登录'
                        : runtimeStatus?.error || 'Antigravity ACP 状态异常'
                  }`
                : isAcpReady
                  ? `Local · Antigravity ACP${runtimeStatus?.acpVersion ? ` v${runtimeStatus.acpVersion}` : ''} 已就绪`
                  : runtimeStatus?.authRequired
                    ? 'Antigravity CLI 尚未登录'
                    : runtimeStatus?.error || 'Antigravity ACP 状态异常'
            }
            onClick={() => setOpenMenu((m) => (m === 'env' ? null : 'env'))}
          >
            <IconMonitor size={12} />
            <span className="composer-env-text">
              {workspaceLabel ? `Local · ${workspaceLabel}` : 'Local'}
            </span>
            <span
              className={`composer-env-dot capy-home-env-dot ${envDotTone}`}
              aria-hidden="true"
            />
            <IconChevUp size={12} className="composer-picker-chev" />
          </button>

          <WorkspacePickerPopover
            open={openMenu === 'env'}
            anchorRef={envAnchorRef}
            workspacePath={workspacePath}
            recentWorkspaces={recentWorkspaces}
            onClose={() => setOpenMenu(null)}
            onBindPath={(nextPath) => updateWorkspacePath(nextPath)}
            onPickNativeFolder={onPickWorkspace}
            onClearWorkspace={workspacePath ? () => updateWorkspacePath('') : undefined}
            footerExtra={envFooterExtra}
          />
        </div>
      </div>

      {previewImage && (
        <React.Suspense fallback={null}>
          <LazyImageLightbox
            src={previewImage.src}
            alt={previewImage.alt}
            onClose={() => setPreviewImage(null)}
          />
        </React.Suspense>
      )}
    </div>
  );
};
