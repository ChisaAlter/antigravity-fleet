import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ANTIGRAVITY_MODELS,
  DEFAULT_COMPACT_AT,
  DEFAULT_DISPATCH_MODE,
  DEFAULT_MAX_CREW,
  DEFAULT_MODE,
  DEFAULT_MODEL,
  DEFAULT_ORCHESTRATOR_CONFIG,
  DEFAULT_THEME,
  DEFAULT_THOUGHT_LEVEL,
  MODEL_GROUP_ORDER,
  mergeModelsWithCustom,
  resolveModelFamilies,
  type AcpMode,
  type AcpThoughtLevel,
  type AntigravityModelInfo,
  type AppSettings,
  type CrewDefaultsConfig,
  type CrewModelProfile,
  type CrewRole,
  type CustomModelConfig,
  type CustomModelTestResult,
  type DispatchMode,
  type OrchestratorConfig,
  type RemoteSSHNodeConfig,
  type RemoteSSHTestResult,
  type RemoteStatus,
  type RuntimeEnvironmentStatus,
  type ThemePreference,
  type WorkflowPolicy,
  type WorkspaceOption,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { IconSearch } from './Icons';
import { useToast } from './Toast';
import { FleetSection } from './settings/FleetSection';
import { GeneralSection } from './settings/GeneralSection';
import { ModelsSection } from './settings/ModelsSection';
import { RemoteSection } from './settings/RemoteSection';
import { RuntimeSection } from './settings/RuntimeSection';
import { SETTINGS_SECTION_ICONS } from './settings/SettingsSidebar';
import { WorkflowSection } from './settings/WorkflowSection';
import { formatPickFolderError, pathBasename } from '../utils/paths';
import {
  CREW_ROLE_ROWS,
  SETTINGS_SECTIONS,
  clampMaxCrew,
  createEmptyCustomModelForm,
  generateCustomModelId,
  matchesSettingsSection,
  normalizeCrewDefaults,
  normalizeCrewProfile,
  normalizeCustomModels,
  normalizeRemoteSsh,
  normalizeThoughtLevel,
  normalizeWorkflowPolicy,
  resolveTierProfilePatch,
  validateAutoCompactInput,
  validateCustomContextWindowInput,
  validateMaxCrewInput,
  validateSshPortInput,
  type CustomModelFormState,
  type SettingsSectionId,
} from './settings/settingsHelpers';

const CLEAN_SECTION_DIRTY: Record<SettingsSectionId, boolean> = {
  general: false,
  fleet: false,
  models: false,
  workflow: false,
  runtime: false,
  remote: false,
};

function sanitizeRemoteSshForSave(cfg: RemoteSSHNodeConfig, port: number): RemoteSSHNodeConfig {
  return {
    enabled: Boolean(cfg.enabled),
    label: (cfg.label ?? '').trim() || undefined,
    host: (cfg.host ?? '').trim(),
    port,
    identityFile: (cfg.identityFile ?? '').trim() || undefined,
    remoteBin: (cfg.remoteBin ?? '').trim() || 'antigravity',
    remoteWorkspace: (cfg.remoteWorkspace ?? '').trim() || undefined,
  };
}

export interface SettingsViewProps {
  settings: AppSettings | null;
  runtimeStatus: RuntimeEnvironmentStatus | null;
  remoteStatus?: RemoteStatus | null;
  models: AntigravityModelInfo[];
  recentWorkspaces: WorkspaceOption[];
  initialSection?: SettingsSectionId;
  sectionRequestNonce?: number;
  activeSection?: SettingsSectionId;
  searchQuery?: string;
  onSelectSection?: (section: SettingsSectionId) => void;
  onSearchQueryChange?: (query: string) => void;
  onSectionDirtyChange?: (dirtyMap: Record<SettingsSectionId, boolean>) => void;
  onSetTheme: (theme: ThemePreference) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = React.memo(
  ({
    settings,
    runtimeStatus,
    remoteStatus,
    models,
    recentWorkspaces,
    initialSection,
    sectionRequestNonce,
    activeSection: controlledActiveSection,
    searchQuery: controlledSearchQuery,
    onSelectSection: _onSelectSection,
    onSearchQueryChange,
    onSectionDirtyChange,
    onSetTheme,
    onDirtyChange,
  }) => {
    const toast = useToast();
    const [localActiveSection, setLocalActiveSection] = useState<SettingsSectionId>(
      initialSection ?? 'general',
    );
    const [localSearchQuery, setLocalSearchQuery] = useState('');
    const activeSection = controlledActiveSection ?? localActiveSection;
    const searchQuery = controlledSearchQuery ?? localSearchQuery;
    const setSearchQuery = useCallback(
      (next: string) => {
        if (onSearchQueryChange) onSearchQueryChange(next);
        else setLocalSearchQuery(next);
      },
      [onSearchQueryChange],
    );
    const [envStatus, setEnvStatus] = useState<RuntimeEnvironmentStatus | null>(runtimeStatus);
    const pstackDetected = Boolean(envStatus?.pstackDetected);

    useEffect(() => {
      if (controlledActiveSection === undefined && initialSection) {
        setLocalActiveSection(initialSection);
        setLocalSearchQuery('');
      }
    }, [controlledActiveSection, initialSection, sectionRequestNonce]);

    const [draft, setDraft] = useState<AppSettings>(() => ({
      themePreference: settings?.themePreference ?? DEFAULT_THEME,
      defaultModel: settings?.defaultModel ?? DEFAULT_MODEL,
      defaultThoughtLevel: normalizeThoughtLevel(settings?.defaultThoughtLevel),
      defaultMode: (settings?.defaultMode as AcpMode) || DEFAULT_MODE,
      dispatchMode: settings?.dispatchMode ?? DEFAULT_DISPATCH_MODE,
      autoWakeCaptain: settings?.autoWakeCaptain ?? true,
      maxConcurrentCrew: clampMaxCrew(settings?.maxConcurrentCrew ?? DEFAULT_MAX_CREW),
      autoCompactAt: settings?.autoCompactAt ?? DEFAULT_COMPACT_AT,
      worktreeBaseDir: settings?.worktreeBaseDir ?? '',
      knownProjects: settings?.knownProjects ?? [],
      antigravityBinPath: settings?.antigravityBinPath ?? '',
      acpSandbox: Boolean(settings?.acpSandbox),
      acpDisableTelemetry: Boolean(settings?.acpDisableTelemetry),
      crewDefaults: normalizeCrewDefaults(settings?.crewDefaults),
      remoteSsh: normalizeRemoteSsh(settings?.remoteSsh),
      workflowPolicy: normalizeWorkflowPolicy(
        settings?.workflowPolicy,
        Boolean(runtimeStatus?.pstackDetected),
      ),
      customModels: normalizeCustomModels(settings?.customModels),
      orchestratorConfig: settings?.orchestratorConfig ?? { ...DEFAULT_ORCHESTRATOR_CONFIG },
    }));

    const [maxCrewInput, setMaxCrewInput] = useState(
      String(clampMaxCrew(settings?.maxConcurrentCrew ?? DEFAULT_MAX_CREW)),
    );
    const [maxCrewError, setMaxCrewError] = useState<string | null>(null);
    const [autoCompactInput, setAutoCompactInput] = useState(
      String(settings?.autoCompactAt ?? DEFAULT_COMPACT_AT),
    );
    const [autoCompactError, setAutoCompactError] = useState<string | null>(null);
    const [sshPortInput, setSshPortInput] = useState(String(settings?.remoteSsh?.port || 22));
    const [sshPortError, setSshPortError] = useState<string | null>(null);

    const [roleMatrixOpen, setRoleMatrixOpen] = useState(false);
    const [customFormOpen, setCustomFormOpen] = useState(false);
    const [customForm, setCustomForm] = useState<CustomModelFormState>(() =>
      createEmptyCustomModelForm(),
    );
    const [customFormError, setCustomFormError] = useState<string | null>(null);
    const [testingCustomForm, setTestingCustomForm] = useState(false);
    const [customFormTestResult, setCustomFormTestResult] =
      useState<CustomModelTestResult | null>(null);
    const [testingCardIds, setTestingCardIds] = useState<Record<string, boolean>>({});
    const [cardTestResults, setCardTestResults] = useState<
      Record<string, CustomModelTestResult | undefined>
    >({});
    const [testingSsh, setTestingSsh] = useState(false);
    const [sshTestResult, setSshTestResult] = useState<RemoteSSHTestResult | null>(null);
    const [newProjectPath, setNewProjectPath] = useState('');
    const [pickingFolder, setPickingFolder] = useState(false);
    const [pickingWorktreeBaseDir, setPickingWorktreeBaseDir] = useState(false);
    const [savingModels, setSavingModels] = useState(false);
    const [savingOrchestratorConfig, setSavingOrchestratorConfig] = useState(false);
    const [confirmResetDefaults, setConfirmResetDefaults] = useState(false);
    const [resettingDefaults, setResettingDefaults] = useState(false);
    const [applyingBinPath, setApplyingBinPath] = useState(false);
    const [probing, setProbing] = useState(false);
    const [loggingOut, setLoggingOut] = useState(false);
    const [confirmLogout, setConfirmLogout] = useState(false);
    const [projectBusy, setProjectBusy] = useState(false);
    const [statusFeedback, setStatusFeedback] = useState<{
      tone: 'ok' | 'error';
      text: string;
    } | null>(null);
    const [binPathFeedback, setBinPathFeedback] = useState<{
      tone: 'ok' | 'error';
      text: string;
    } | null>(null);
    const [runtimeMsg, setRuntimeMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(
      null,
    );
    const [projectFeedback, setProjectFeedback] = useState<{
      tone: 'ok' | 'error';
      text: string;
    } | null>(null);

    const pendingKeysRef = useRef<Set<keyof AppSettings>>(new Set());
    const pendingTimersRef = useRef<Partial<Record<keyof AppSettings, number>>>({});
    const pendingPayloadsRef = useRef<Partial<AppSettings>>({});
    const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
    const mountedRef = useRef(true);

    const clearPendingTimers = useCallback(() => {
      for (const timer of Object.values(pendingTimersRef.current)) {
        if (typeof timer === 'number') window.clearTimeout(timer);
      }
      pendingTimersRef.current = {};
      pendingPayloadsRef.current = {};
      pendingKeysRef.current.clear();
    }, []);

    const persistSettingsPatch = useCallback(
      (patch: Partial<AppSettings>, opts?: { showSavedStatus?: boolean }) => {
        const keys = Object.keys(patch) as Array<keyof AppSettings>;
        for (const k of keys) {
          pendingKeysRef.current.add(k);
        }
        const task = saveQueueRef.current
          .catch(() => undefined)
          .then(async () => {
            try {
              const updated = await bridge.updateSettings(patch);
              for (const k of keys) {
                if (!(k in pendingTimersRef.current)) {
                  pendingKeysRef.current.delete(k);
                }
              }
              if (!mountedRef.current) return;
              setDraft((prev) => ({
                ...prev,
                defaultModel: pendingKeysRef.current.has('defaultModel')
                  ? prev.defaultModel
                  : updated.defaultModel,
                defaultThoughtLevel: pendingKeysRef.current.has('defaultThoughtLevel')
                  ? prev.defaultThoughtLevel
                  : normalizeThoughtLevel(updated.defaultThoughtLevel),
                defaultMode: pendingKeysRef.current.has('defaultMode')
                  ? prev.defaultMode
                  : (updated.defaultMode as AcpMode) || DEFAULT_MODE,
                dispatchMode: pendingKeysRef.current.has('dispatchMode')
                  ? prev.dispatchMode
                  : updated.dispatchMode,
                autoWakeCaptain: pendingKeysRef.current.has('autoWakeCaptain')
                  ? prev.autoWakeCaptain
                  : updated.autoWakeCaptain,
                maxConcurrentCrew: pendingKeysRef.current.has('maxConcurrentCrew')
                  ? prev.maxConcurrentCrew
                  : clampMaxCrew(updated.maxConcurrentCrew ?? DEFAULT_MAX_CREW),
                autoCompactAt: pendingKeysRef.current.has('autoCompactAt')
                  ? prev.autoCompactAt
                  : (updated.autoCompactAt ?? DEFAULT_COMPACT_AT),
                worktreeBaseDir: pendingKeysRef.current.has('worktreeBaseDir')
                  ? prev.worktreeBaseDir
                  : (updated.worktreeBaseDir ?? ''),
                antigravityBinPath: pendingKeysRef.current.has('antigravityBinPath')
                  ? prev.antigravityBinPath
                  : (updated.antigravityBinPath ?? ''),
                acpSandbox: pendingKeysRef.current.has('acpSandbox')
                  ? prev.acpSandbox
                  : Boolean(updated.acpSandbox),
                acpDisableTelemetry: pendingKeysRef.current.has('acpDisableTelemetry')
                  ? prev.acpDisableTelemetry
                  : Boolean(updated.acpDisableTelemetry),
                crewDefaults: pendingKeysRef.current.has('crewDefaults')
                  ? prev.crewDefaults
                  : normalizeCrewDefaults(updated.crewDefaults),
                remoteSsh: pendingKeysRef.current.has('remoteSsh')
                  ? prev.remoteSsh
                  : normalizeRemoteSsh(updated.remoteSsh),
                workflowPolicy: pendingKeysRef.current.has('workflowPolicy')
                  ? prev.workflowPolicy
                  : normalizeWorkflowPolicy(updated.workflowPolicy, pstackDetected),
              }));
              if (opts?.showSavedStatus !== false) {
                setStatusFeedback({ tone: 'ok', text: '已自动保存' });
              }
            } catch (err) {
              for (const k of keys) {
                if (!(k in pendingTimersRef.current)) {
                  pendingKeysRef.current.delete(k);
                }
              }
              const errMsg = err instanceof Error ? err.message : String(err);
              if (mountedRef.current) {
                setStatusFeedback({ tone: 'error', text: errMsg });
              }
              toast.error(`自动保存设置失败：${errMsg}`);
            }
          });
        saveQueueRef.current = task;
        return task;
      },
      [pstackDetected, toast],
    );

    const flushDebouncedKey = useCallback(
      (key: keyof AppSettings) => {
        const timer = pendingTimersRef.current[key];
        if (typeof timer === 'number') {
          window.clearTimeout(timer);
        }
        delete pendingTimersRef.current[key];
        if (key in pendingPayloadsRef.current) {
          const val = pendingPayloadsRef.current[key];
          delete pendingPayloadsRef.current[key];
          void persistSettingsPatch({ [key]: val } as Partial<AppSettings>);
        }
      },
      [persistSettingsPatch],
    );

    const scheduleDebouncedSave = useCallback(
      <K extends keyof AppSettings>(key: K, value: AppSettings[K], delayMs = 450) => {
        const prevTimer = pendingTimersRef.current[key];
        if (typeof prevTimer === 'number') {
          window.clearTimeout(prevTimer);
        }
        pendingKeysRef.current.add(key);
        pendingPayloadsRef.current[key] = value;
        pendingTimersRef.current[key] = window.setTimeout(() => {
          flushDebouncedKey(key);
        }, delayMs);
      },
      [flushDebouncedKey],
    );

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        const flushedPatch: Partial<AppSettings> = {};
        for (const [key, timer] of Object.entries(pendingTimersRef.current)) {
          if (typeof timer === 'number') window.clearTimeout(timer);
          const typedKey = key as keyof AppSettings;
          if (typedKey in pendingPayloadsRef.current) {
            (flushedPatch as Record<string, unknown>)[key] = pendingPayloadsRef.current[typedKey];
          }
        }
        pendingTimersRef.current = {};
        pendingPayloadsRef.current = {};
        if (Object.keys(flushedPatch).length > 0) {
          void bridge.updateSettings(flushedPatch).catch(() => undefined);
        }
      };
    }, []);

    useEffect(() => {
      if (runtimeStatus) setEnvStatus(runtimeStatus);
    }, [runtimeStatus]);

    useEffect(() => {
      if (!settings) return;
      const pending = pendingKeysRef.current;
      setDraft((prev) => ({
        themePreference: settings.themePreference ?? DEFAULT_THEME,
        defaultModel: pending.has('defaultModel') ? prev.defaultModel : settings.defaultModel,
        defaultThoughtLevel: pending.has('defaultThoughtLevel')
          ? prev.defaultThoughtLevel
          : normalizeThoughtLevel(settings.defaultThoughtLevel),
        defaultMode: pending.has('defaultMode')
          ? prev.defaultMode
          : (settings.defaultMode as AcpMode) || DEFAULT_MODE,
        dispatchMode: pending.has('dispatchMode') ? prev.dispatchMode : settings.dispatchMode,
        autoWakeCaptain: pending.has('autoWakeCaptain')
          ? prev.autoWakeCaptain
          : settings.autoWakeCaptain,
        maxConcurrentCrew: pending.has('maxConcurrentCrew')
          ? prev.maxConcurrentCrew
          : clampMaxCrew(settings.maxConcurrentCrew),
        autoCompactAt: pending.has('autoCompactAt') ? prev.autoCompactAt : settings.autoCompactAt,
        worktreeBaseDir: pending.has('worktreeBaseDir')
          ? prev.worktreeBaseDir
          : settings.worktreeBaseDir ?? '',
        knownProjects: settings.knownProjects ?? [],
        antigravityBinPath: pending.has('antigravityBinPath')
          ? prev.antigravityBinPath
          : settings.antigravityBinPath ?? '',
        acpSandbox: pending.has('acpSandbox') ? prev.acpSandbox : Boolean(settings.acpSandbox),
        acpDisableTelemetry: pending.has('acpDisableTelemetry')
          ? prev.acpDisableTelemetry
          : Boolean(settings.acpDisableTelemetry),
        crewDefaults: pending.has('crewDefaults')
          ? prev.crewDefaults
          : normalizeCrewDefaults(settings.crewDefaults),
        remoteSsh: pending.has('remoteSsh')
          ? prev.remoteSsh
          : normalizeRemoteSsh(settings.remoteSsh),
        workflowPolicy: pending.has('workflowPolicy')
          ? prev.workflowPolicy
          : normalizeWorkflowPolicy(settings.workflowPolicy, pstackDetected),
        customModels: pending.has('customModels')
          ? prev.customModels
          : normalizeCustomModels(settings.customModels),
        orchestratorConfig:
          settings.orchestratorConfig ?? prev.orchestratorConfig ?? { ...DEFAULT_ORCHESTRATOR_CONFIG },
      }));
      if (!pending.has('maxConcurrentCrew')) {
        setMaxCrewInput(String(clampMaxCrew(settings.maxConcurrentCrew ?? DEFAULT_MAX_CREW)));
        setMaxCrewError(null);
      }
      if (!pending.has('autoCompactAt')) {
        setAutoCompactInput(String(settings.autoCompactAt ?? DEFAULT_COMPACT_AT));
        setAutoCompactError(null);
      }
      if (!pending.has('remoteSsh')) {
        setSshPortInput(String(settings.remoteSsh?.port || 22));
        setSshPortError(null);
      }
    }, [settings, pstackDetected]);

    const customModels = useMemo(
      () => normalizeCustomModels(draft.customModels),
      [draft.customModels],
    );
    const catalogModels = useMemo(() => {
      const base = models.length > 0 ? models : ANTIGRAVITY_MODELS;
      return mergeModelsWithCustom(base, customModels);
    }, [models, customModels]);
    const families = useMemo(
      () => resolveModelFamilies(undefined, catalogModels).families,
      [catalogModels],
    );
    const groupedFamilies = useMemo(() => {
      return MODEL_GROUP_ORDER.map((group) => ({
        group,
        items: families.filter((f) => f.group === group),
      })).filter((g) => g.items.length > 0);
    }, [families]);

    const crewDefaults = useMemo(
      () => normalizeCrewDefaults(draft.crewDefaults),
      [draft.crewDefaults],
    );
    const remoteSsh = useMemo(() => normalizeRemoteSsh(draft.remoteSsh), [draft.remoteSsh]);
    const workflowPolicy = useMemo(
      () => normalizeWorkflowPolicy(draft.workflowPolicy, pstackDetected),
      [draft.workflowPolicy, pstackDetected],
    );

    const customizedRoleCount = useMemo(() => {
      const map = crewDefaults.roleProfiles ?? {};
      return CREW_ROLE_ROWS.filter(({ role }) => {
        const p = map[role];
        return Boolean(p && (p.model || p.thoughtLevel || p.mode || p.executionTarget));
      }).length;
    }, [crewDefaults.roleProfiles]);

    const binPathDirty = useMemo(() => {
      if (!settings) return false;
      return (draft.antigravityBinPath ?? '').trim() !== (settings.antigravityBinPath ?? '').trim();
    }, [settings, draft.antigravityBinPath]);

    useEffect(() => {
      onDirtyChange?.(false);
    }, [onDirtyChange]);

    useEffect(() => {
      onSectionDirtyChange?.(CLEAN_SECTION_DIRTY);
    }, [onSectionDirtyChange]);

    const handleResetDefaults = useCallback(async () => {
      if (resettingDefaults) return;
      clearPendingTimers();
      setResettingDefaults(true);
      setStatusFeedback(null);
      const defaultCrew = normalizeCrewDefaults(undefined);
      const defaultSsh = normalizeRemoteSsh(undefined);
      const defaultWorkflow = normalizeWorkflowPolicy(undefined, pstackDetected);
      try {
        const updated = await bridge.updateSettings({
          themePreference: DEFAULT_THEME,
          defaultModel: DEFAULT_MODEL,
          defaultThoughtLevel: DEFAULT_THOUGHT_LEVEL,
          defaultMode: DEFAULT_MODE,
          dispatchMode: DEFAULT_DISPATCH_MODE,
          autoWakeCaptain: true,
          maxConcurrentCrew: DEFAULT_MAX_CREW,
          autoCompactAt: DEFAULT_COMPACT_AT,
          worktreeBaseDir: '',
          antigravityBinPath: '',
          acpSandbox: false,
          acpDisableTelemetry: false,
          crewDefaults: defaultCrew,
          remoteSsh: {
            enabled: false,
            host: '',
            port: 22,
            remoteBin: 'antigravity',
          },
          workflowPolicy: defaultWorkflow,
        });
        onSetTheme(DEFAULT_THEME);
        const savedMaxCrew = clampMaxCrew(updated.maxConcurrentCrew ?? DEFAULT_MAX_CREW);
        const savedCompact = updated.autoCompactAt ?? DEFAULT_COMPACT_AT;
        const savedSsh = normalizeRemoteSsh(updated.remoteSsh ?? defaultSsh);
        setMaxCrewInput(String(savedMaxCrew));
        setMaxCrewError(null);
        setAutoCompactInput(String(savedCompact));
        setAutoCompactError(null);
        setSshPortInput(String(savedSsh.port || 22));
        setSshPortError(null);
        setBinPathFeedback(null);
        setSshTestResult(null);
        setConfirmResetDefaults(false);
        setDraft({
          ...updated,
          themePreference: updated.themePreference ?? DEFAULT_THEME,
          maxConcurrentCrew: savedMaxCrew,
          autoCompactAt: savedCompact,
          worktreeBaseDir: updated.worktreeBaseDir ?? '',
          antigravityBinPath: updated.antigravityBinPath ?? '',
          acpSandbox: Boolean(updated.acpSandbox),
          acpDisableTelemetry: Boolean(updated.acpDisableTelemetry),
          defaultThoughtLevel: normalizeThoughtLevel(updated.defaultThoughtLevel),
          crewDefaults: normalizeCrewDefaults(updated.crewDefaults),
          remoteSsh: savedSsh,
          workflowPolicy: normalizeWorkflowPolicy(updated.workflowPolicy, pstackDetected),
          customModels: normalizeCustomModels(updated.customModels),
        });
        const msg = '已恢复默认设置并生效（保留常用目录与自定义模型）';
        setStatusFeedback({ tone: 'ok', text: msg });
        toast.success(msg);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        setStatusFeedback({ tone: 'error', text: errMsg });
        toast.error(`恢复默认设置失败：${errMsg}`);
      } finally {
        setResettingDefaults(false);
      }
    }, [resettingDefaults, clearPendingTimers, pstackDetected, onSetTheme, toast]);

    const handleUpdateCrewDefaultProfile = useCallback(
      (patch: Partial<CrewModelProfile>) => {
        const mergedProfile: CrewModelProfile = {
          ...crewDefaults.defaultProfile!,
          ...patch,
        };
        if (!mergedProfile.mode?.trim()) {
          delete mergedProfile.mode;
        }
        const next: CrewDefaultsConfig = {
          defaultProfile: mergedProfile,
          difficultyRouting: crewDefaults.difficultyRouting,
          roleProfiles: { ...(crewDefaults.roleProfiles ?? {}) },
        };
        setDraft((prev) => ({ ...prev, crewDefaults: next }));
        void persistSettingsPatch({ crewDefaults: next });
      },
      [crewDefaults, persistSettingsPatch],
    );

    const handleUpdateDifficultyRouting = useCallback(
      (patch: {
        enabled?: boolean;
        standard?: Partial<CrewModelProfile>;
        complex?: Partial<CrewModelProfile>;
      }) => {
        const cur = crewDefaults.difficultyRouting!;
        const nextRouting = normalizeCrewDefaults({
          defaultProfile: crewDefaults.defaultProfile,
          difficultyRouting: {
            enabled: patch.enabled !== undefined ? patch.enabled : cur.enabled,
            standard:
              patch.standard !== undefined
                ? resolveTierProfilePatch('standard', cur.standard, patch.standard, families)
                : cur.standard,
            complex:
              patch.complex !== undefined
                ? resolveTierProfilePatch('complex', cur.complex, patch.complex, families)
                : cur.complex,
          },
          roleProfiles: crewDefaults.roleProfiles,
        }).difficultyRouting;
        const next: CrewDefaultsConfig = {
          defaultProfile: { ...crewDefaults.defaultProfile! },
          difficultyRouting: nextRouting,
          roleProfiles: { ...(crewDefaults.roleProfiles ?? {}) },
        };
        setDraft((prev) => ({ ...prev, crewDefaults: next }));
        void persistSettingsPatch({ crewDefaults: next });
      },
      [crewDefaults, families, persistSettingsPatch],
    );

    const handleUpdateCrewRoleProfile = useCallback(
      (role: CrewRole, patch: Partial<CrewModelProfile>) => {
        const cur = { ...(crewDefaults.roleProfiles?.[role] ?? {}) };
        const cleaned = normalizeCrewProfile({ ...cur, ...patch });
        const nextRoles: Partial<Record<CrewRole, CrewModelProfile>> = {
          ...(crewDefaults.roleProfiles ?? {}),
        };
        if (Object.keys(cleaned).length > 0) {
          nextRoles[role] = cleaned;
        } else {
          delete nextRoles[role];
        }
        const next: CrewDefaultsConfig = {
          defaultProfile: { ...crewDefaults.defaultProfile! },
          difficultyRouting: crewDefaults.difficultyRouting,
          roleProfiles: nextRoles,
        };
        setDraft((prev) => ({ ...prev, crewDefaults: next }));
        void persistSettingsPatch({ crewDefaults: next });
      },
      [crewDefaults, persistSettingsPatch],
    );

    const handleUpdateRemoteSshField = useCallback(
      <K extends keyof RemoteSSHNodeConfig>(key: K, value: RemoteSSHNodeConfig[K]) => {
        setSshTestResult(null);
        const nextRaw: RemoteSSHNodeConfig = {
          ...remoteSsh,
          [key]: value,
        };
        setDraft((prev) => ({ ...prev, remoteSsh: nextRaw }));
        const portCheck = validateSshPortInput(sshPortInput);
        const cleanPort = portCheck.ok ? portCheck.value : nextRaw.port || 22;
        const cleanSsh = sanitizeRemoteSshForSave(nextRaw, cleanPort);
        if (key === 'enabled') {
          const timer = pendingTimersRef.current.remoteSsh;
          if (typeof timer === 'number') window.clearTimeout(timer);
          delete pendingTimersRef.current.remoteSsh;
          delete pendingPayloadsRef.current.remoteSsh;
          void persistSettingsPatch({ remoteSsh: cleanSsh });
        } else {
          scheduleDebouncedSave('remoteSsh', cleanSsh, 450);
        }
      },
      [remoteSsh, sshPortInput, persistSettingsPatch, scheduleDebouncedSave],
    );

    const handleUpdateWorkflowPolicyField = useCallback(
      <K extends keyof WorkflowPolicy>(key: K, value: WorkflowPolicy[K]) => {
        const next: WorkflowPolicy = {
          ...workflowPolicy,
          [key]: value,
        };
        setDraft((prev) => ({ ...prev, workflowPolicy: next }));
        void persistSettingsPatch({ workflowPolicy: next });
      },
      [workflowPolicy, persistSettingsPatch],
    );

    const handleOpenAddCustomModel = useCallback(() => {
      const next = createEmptyCustomModelForm();
      setCustomForm(next);
      setCustomFormError(null);
      setCustomFormTestResult(null);
      setCustomFormOpen(true);
    }, []);

    const handleEditCustomModel = useCallback((item: CustomModelConfig) => {
      const next: CustomModelFormState = {
        editingId: item.id,
        name: item.name,
        protocol: item.protocol,
        baseUrl: item.baseUrl,
        apiKey: item.apiKey,
        modelId: item.modelId,
        contextWindowInput: String(item.contextWindow ?? 128000),
        supportsThinking: Boolean(item.supportsThinking),
        showApiKey: false,
      };
      setCustomForm(next);
      setCustomFormError(null);
      setCustomFormTestResult(null);
      setCustomFormOpen(true);
    }, []);

    const persistCustomModels = useCallback(
      async (nextList: CustomModelConfig[], successText: string): Promise<boolean> => {
        const cleanNext = normalizeCustomModels(nextList);
        const prevModels = draft.customModels;
        setSavingModels(true);
        setDraft((prev) => ({ ...prev, customModels: cleanNext }));
        try {
          const updated = await bridge.updateSettings({ customModels: cleanNext });
          pendingKeysRef.current.delete('customModels');
          setDraft((prev) => ({
            ...prev,
            customModels: normalizeCustomModels(updated.customModels),
          }));
          toast.success(successText);
          return true;
        } catch (err) {
          setDraft((prev) => ({ ...prev, customModels: prevModels }));
          const errMsg = err instanceof Error ? err.message : String(err);
          setCustomFormError(errMsg);
          toast.error(`保存自定义模型失败：${errMsg}`);
          return false;
        } finally {
          setSavingModels(false);
        }
      },
      [draft.customModels, toast],
    );

    const handleUpdateOrchestratorConfig = useCallback(
      async (next: OrchestratorConfig) => {
        const prevConfig = draft.orchestratorConfig;
        setSavingOrchestratorConfig(true);
        setDraft((prev) => ({ ...prev, orchestratorConfig: next }));
        try {
          const updated = await bridge.updateSettings({ orchestratorConfig: next });
          setDraft((prev) => ({
            ...prev,
            orchestratorConfig: updated.orchestratorConfig ?? next,
          }));
          toast.success('已更新 Orchestrator 编排模型组合并同步至 CLI');
        } catch (err) {
          setDraft((prev) => ({ ...prev, orchestratorConfig: prevConfig }));
          toast.error(
            `更新 Orchestrator 组合失败：${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          setSavingOrchestratorConfig(false);
        }
      },
      [draft.orchestratorConfig, toast],
    );

    const handleToggleCustomModelEnabled = useCallback(
      (id: string, enabled: boolean) => {
        const target = customModels.find((item) => item.id === id);
        const next = customModels.map((item) => (item.id === id ? { ...item, enabled } : item));
        void persistCustomModels(
          next,
          `${enabled ? '已启用' : '已停用'}自定义模型「${target?.name || id}」`,
        );
      },
      [customModels, persistCustomModels],
    );

    const handleDeleteCustomModel = useCallback(
      (id: string) => {
        const target = customModels.find((item) => item.id === id);
        const next = customModels.filter((item) => item.id !== id);
        setCardTestResults((prev) => {
          if (!(id in prev)) return prev;
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
        if (customForm.editingId === id) {
          const empty = createEmptyCustomModelForm();
          setCustomFormOpen(false);
          setCustomForm(empty);
          setCustomFormError(null);
          setCustomFormTestResult(null);
        }
        void persistCustomModels(next, `已删除自定义模型「${target?.name || id}」`);
      },
      [customModels, customForm.editingId, persistCustomModels],
    );

    const handleTestCustomModelCard = useCallback(async (item: CustomModelConfig) => {
      if (!item.baseUrl.trim() || !item.apiKey.trim() || !item.modelId.trim()) {
        setCardTestResults((prev) => ({
          ...prev,
          [item.id]: {
            ok: false,
            error: '配置缺少 Base URL、API Key 或 Model ID，请先编辑补全',
          },
        }));
        return;
      }
      setTestingCardIds((prev) => ({ ...prev, [item.id]: true }));
      setCardTestResults((prev) => ({ ...prev, [item.id]: undefined }));
      try {
        const res = await bridge.testCustomModel({
          protocol: item.protocol,
          baseUrl: item.baseUrl.trim(),
          apiKey: item.apiKey.trim(),
          modelId: item.modelId.trim(),
          supportsThinking: Boolean(item.supportsThinking),
        });
        setCardTestResults((prev) => ({ ...prev, [item.id]: res }));
      } catch (err) {
        setCardTestResults((prev) => ({
          ...prev,
          [item.id]: { ok: false, error: err instanceof Error ? err.message : String(err) },
        }));
      } finally {
        setTestingCardIds((prev) => ({ ...prev, [item.id]: false }));
      }
    }, []);

    const handleTestCustomModelForm = useCallback(async () => {
      const baseUrl = customForm.baseUrl.trim();
      const apiKey = customForm.apiKey.trim();
      const modelId = customForm.modelId.trim();
      if (!baseUrl || !apiKey || !modelId) {
        setCustomFormTestResult({
          ok: false,
          error: '请先填写 Base URL、API Key 与 Model ID 后再测试连通',
        });
        return;
      }
      setTestingCustomForm(true);
      setCustomFormError(null);
      setCustomFormTestResult(null);
      try {
        const res = await bridge.testCustomModel({
          protocol: customForm.protocol,
          baseUrl,
          apiKey,
          modelId,
          supportsThinking: customForm.supportsThinking,
        });
        setCustomFormTestResult(res);
      } catch (err) {
        setCustomFormTestResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setTestingCustomForm(false);
      }
    }, [customForm]);

    const handleSubmitCustomModelForm = useCallback(async () => {
      if (savingModels) return;
      const name = customForm.name.trim();
      const baseUrl = customForm.baseUrl.trim();
      const apiKey = customForm.apiKey.trim();
      const modelId = customForm.modelId.trim();
      if (!name) {
        setCustomFormError('请填写模型显示名称（如 DeepSeek V3.2）');
        return;
      }
      if (!baseUrl) {
        setCustomFormError('请填写 Base URL（如 https://api.deepseek.com/v1）');
        return;
      }
      if (!apiKey) {
        setCustomFormError('请填写 API Key');
        return;
      }
      if (!modelId) {
        setCustomFormError('请填写 Model ID（如 deepseek-chat）');
        return;
      }
      const ctxCheck = validateCustomContextWindowInput(customForm.contextWindowInput);
      if (!ctxCheck.ok) {
        setCustomFormError(ctxCheck.error || '上下文窗口数值无效');
        return;
      }

      const isEdit = Boolean(customForm.editingId);
      const next = isEdit
        ? customModels.map((item) =>
            item.id === customForm.editingId
              ? {
                  ...item,
                  name,
                  protocol: customForm.protocol,
                  baseUrl,
                  apiKey,
                  modelId,
                  contextWindow: ctxCheck.value,
                  supportsThinking: customForm.supportsThinking,
                }
              : item,
          )
        : [
            ...customModels,
            {
              id: generateCustomModelId(name, modelId, customModels),
              name,
              protocol: customForm.protocol,
              baseUrl,
              apiKey,
              modelId,
              contextWindow: ctxCheck.value,
              supportsThinking: customForm.supportsThinking,
              enabled: true,
            },
          ];

      const ok = await persistCustomModels(
        next,
        isEdit ? `已更新自定义模型「${name}」并生效` : `已保存并启用自定义模型「${name}」`,
      );
      if (ok) {
        const empty = createEmptyCustomModelForm();
        setCustomFormOpen(false);
        setCustomForm(empty);
        setCustomFormError(null);
        setCustomFormTestResult(null);
      }
    }, [savingModels, customForm, customModels, persistCustomModels]);

    const handleCancelCustomForm = useCallback(() => {
      setCustomFormOpen(false);
      const emptyCustomForm = createEmptyCustomModelForm();
      setCustomForm(emptyCustomForm);
      setCustomFormError(null);
      setCustomFormTestResult(null);
    }, []);

    const handleTestRemoteSSH = useCallback(async () => {
      const cleanHost = (remoteSsh.host ?? '').trim();
      if (!cleanHost) {
        setSshTestResult({ ok: false, error: '请先填写 SSH 主机（例如 user@dev-cloud）' });
        return;
      }
      const portCheck = validateSshPortInput(sshPortInput);
      if (!portCheck.ok) {
        setSshPortError(portCheck.error);
        setSshTestResult({ ok: false, error: portCheck.error || 'SSH 端口无效' });
        return;
      }
      setTestingSsh(true);
      setSshTestResult(null);
      try {
        const res = await bridge.testRemoteSSH({
          host: cleanHost,
          port: portCheck.value,
          identityFile: (remoteSsh.identityFile ?? '').trim() || undefined,
          remoteBin: (remoteSsh.remoteBin ?? '').trim() || 'antigravity',
        });
        setSshTestResult(res);
      } catch (err) {
        setSshTestResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setTestingSsh(false);
      }
    }, [remoteSsh, sshPortInput]);

    const handleApplyBinPath = useCallback(async () => {
      const timer = pendingTimersRef.current.antigravityBinPath;
      if (typeof timer === 'number') window.clearTimeout(timer);
      delete pendingTimersRef.current.antigravityBinPath;
      delete pendingPayloadsRef.current.antigravityBinPath;
      pendingKeysRef.current.delete('antigravityBinPath');

      setApplyingBinPath(true);
      setBinPathFeedback(null);
      const cleanPath = (draft.antigravityBinPath ?? '').trim();
      try {
        const updated = await bridge.updateSettings({ antigravityBinPath: cleanPath });
        setDraft((prev) => ({
          ...prev,
          antigravityBinPath: updated.antigravityBinPath ?? cleanPath,
        }));
        const text = cleanPath
          ? '自定义 CLI 路径已应用，可点击上方「重新探测」验证'
          : '已清空自定义路径并恢复自动探测';
        setBinPathFeedback({ tone: 'ok', text });
        toast.success(text);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setBinPathFeedback({ tone: 'error', text: msg });
        toast.error(msg);
      } finally {
        setApplyingBinPath(false);
      }
    }, [draft.antigravityBinPath, toast]);

    const handleProbeRuntime = useCallback(async () => {
      setProbing(true);
      setRuntimeMsg(null);
      try {
        const res = await bridge.probeRuntime({ refresh: true, fullAcp: true });
        setEnvStatus(res.runtimeStatus);
        const msg = '已完成官方 ACP 运行时探测与模型同步';
        setRuntimeMsg({ tone: 'ok', text: msg });
        toast.success(msg);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setRuntimeMsg({ tone: 'error', text: msg });
        toast.error(`探测 ACP 失败：${msg}`);
      } finally {
        setProbing(false);
      }
    }, [toast]);

    const handleLogoutAcp = useCallback(async () => {
      setLoggingOut(true);
      setRuntimeMsg(null);
      try {
        const res = await bridge.logoutAcp();
        if (res.runtimeStatus) setEnvStatus(res.runtimeStatus);
        setConfirmLogout(false);
        const msg = '已退出当前 Antigravity CLI 登录态';
        setRuntimeMsg({ tone: 'ok', text: msg });
        toast.info(msg);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setRuntimeMsg({ tone: 'error', text: msg });
        toast.error(msg);
      } finally {
        setLoggingOut(false);
      }
    }, [toast]);

    const handlePickWorktreeBaseDir = useCallback(async () => {
      if (pickingWorktreeBaseDir) return;
      setPickingWorktreeBaseDir(true);
      try {
        const picked = await bridge.pickFolder(
          (draft.worktreeBaseDir ?? '').trim() || undefined,
          '选择 Worktree 存储根目录',
        );
        if (picked) {
          const timer = pendingTimersRef.current.worktreeBaseDir;
          if (typeof timer === 'number') window.clearTimeout(timer);
          delete pendingTimersRef.current.worktreeBaseDir;
          delete pendingPayloadsRef.current.worktreeBaseDir;
          setDraft((prev) => ({ ...prev, worktreeBaseDir: picked }));
          void persistSettingsPatch({ worktreeBaseDir: picked.trim() });
        }
      } catch (err) {
        toast.error(formatPickFolderError(err));
      } finally {
        setPickingWorktreeBaseDir(false);
      }
    }, [pickingWorktreeBaseDir, draft.worktreeBaseDir, persistSettingsPatch, toast]);

    const handleWorktreeBaseDirChange = useCallback(
      (val: string) => {
        setDraft((prev) => ({ ...prev, worktreeBaseDir: val }));
        scheduleDebouncedSave('worktreeBaseDir', val.trim(), 450);
        setStatusFeedback(null);
      },
      [scheduleDebouncedSave],
    );

    const handleWorktreeBaseDirBlur = useCallback(() => {
      if ('worktreeBaseDir' in pendingTimersRef.current) {
        flushDebouncedKey('worktreeBaseDir');
      }
    }, [flushDebouncedKey]);

    const handleResetWorktreeBaseDir = useCallback(() => {
      const timer = pendingTimersRef.current.worktreeBaseDir;
      if (typeof timer === 'number') window.clearTimeout(timer);
      delete pendingTimersRef.current.worktreeBaseDir;
      delete pendingPayloadsRef.current.worktreeBaseDir;
      setDraft((prev) => ({ ...prev, worktreeBaseDir: '' }));
      void persistSettingsPatch({ worktreeBaseDir: '' });
    }, [persistSettingsPatch]);

    const handlePickProject = useCallback(async () => {
      if (pickingFolder || projectBusy) return;
      setPickingFolder(true);
      setProjectFeedback(null);
      try {
        const picked = await bridge.pickFolder(
          newProjectPath.trim() || undefined,
          '选择本机项目目录',
        );
        if (picked) setNewProjectPath(picked);
      } catch (err) {
        setProjectFeedback({ tone: 'error', text: formatPickFolderError(err) });
      } finally {
        setPickingFolder(false);
      }
    }, [pickingFolder, projectBusy, newProjectPath]);

    const persistKnownProjects = useCallback(
      async (nextList: WorkspaceOption[], successText: string, clearInput = false) => {
        setProjectBusy(true);
        setProjectFeedback(null);
        try {
          const updated = await bridge.updateSettings({ knownProjects: nextList });
          setDraft((prev) => ({ ...prev, knownProjects: updated.knownProjects ?? nextList }));
          if (clearInput) setNewProjectPath('');
          setProjectFeedback({ tone: 'ok', text: successText });
          toast.success(successText);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setProjectFeedback({ tone: 'error', text: msg });
          toast.error(msg);
        } finally {
          setProjectBusy(false);
        }
      },
      [toast],
    );

    const handleAddProject = useCallback(
      async (e: React.FormEvent) => {
        e.preventDefault();
        const raw = newProjectPath.trim();
        if (!raw) return;
        const current = draft.knownProjects ?? [];
        if (current.some((p) => p.path.toLowerCase() === raw.toLowerCase())) {
          setProjectFeedback({ tone: 'ok', text: '该目录已在常用项目列表中' });
          setNewProjectPath('');
          return;
        }
        const nextEntry: WorkspaceOption = {
          path: raw,
          name: pathBasename(raw) || raw,
          isGit: false,
        };
        await persistKnownProjects([...current, nextEntry], '已添加到常用项目列表', true);
      },
      [newProjectPath, draft.knownProjects, persistKnownProjects],
    );

    const handleQuickAddProject = useCallback(
      async (ws: WorkspaceOption) => {
        const current = draft.knownProjects ?? [];
        if (current.some((p) => p.path.toLowerCase() === ws.path.toLowerCase())) return;
        await persistKnownProjects([...current, ws], `已固定常用目录「${ws.name}」`);
      },
      [draft.knownProjects, persistKnownProjects],
    );

    const handleRemoveProject = useCallback(
      async (targetPath: string) => {
        const nextList = (draft.knownProjects ?? []).filter(
          (p) => p.path.toLowerCase() !== targetPath.toLowerCase(),
        );
        await persistKnownProjects(nextList, '已移除常用项目目录');
      },
      [draft.knownProjects, persistKnownProjects],
    );

    const manualPathSet = useMemo(
      () => new Set((draft.knownProjects ?? []).map((p) => p.path.toLowerCase())),
      [draft.knownProjects],
    );
    const discoveredOnly = useMemo(
      () => recentWorkspaces.filter((w) => !manualPathSet.has(w.path.toLowerCase())),
      [recentWorkspaces, manualPathSet],
    );

    const currentSectionMeta = useMemo(
      () => SETTINGS_SECTIONS.find((s) => s.id === activeSection) ?? SETTINGS_SECTIONS[0],
      [activeSection],
    );

    const handleSelectTheme = useCallback(
      (theme: ThemePreference) => {
        setDraft((prev) => ({ ...prev, themePreference: theme }));
        onSetTheme(theme);
      },
      [onSetTheme],
    );

    const handleChangeCaptainModel = useCallback(
      (model: string, thoughtLevel: AcpThoughtLevel) => {
        const normalizedThought = normalizeThoughtLevel(thoughtLevel);
        setDraft((prev) => ({
          ...prev,
          defaultModel: model,
          defaultThoughtLevel: normalizedThought,
        }));
        void persistSettingsPatch({
          defaultModel: model,
          defaultThoughtLevel: normalizedThought,
        });
      },
      [persistSettingsPatch],
    );

    const handleChangeDefaultMode = useCallback(
      (mode: AcpMode) => {
        setDraft((prev) => ({ ...prev, defaultMode: mode }));
        void persistSettingsPatch({ defaultMode: mode });
      },
      [persistSettingsPatch],
    );

    const handleChangeDispatchMode = useCallback(
      (mode: DispatchMode) => {
        setDraft((prev) => ({ ...prev, dispatchMode: mode }));
        void persistSettingsPatch({ dispatchMode: mode });
      },
      [persistSettingsPatch],
    );

    const handleChangeAutoWake = useCallback(
      (enabled: boolean) => {
        setDraft((prev) => ({ ...prev, autoWakeCaptain: enabled }));
        void persistSettingsPatch({ autoWakeCaptain: enabled });
      },
      [persistSettingsPatch],
    );

    const handleMaxCrewChange = useCallback(
      (raw: string) => {
        setMaxCrewInput(raw);
        const check = validateMaxCrewInput(raw);
        setMaxCrewError(check.ok ? null : check.error);
        if (check.ok) {
          setDraft((prev) => ({ ...prev, maxConcurrentCrew: check.value }));
          scheduleDebouncedSave('maxConcurrentCrew', check.value, 450);
        }
        setStatusFeedback(null);
      },
      [scheduleDebouncedSave],
    );

    const handleMaxCrewBlur = useCallback(() => {
      const check = validateMaxCrewInput(maxCrewInput);
      setMaxCrewError(check.ok ? null : check.error);
      if (check.ok) {
        setMaxCrewInput(String(check.value));
        if ('maxConcurrentCrew' in pendingTimersRef.current) {
          flushDebouncedKey('maxConcurrentCrew');
        } else if (check.value !== clampMaxCrew(settings?.maxConcurrentCrew ?? DEFAULT_MAX_CREW)) {
          setDraft((prev) => ({ ...prev, maxConcurrentCrew: check.value }));
          void persistSettingsPatch({ maxConcurrentCrew: check.value });
        }
      }
    }, [maxCrewInput, settings?.maxConcurrentCrew, flushDebouncedKey, persistSettingsPatch]);

    const handleAutoCompactChange = useCallback(
      (raw: string) => {
        setAutoCompactInput(raw);
        const check = validateAutoCompactInput(raw);
        setAutoCompactError(check.ok ? null : check.error);
        if (check.ok) {
          setDraft((prev) => ({ ...prev, autoCompactAt: check.value }));
          scheduleDebouncedSave('autoCompactAt', check.value, 450);
        }
        setStatusFeedback(null);
      },
      [scheduleDebouncedSave],
    );

    const handleAutoCompactBlur = useCallback(() => {
      const check = validateAutoCompactInput(autoCompactInput);
      setAutoCompactError(check.ok ? null : check.error);
      if (check.ok) {
        setAutoCompactInput(String(check.value));
        if ('autoCompactAt' in pendingTimersRef.current) {
          flushDebouncedKey('autoCompactAt');
        } else if (check.value !== (settings?.autoCompactAt ?? DEFAULT_COMPACT_AT)) {
          setDraft((prev) => ({ ...prev, autoCompactAt: check.value }));
          void persistSettingsPatch({ autoCompactAt: check.value });
        }
      }
    }, [autoCompactInput, settings?.autoCompactAt, flushDebouncedKey, persistSettingsPatch]);

    const handleSshPortChange = useCallback(
      (raw: string) => {
        setSshPortInput(raw);
        setSshTestResult(null);
        const check = validateSshPortInput(raw);
        setSshPortError(check.ok ? null : check.error);
        if (check.ok) {
          const nextRaw: RemoteSSHNodeConfig = { ...remoteSsh, port: check.value };
          setDraft((prev) => ({ ...prev, remoteSsh: nextRaw }));
          scheduleDebouncedSave('remoteSsh', sanitizeRemoteSshForSave(nextRaw, check.value), 450);
        }
        setStatusFeedback(null);
      },
      [remoteSsh, scheduleDebouncedSave],
    );

    const handleSshPortBlur = useCallback(() => {
      const check = validateSshPortInput(sshPortInput);
      setSshPortError(check.ok ? null : check.error);
      if (check.ok) {
        setSshPortInput(String(check.value));
        if ('remoteSsh' in pendingTimersRef.current) {
          flushDebouncedKey('remoteSsh');
        }
      }
    }, [sshPortInput, flushDebouncedKey]);

    const handleRemoteSshBlur = useCallback(() => {
      const check = validateSshPortInput(sshPortInput);
      if (check.ok && 'remoteSsh' in pendingTimersRef.current) {
        flushDebouncedKey('remoteSsh');
      }
    }, [sshPortInput, flushDebouncedKey]);

    const hasSearchQuery = searchQuery.trim().length > 0;
    const matchingSections = useMemo(
      () => SETTINGS_SECTIONS.filter((sec) => matchesSettingsSection(sec, searchQuery)),
      [searchQuery],
    );

    const renderSectionContent = (secId: SettingsSectionId) => {
      switch (secId) {
        case 'general':
          return (
            <GeneralSection
              themePreference={draft.themePreference}
              knownProjects={draft.knownProjects ?? []}
              discoveredOnly={discoveredOnly}
              newProjectPath={newProjectPath}
              pickingFolder={pickingFolder}
              projectBusy={projectBusy}
              projectFeedback={projectFeedback}
              onSelectTheme={handleSelectTheme}
              onNewProjectPathChange={setNewProjectPath}
              onPickProject={() => void handlePickProject()}
              onAddProject={(e) => void handleAddProject(e)}
              onQuickAddProject={(ws) => void handleQuickAddProject(ws)}
              onRemoveProject={(path) => void handleRemoveProject(path)}
            />
          );
        case 'fleet':
          return (
            <FleetSection
              defaultModel={draft.defaultModel}
              defaultThoughtLevel={draft.defaultThoughtLevel}
              defaultMode={draft.defaultMode}
              dispatchMode={draft.dispatchMode}
              autoWakeCaptain={draft.autoWakeCaptain}
              maxCrewInput={maxCrewInput}
              maxCrewError={maxCrewError}
              autoCompactInput={autoCompactInput}
              autoCompactError={autoCompactError}
              crewDefaults={crewDefaults}
              remoteSshEnabled={remoteSsh.enabled}
              families={families}
              groupedFamilies={groupedFamilies}
              roleMatrixOpen={roleMatrixOpen}
              customizedRoleCount={customizedRoleCount}
              hasUnsaved={false}
              worktreeBaseDir={draft.worktreeBaseDir ?? ''}
              pickingWorktreeBaseDir={pickingWorktreeBaseDir}
              confirmResetDefaults={confirmResetDefaults}
              resettingDefaults={resettingDefaults}
              saving={resettingDefaults}
              onWorktreeBaseDirChange={handleWorktreeBaseDirChange}
              onWorktreeBaseDirBlur={handleWorktreeBaseDirBlur}
              onResetWorktreeBaseDir={handleResetWorktreeBaseDir}
              onPickWorktreeBaseDir={() => void handlePickWorktreeBaseDir()}
              onChangeCaptainModel={handleChangeCaptainModel}
              onChangeDefaultMode={handleChangeDefaultMode}
              onChangeDispatchMode={handleChangeDispatchMode}
              onChangeAutoWake={handleChangeAutoWake}
              onMaxCrewInputChange={handleMaxCrewChange}
              onMaxCrewInputBlur={handleMaxCrewBlur}
              onAutoCompactInputChange={handleAutoCompactChange}
              onAutoCompactInputBlur={handleAutoCompactBlur}
              onUpdateCrewDefaultProfile={handleUpdateCrewDefaultProfile}
              onUpdateDifficultyRouting={handleUpdateDifficultyRouting}
              onToggleRoleMatrix={() => setRoleMatrixOpen((v) => !v)}
              onUpdateCrewRoleProfile={handleUpdateCrewRoleProfile}
              onRequestResetDefaults={() => setConfirmResetDefaults(true)}
              onConfirmResetDefaults={() => void handleResetDefaults()}
              onCancelResetDefaults={() => setConfirmResetDefaults(false)}
            />
          );
        case 'models':
          return (
            <ModelsSection
              envStatus={envStatus}
              families={families}
              orchestratorConfig={draft.orchestratorConfig}
              savingOrchestratorConfig={savingOrchestratorConfig}
              probingRuntime={probing}
              customModels={customModels}
              customFormOpen={customFormOpen}
              customForm={customForm}
              customFormError={customFormError}
              savingModels={savingModels}
              testingCustomForm={testingCustomForm}
              customFormTestResult={customFormTestResult}
              testingCardIds={testingCardIds}
              cardTestResults={cardTestResults}
              onChangeOrchestratorConfig={(next) => void handleUpdateOrchestratorConfig(next)}
              onProbeRuntime={() => void handleProbeRuntime()}
              onOpenAdd={handleOpenAddCustomModel}
              onEdit={handleEditCustomModel}
              onToggleEnabled={handleToggleCustomModelEnabled}
              onDelete={handleDeleteCustomModel}
              onTestCard={(item) => void handleTestCustomModelCard(item)}
              onCustomFormChange={setCustomForm}
              onClearCustomFormErrors={() => {
                setCustomFormError(null);
                setCustomFormTestResult(null);
              }}
              onTestForm={() => void handleTestCustomModelForm()}
              onSubmitForm={() => void handleSubmitCustomModelForm()}
              onCancelForm={handleCancelCustomForm}
            />
          );
        case 'workflow':
          return (
            <WorkflowSection
              envStatus={envStatus}
              workflowPolicy={workflowPolicy}
              onUpdateField={handleUpdateWorkflowPolicyField}
            />
          );
        case 'runtime':
          return (
            <RuntimeSection
              envStatus={envStatus}
              antigravityBinPath={draft.antigravityBinPath ?? ''}
              acpSandbox={Boolean(draft.acpSandbox)}
              acpDisableTelemetry={Boolean(draft.acpDisableTelemetry)}
              binPathDirty={binPathDirty}
              applyingBinPath={applyingBinPath}
              saving={resettingDefaults}
              probing={probing}
              loggingOut={loggingOut}
              confirmLogout={confirmLogout}
              runtimeMsg={runtimeMsg}
              binPathFeedback={binPathFeedback}
              remoteSsh={remoteSsh}
              sshPortInput={sshPortInput}
              sshPortError={sshPortError}
              testingSsh={testingSsh}
              sshTestResult={sshTestResult}
              onProbeRuntime={() => void handleProbeRuntime()}
              onSetConfirmLogout={setConfirmLogout}
              onLogoutAcp={() => void handleLogoutAcp()}
              onChangeBinPath={(value) => {
                setDraft((prev) => ({ ...prev, antigravityBinPath: value }));
                scheduleDebouncedSave('antigravityBinPath', value.trim(), 600);
                setBinPathFeedback(null);
              }}
              onApplyBinPath={() => void handleApplyBinPath()}
              onToggleAcpSandbox={(enabled) => {
                setDraft((prev) => ({ ...prev, acpSandbox: enabled }));
                void persistSettingsPatch({ acpSandbox: enabled });
              }}
              onToggleAcpDisableTelemetry={(enabled) => {
                setDraft((prev) => ({ ...prev, acpDisableTelemetry: enabled }));
                void persistSettingsPatch({ acpDisableTelemetry: enabled });
              }}
              onUpdateRemoteSshField={handleUpdateRemoteSshField}
              onRemoteSshBlur={handleRemoteSshBlur}
              onSshPortInputChange={handleSshPortChange}
              onSshPortInputBlur={handleSshPortBlur}
              onTestRemoteSsh={() => void handleTestRemoteSSH()}
            />
          );
        case 'remote':
          return <RemoteSection remoteStatus={remoteStatus ?? null} />;
      }
    };

    return (
      <section className="capy-main-card capy-page-card capy-settings-page">
        <div className="capy-settings-canvas">
          <div className="capy-settings-canvas-inner">
            <header className="capy-settings-page-head">
              <h1 className="capy-settings-title capy-settings-page-title">
                {hasSearchQuery
                  ? `搜索：${searchQuery}`
                  : currentSectionMeta.title}
              </h1>
              {statusFeedback && (
                <span
                  className={`capy-settings-status-note ${
                    statusFeedback.tone === 'error' ? 'is-error' : 'is-ok'
                  }`}
                >
                  {statusFeedback.text}
                </span>
              )}
            </header>

            {hasSearchQuery ? (
              matchingSections.length === 0 ? (
                <div className="rp-empty-state" style={{ padding: '42px 24px', marginTop: 12 }}>
                  <div className="rp-empty-icon">
                    <IconSearch size={18} />
                  </div>
                  <div className="rp-empty-title">未找到匹配「{searchQuery}」的设置项</div>
                  <div className="rp-empty-desc">
                    可尝试搜索：主题、目录、模型、Orchestrator、思考强度、并发、Pi、Poteto、SSH。
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    style={{ marginTop: 10 }}
                    onClick={() => setSearchQuery('')}
                  >
                    清空搜索
                  </button>
                </div>
              ) : (
                <div className="capy-settings-search-results">
                  {matchingSections.map((sec) => (
                    <div key={sec.id} className="capy-settings-search-group">
                      <div className="capy-settings-search-group-head">
                        {SETTINGS_SECTION_ICONS[sec.id]}
                        <span>{sec.title}</span>
                      </div>
                      {renderSectionContent(sec.id)}
                    </div>
                  ))}
                </div>
              )
            ) : (
              renderSectionContent(activeSection)
            )}
          </div>
        </div>
      </section>
    );
  },
);
