import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ANTIGRAVITY_MODELS,
  DEFAULT_COMPACT_AT,
  DEFAULT_DISPATCH_MODE,
  DEFAULT_MAX_CREW,
  DEFAULT_MODE,
  DEFAULT_MODEL,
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
  type RemoteSSHNodeConfig,
  type RemoteSSHTestResult,
  type RemoteStatus,
  type RuntimeEnvironmentStatus,
  type ThemePreference,
  type WorkflowPolicy,
  type WorkspaceOption,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import {
  IconCheck,
  IconClose,
  IconCloud,
  IconModel,
  IconRadar,
  IconSearch,
  IconSettings,
  IconSparkles,
  IconUndo,
  IconUsers,
} from './Icons';
import { useToast } from './Toast';
import { FleetSection } from './settings/FleetSection';
import { GeneralSection } from './settings/GeneralSection';
import { ModelsSection } from './settings/ModelsSection';
import { RemoteSection } from './settings/RemoteSection';
import { RuntimeSection } from './settings/RuntimeSection';
import { WorkflowSection } from './settings/WorkflowSection';
import {
  CREW_ROLE_ROWS,
  SETTINGS_SECTIONS,
  clampMaxCrew,
  createEmptyCustomModelForm,
  folderBaseName,
  formatPickError,
  generateCustomModelId,
  matchesSettingsSection,
  normalizeCrewDefaults,
  normalizeCrewProfile,
  normalizeCustomModels,
  normalizeRemoteSsh,
  normalizeThoughtLevel,
  normalizeWorkflowPolicy,
  resolveTierProfilePatch,
  serializeCustomModels,
  serializeRemoteSsh,
  validateAutoCompactInput,
  validateCustomContextWindowInput,
  validateMaxCrewInput,
  validateSshPortInput,
  type CustomModelFormState,
  type SettingsSectionId,
} from './settings/settingsHelpers';

export interface SettingsViewProps {
  settings: AppSettings | null;
  runtimeStatus: RuntimeEnvironmentStatus | null;
  remoteStatus?: RemoteStatus | null;
  models: AntigravityModelInfo[];
  recentWorkspaces: WorkspaceOption[];
  onSetTheme: (theme: ThemePreference) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

const SECTION_ICONS: Record<SettingsSectionId, React.ReactNode> = {
  general: <IconSettings size={14} />,
  fleet: <IconUsers size={14} />,
  models: <IconModel size={14} />,
  workflow: <IconSparkles size={14} />,
  runtime: <IconCloud size={14} />,
  remote: <IconRadar size={14} />,
};

export const SettingsView: React.FC<SettingsViewProps> = React.memo(
  ({
    settings,
    runtimeStatus,
    remoteStatus,
    models,
    recentWorkspaces,
    onSetTheme,
    onDirtyChange,
  }) => {
    const toast = useToast();
    const [activeSection, setActiveSection] = useState<SettingsSectionId>('general');
    const [searchQuery, setSearchQuery] = useState('');
    const [envStatus, setEnvStatus] = useState<RuntimeEnvironmentStatus | null>(runtimeStatus);
    const pstackDetected = Boolean(envStatus?.pstackDetected);

    const [draft, setDraft] = useState<AppSettings>(() => ({
      themePreference: settings?.themePreference ?? DEFAULT_THEME,
      defaultModel: settings?.defaultModel ?? DEFAULT_MODEL,
      defaultThoughtLevel: normalizeThoughtLevel(settings?.defaultThoughtLevel),
      defaultMode: (settings?.defaultMode as AcpMode) || DEFAULT_MODE,
      dispatchMode: settings?.dispatchMode ?? DEFAULT_DISPATCH_MODE,
      autoWakeCaptain: settings?.autoWakeCaptain ?? true,
      maxConcurrentCrew: clampMaxCrew(settings?.maxConcurrentCrew ?? DEFAULT_MAX_CREW),
      autoCompactAt: settings?.autoCompactAt ?? DEFAULT_COMPACT_AT,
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
    const [saving, setSaving] = useState(false);
    const [savingModels, setSavingModels] = useState(false);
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

    const dirtyRef = useRef<Set<keyof AppSettings>>(new Set());

    const updateField = useCallback(<K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
      dirtyRef.current.add(key);
      setDraft((prev) => ({ ...prev, [key]: value }));
      setStatusFeedback(null);
    }, []);

    useEffect(() => {
      if (runtimeStatus) setEnvStatus(runtimeStatus);
    }, [runtimeStatus]);

    useEffect(() => {
      if (!settings) return;
      const dirty = dirtyRef.current;
      setDraft((prev) => ({
        themePreference: settings.themePreference ?? DEFAULT_THEME,
        defaultModel: dirty.has('defaultModel') ? prev.defaultModel : settings.defaultModel,
        defaultThoughtLevel: dirty.has('defaultThoughtLevel')
          ? prev.defaultThoughtLevel
          : normalizeThoughtLevel(settings.defaultThoughtLevel),
        defaultMode: dirty.has('defaultMode')
          ? prev.defaultMode
          : (settings.defaultMode as AcpMode) || DEFAULT_MODE,
        dispatchMode: dirty.has('dispatchMode') ? prev.dispatchMode : settings.dispatchMode,
        autoWakeCaptain: dirty.has('autoWakeCaptain')
          ? prev.autoWakeCaptain
          : settings.autoWakeCaptain,
        maxConcurrentCrew: dirty.has('maxConcurrentCrew')
          ? prev.maxConcurrentCrew
          : clampMaxCrew(settings.maxConcurrentCrew),
        autoCompactAt: dirty.has('autoCompactAt') ? prev.autoCompactAt : settings.autoCompactAt,
        knownProjects: settings.knownProjects ?? [],
        antigravityBinPath: dirty.has('antigravityBinPath')
          ? prev.antigravityBinPath
          : settings.antigravityBinPath ?? '',
        acpSandbox: dirty.has('acpSandbox') ? prev.acpSandbox : Boolean(settings.acpSandbox),
        acpDisableTelemetry: dirty.has('acpDisableTelemetry')
          ? prev.acpDisableTelemetry
          : Boolean(settings.acpDisableTelemetry),
        crewDefaults: dirty.has('crewDefaults')
          ? prev.crewDefaults
          : normalizeCrewDefaults(settings.crewDefaults),
        remoteSsh: dirty.has('remoteSsh')
          ? prev.remoteSsh
          : normalizeRemoteSsh(settings.remoteSsh),
        workflowPolicy: dirty.has('workflowPolicy')
          ? prev.workflowPolicy
          : normalizeWorkflowPolicy(settings.workflowPolicy, pstackDetected),
        customModels: dirty.has('customModels')
          ? prev.customModels
          : normalizeCustomModels(settings.customModels),
      }));
      if (!dirty.has('maxConcurrentCrew')) {
        setMaxCrewInput(String(clampMaxCrew(settings.maxConcurrentCrew ?? DEFAULT_MAX_CREW)));
        setMaxCrewError(null);
      }
      if (!dirty.has('autoCompactAt')) {
        setAutoCompactInput(String(settings.autoCompactAt ?? DEFAULT_COMPACT_AT));
        setAutoCompactError(null);
      }
      if (!dirty.has('remoteSsh')) {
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

    const sectionDirty = useMemo<Record<SettingsSectionId, boolean>>(() => {
      if (!settings) {
        return {
          general: false,
          fleet: false,
          models: false,
          workflow: false,
          runtime: false,
          remote: false,
        };
      }
      const maxCrewCheck = validateMaxCrewInput(maxCrewInput);
      const compactCheck = validateAutoCompactInput(autoCompactInput);
      const portCheck = validateSshPortInput(sshPortInput);

      const savedThought = normalizeThoughtLevel(settings.defaultThoughtLevel);
      const draftThought = normalizeThoughtLevel(draft.defaultThoughtLevel);
      const savedCrew = JSON.stringify(normalizeCrewDefaults(settings.crewDefaults));
      const draftCrew = JSON.stringify(crewDefaults);

      const fleetDirty =
        draft.defaultModel !== settings.defaultModel ||
        draftThought !== savedThought ||
        draft.defaultMode !== (settings.defaultMode || DEFAULT_MODE) ||
        draft.dispatchMode !== settings.dispatchMode ||
        draft.autoWakeCaptain !== settings.autoWakeCaptain ||
        !maxCrewCheck.ok ||
        maxCrewCheck.value !== clampMaxCrew(settings.maxConcurrentCrew) ||
        !compactCheck.ok ||
        compactCheck.value !== (settings.autoCompactAt ?? DEFAULT_COMPACT_AT) ||
        draftCrew !== savedCrew;

      const modelsDirty =
        serializeCustomModels(draft.customModels) !== serializeCustomModels(settings.customModels);

      const workflowDirty =
        JSON.stringify(workflowPolicy) !==
        JSON.stringify(normalizeWorkflowPolicy(settings.workflowPolicy, pstackDetected));

      const savedSsh = serializeRemoteSsh(normalizeRemoteSsh(settings.remoteSsh));
      const draftSsh = serializeRemoteSsh({
        ...remoteSsh,
        port: portCheck.ok ? portCheck.value : remoteSsh.port,
      });
      const binPathDirtyNow =
        (draft.antigravityBinPath ?? '').trim() !== (settings.antigravityBinPath ?? '').trim();
      const complianceDirty =
        Boolean(draft.acpSandbox) !== Boolean(settings.acpSandbox) ||
        Boolean(draft.acpDisableTelemetry) !== Boolean(settings.acpDisableTelemetry);
      const runtimeDirty = !portCheck.ok || draftSsh !== savedSsh || binPathDirtyNow || complianceDirty;

      return {
        general: false,
        fleet: fleetDirty,
        models: modelsDirty,
        workflow: workflowDirty,
        runtime: runtimeDirty,
        remote: false,
      };
    }, [
      settings,
      draft,
      crewDefaults,
      workflowPolicy,
      remoteSsh,
      maxCrewInput,
      autoCompactInput,
      sshPortInput,
      pstackDetected,
    ]);

    const binPathDirty = useMemo(() => {
      if (!settings) return false;
      return (draft.antigravityBinPath ?? '').trim() !== (settings.antigravityBinPath ?? '').trim();
    }, [settings, draft.antigravityBinPath]);

    const hasAnyUnsaved = useMemo(
      () =>
        sectionDirty.fleet ||
        sectionDirty.models ||
        sectionDirty.workflow ||
        sectionDirty.runtime,
      [sectionDirty],
    );

    const hasPersistableChanges = useMemo(() => {
      if (!settings) return false;
      const committedModelsDirty =
        serializeCustomModels(draft.customModels) !== serializeCustomModels(settings.customModels);
      return (
        sectionDirty.fleet ||
        committedModelsDirty ||
        sectionDirty.workflow ||
        sectionDirty.runtime
      );
    }, [settings, draft.customModels, sectionDirty]);

    useEffect(() => {
      onDirtyChange?.(hasAnyUnsaved);
    }, [hasAnyUnsaved, onDirtyChange]);

    const handleResetDraft = useCallback(() => {
      if (!settings) return;
      dirtyRef.current.clear();
      const resetMaxCrew = clampMaxCrew(settings.maxConcurrentCrew ?? DEFAULT_MAX_CREW);
      setDraft({
        themePreference: settings.themePreference ?? DEFAULT_THEME,
        defaultModel: settings.defaultModel ?? DEFAULT_MODEL,
        defaultThoughtLevel: normalizeThoughtLevel(settings.defaultThoughtLevel),
        defaultMode: (settings.defaultMode as AcpMode) || DEFAULT_MODE,
        dispatchMode: settings.dispatchMode ?? DEFAULT_DISPATCH_MODE,
        autoWakeCaptain: settings.autoWakeCaptain ?? true,
        maxConcurrentCrew: resetMaxCrew,
        autoCompactAt: settings.autoCompactAt ?? DEFAULT_COMPACT_AT,
        knownProjects: settings.knownProjects ?? [],
        antigravityBinPath: settings.antigravityBinPath ?? '',
        acpSandbox: Boolean(settings.acpSandbox),
        acpDisableTelemetry: Boolean(settings.acpDisableTelemetry),
        crewDefaults: normalizeCrewDefaults(settings.crewDefaults),
        remoteSsh: normalizeRemoteSsh(settings.remoteSsh),
        workflowPolicy: normalizeWorkflowPolicy(settings.workflowPolicy, pstackDetected),
        customModels: normalizeCustomModels(settings.customModels),
      });
      setMaxCrewInput(String(resetMaxCrew));
      setMaxCrewError(null);
      setAutoCompactInput(String(settings.autoCompactAt ?? DEFAULT_COMPACT_AT));
      setAutoCompactError(null);
      setSshPortInput(String(settings.remoteSsh?.port || 22));
      setSshPortError(null);
      setCustomFormOpen(false);
      setCustomForm(createEmptyCustomModelForm());
      setCustomFormError(null);
      setCustomFormTestResult(null);
      setCardTestResults({});
      setSshTestResult(null);
      setStatusFeedback(null);
      setBinPathFeedback(null);
    }, [settings, pstackDetected]);

    const handleSave = useCallback(async () => {
      const maxCrewCheck = validateMaxCrewInput(maxCrewInput);
      if (!maxCrewCheck.ok) {
        const errText = maxCrewCheck.error || '最大并行船员数无效';
        setMaxCrewError(maxCrewCheck.error);
        setActiveSection('fleet');
        setStatusFeedback({ tone: 'error', text: errText });
        toast.error(errText);
        return;
      }
      const compactCheck = validateAutoCompactInput(autoCompactInput);
      if (!compactCheck.ok) {
        const errText = compactCheck.error || '上下文压缩阈值无效';
        setAutoCompactError(compactCheck.error);
        setActiveSection('fleet');
        setStatusFeedback({ tone: 'error', text: errText });
        toast.error(errText);
        return;
      }
      const portCheck = validateSshPortInput(sshPortInput);
      if (!portCheck.ok) {
        const errText = portCheck.error || 'SSH 端口号无效';
        setSshPortError(portCheck.error);
        setActiveSection('runtime');
        setStatusFeedback({ tone: 'error', text: errText });
        toast.error(errText);
        return;
      }

      setSaving(true);
      setStatusFeedback(null);
      const normalizedThought = normalizeThoughtLevel(draft.defaultThoughtLevel);
      const cleanSsh: RemoteSSHNodeConfig = {
        enabled: Boolean(remoteSsh.enabled),
        label: (remoteSsh.label ?? '').trim() || undefined,
        host: (remoteSsh.host ?? '').trim(),
        port: portCheck.value,
        identityFile: (remoteSsh.identityFile ?? '').trim() || undefined,
        remoteBin: (remoteSsh.remoteBin ?? '').trim() || 'antigravity',
        remoteWorkspace: (remoteSsh.remoteWorkspace ?? '').trim() || undefined,
      };

      try {
        const updated = await bridge.updateSettings({
          defaultModel: draft.defaultModel,
          defaultThoughtLevel: normalizedThought,
          defaultMode: draft.defaultMode,
          dispatchMode: draft.dispatchMode,
          autoWakeCaptain: draft.autoWakeCaptain,
          maxConcurrentCrew: maxCrewCheck.value,
          autoCompactAt: compactCheck.value,
          antigravityBinPath: (draft.antigravityBinPath ?? '').trim(),
          acpSandbox: Boolean(draft.acpSandbox),
          acpDisableTelemetry: Boolean(draft.acpDisableTelemetry),
          crewDefaults,
          remoteSsh: cleanSsh,
          workflowPolicy,
        });
        dirtyRef.current.clear();
        const savedMaxCrew = clampMaxCrew(updated.maxConcurrentCrew ?? maxCrewCheck.value);
        const savedCompact = updated.autoCompactAt ?? compactCheck.value;
        const savedSsh = normalizeRemoteSsh(updated.remoteSsh);
        setMaxCrewInput(String(savedMaxCrew));
        setMaxCrewError(null);
        setAutoCompactInput(String(savedCompact));
        setAutoCompactError(null);
        setSshPortInput(String(savedSsh.port || 22));
        setSshPortError(null);
        setDraft({
          ...updated,
          maxConcurrentCrew: savedMaxCrew,
          autoCompactAt: savedCompact,
          antigravityBinPath: updated.antigravityBinPath ?? '',
          acpSandbox: Boolean(updated.acpSandbox),
          acpDisableTelemetry: Boolean(updated.acpDisableTelemetry),
          defaultThoughtLevel: normalizeThoughtLevel(updated.defaultThoughtLevel),
          crewDefaults: normalizeCrewDefaults(updated.crewDefaults),
          remoteSsh: savedSsh,
          workflowPolicy: normalizeWorkflowPolicy(updated.workflowPolicy, pstackDetected),
          customModels: normalizeCustomModels(updated.customModels),
        });
        const okText = '全部设置已保存并实时生效';
        setStatusFeedback({ tone: 'ok', text: okText });
        toast.success(okText);
        setBinPathFeedback(null);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        setStatusFeedback({ tone: 'error', text: errMsg });
        toast.error(`保存设置失败：${errMsg}`);
      } finally {
        setSaving(false);
      }
    }, [
      maxCrewInput,
      autoCompactInput,
      sshPortInput,
      draft,
      remoteSsh,
      crewDefaults,
      workflowPolicy,
      pstackDetected,
      toast,
    ]);

    const handleResetDefaults = useCallback(async () => {
      if (resettingDefaults || saving) return;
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
        dirtyRef.current.clear();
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
    }, [resettingDefaults, saving, pstackDetected, onSetTheme, toast]);

    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
          if (!hasPersistableChanges || saving) return;
          e.preventDefault();
          void handleSave();
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [hasPersistableChanges, saving, handleSave]);

    const handleUpdateCrewDefaultProfile = useCallback(
      (patch: Partial<CrewModelProfile>) => {
        const next: CrewDefaultsConfig = {
          defaultProfile: {
            ...crewDefaults.defaultProfile!,
            ...patch,
          },
          difficultyRouting: crewDefaults.difficultyRouting,
          roleProfiles: { ...(crewDefaults.roleProfiles ?? {}) },
        };
        updateField('crewDefaults', next);
      },
      [crewDefaults, updateField],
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
        updateField('crewDefaults', {
          defaultProfile: { ...crewDefaults.defaultProfile! },
          difficultyRouting: nextRouting,
          roleProfiles: { ...(crewDefaults.roleProfiles ?? {}) },
        });
      },
      [crewDefaults, families, updateField],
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
        updateField('crewDefaults', {
          defaultProfile: { ...crewDefaults.defaultProfile! },
          difficultyRouting: crewDefaults.difficultyRouting,
          roleProfiles: nextRoles,
        });
      },
      [crewDefaults, updateField],
    );

    const handleUpdateRemoteSshField = useCallback(
      <K extends keyof RemoteSSHNodeConfig>(key: K, value: RemoteSSHNodeConfig[K]) => {
        setSshTestResult(null);
        updateField('remoteSsh', {
          ...remoteSsh,
          [key]: value,
        });
      },
      [remoteSsh, updateField],
    );

    const handleUpdateWorkflowPolicyField = useCallback(
      <K extends keyof WorkflowPolicy>(key: K, value: WorkflowPolicy[K]) => {
        updateField('workflowPolicy', {
          ...workflowPolicy,
          [key]: value,
        });
      },
      [workflowPolicy, updateField],
    );

    const handleOpenAddCustomModel = useCallback(() => {
      setCustomForm(createEmptyCustomModelForm());
      setCustomFormError(null);
      setCustomFormTestResult(null);
      setCustomFormOpen(true);
    }, []);

    const handleEditCustomModel = useCallback((item: CustomModelConfig) => {
      setCustomForm({
        editingId: item.id,
        name: item.name,
        protocol: item.protocol,
        baseUrl: item.baseUrl,
        apiKey: item.apiKey,
        modelId: item.modelId,
        contextWindowInput: String(item.contextWindow ?? 128000),
        supportsThinking: Boolean(item.supportsThinking),
        showApiKey: false,
      });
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
          dirtyRef.current.delete('customModels');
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
          setCustomFormOpen(false);
          setCustomForm(createEmptyCustomModelForm());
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
        setCustomFormOpen(false);
        setCustomForm(createEmptyCustomModelForm());
        setCustomFormError(null);
        setCustomFormTestResult(null);
      }
    }, [savingModels, customForm, customModels, persistCustomModels]);

    const handleCancelCustomForm = useCallback(() => {
      setCustomFormOpen(false);
      setCustomForm(createEmptyCustomModelForm());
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
      setApplyingBinPath(true);
      setBinPathFeedback(null);
      const cleanPath = (draft.antigravityBinPath ?? '').trim();
      try {
        const updated = await bridge.updateSettings({ antigravityBinPath: cleanPath });
        dirtyRef.current.delete('antigravityBinPath');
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
        setProjectFeedback({ tone: 'error', text: formatPickError(err) });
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
          name: folderBaseName(raw),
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
        updateField('defaultModel', model);
        updateField('defaultThoughtLevel', thoughtLevel);
      },
      [updateField],
    );

    const handleChangeDefaultMode = useCallback(
      (mode: AcpMode) => updateField('defaultMode', mode),
      [updateField],
    );

    const handleChangeDispatchMode = useCallback(
      (mode: DispatchMode) => updateField('dispatchMode', mode),
      [updateField],
    );

    const handleChangeAutoWake = useCallback(
      (enabled: boolean) => updateField('autoWakeCaptain', enabled),
      [updateField],
    );

    const handleMaxCrewChange = useCallback((raw: string) => {
      dirtyRef.current.add('maxConcurrentCrew');
      setMaxCrewInput(raw);
      const check = validateMaxCrewInput(raw);
      setMaxCrewError(check.ok ? null : check.error);
      if (check.ok) {
        setDraft((prev) => ({ ...prev, maxConcurrentCrew: check.value }));
      }
      setStatusFeedback(null);
    }, []);

    const handleMaxCrewBlur = useCallback(() => {
      const check = validateMaxCrewInput(maxCrewInput);
      setMaxCrewError(check.ok ? null : check.error);
      if (check.ok) {
        setMaxCrewInput(String(check.value));
        updateField('maxConcurrentCrew', check.value);
      }
    }, [maxCrewInput, updateField]);

    const handleAutoCompactChange = useCallback((raw: string) => {
      dirtyRef.current.add('autoCompactAt');
      setAutoCompactInput(raw);
      const check = validateAutoCompactInput(raw);
      setAutoCompactError(check.ok ? null : check.error);
      if (check.ok) {
        setDraft((prev) => ({ ...prev, autoCompactAt: check.value }));
      }
      setStatusFeedback(null);
    }, []);

    const handleAutoCompactBlur = useCallback(() => {
      const check = validateAutoCompactInput(autoCompactInput);
      setAutoCompactError(check.ok ? null : check.error);
      if (check.ok) {
        setAutoCompactInput(String(check.value));
        updateField('autoCompactAt', check.value);
      }
    }, [autoCompactInput, updateField]);

    const handleSshPortChange = useCallback(
      (raw: string) => {
        dirtyRef.current.add('remoteSsh');
        setSshPortInput(raw);
        setSshTestResult(null);
        const check = validateSshPortInput(raw);
        setSshPortError(check.ok ? null : check.error);
        if (check.ok) {
          handleUpdateRemoteSshField('port', check.value);
        }
        setStatusFeedback(null);
      },
      [handleUpdateRemoteSshField],
    );

    const handleSshPortBlur = useCallback(() => {
      const check = validateSshPortInput(sshPortInput);
      setSshPortError(check.ok ? null : check.error);
      if (check.ok) {
        setSshPortInput(String(check.value));
        handleUpdateRemoteSshField('port', check.value);
      }
    }, [sshPortInput, handleUpdateRemoteSshField]);

    const hasSearchQuery = searchQuery.trim().length > 0;
    const matchingSections = useMemo(
      () => SETTINGS_SECTIONS.filter((sec) => matchesSettingsSection(sec, searchQuery)),
      [searchQuery],
    );
    const dirtySectionTitles = useMemo(
      () =>
        SETTINGS_SECTIONS.filter((sec) => sectionDirty[sec.id]).map((sec) => sec.title),
      [sectionDirty],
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
              hasUnsaved={sectionDirty.fleet}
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
            />
          );
        case 'models':
          return (
            <ModelsSection
              envStatus={envStatus}
              customModels={customModels}
              customFormOpen={customFormOpen}
              customForm={customForm}
              customFormError={customFormError}
              savingModels={savingModels}
              testingCustomForm={testingCustomForm}
              customFormTestResult={customFormTestResult}
              testingCardIds={testingCardIds}
              cardTestResults={cardTestResults}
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
              saving={saving}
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
                updateField('antigravityBinPath', value);
                setBinPathFeedback(null);
              }}
              onApplyBinPath={() => void handleApplyBinPath()}
              onToggleAcpSandbox={(enabled) => updateField('acpSandbox', enabled)}
              onToggleAcpDisableTelemetry={(enabled) => updateField('acpDisableTelemetry', enabled)}
              onUpdateRemoteSshField={handleUpdateRemoteSshField}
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
      <section className="capy-main-card capy-page-card">
        <header className="capy-card-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <IconSettings size={15} />
            <span className="capy-header-title">全局设置</span>
            <span className="capy-header-crumb">
              · {hasSearchQuery ? `搜索结果 (${matchingSections.length})` : currentSectionMeta.title}
            </span>
          </div>
          <div style={{ flex: 1 }} />
          <div className="capy-settings-search-bar">
            <IconSearch size={13} />
            <input
              type="text"
              className="capy-settings-search-input"
              placeholder="搜索设置项（模型、并发、SSH、工作流…）"
              value={searchQuery}
              aria-label="搜索设置项"
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="icon-btn sm"
                title="清空搜索"
                aria-label="清空搜索"
                onClick={() => setSearchQuery('')}
              >
                <IconClose size={11} />
              </button>
            )}
          </div>
          {hasAnyUnsaved && <span className="badge primary">有未保存更改</span>}
        </header>

        {hasPersistableChanges && (
          <div className="capy-settings-dirty-banner" role="status">
            <span className="capy-settings-dirty-banner-text">
              待保存变更：{dirtySectionTitles.join('、')}
            </span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="btn sm ghost"
                disabled={saving || resettingDefaults}
                onClick={handleResetDraft}
              >
                撤销
              </button>
              <button
                type="button"
                className="btn sm primary"
                disabled={saving || resettingDefaults}
                onClick={() => void handleSave()}
              >
                <IconCheck size={12} />
                <span>{saving ? '保存中…' : '保存 (Ctrl+S)'}</span>
              </button>
            </div>
          </div>
        )}

        <div className="capy-settings-shell">
          <nav className="capy-settings-nav" aria-label="设置分类">
            {SETTINGS_SECTIONS.map((sec) => {
              const active = !hasSearchQuery && activeSection === sec.id;
              const matched = matchingSections.some((m) => m.id === sec.id);
              const dirty = sectionDirty[sec.id];
              return (
                <button
                  key={sec.id}
                  type="button"
                  className={`capy-settings-nav-item ${active ? 'is-active' : ''} ${
                    hasSearchQuery && !matched ? 'is-dimmed' : ''
                  }`}
                  onClick={() => {
                    setActiveSection(sec.id);
                    if (hasSearchQuery) setSearchQuery('');
                  }}
                >
                  <span className="capy-settings-nav-icon">{SECTION_ICONS[sec.id]}</span>
                  <span className="capy-settings-nav-text">
                    <span className="capy-settings-nav-title">{sec.title}</span>
                    <span className="capy-settings-nav-desc">{sec.desc}</span>
                  </span>
                  {dirty && <span className="capy-settings-nav-dot" title="该分类有未保存更改" />}
                </button>
              );
            })}
          </nav>

          <div className="capy-settings-content">
            <div className="capy-settings-content-inner">
              {hasSearchQuery ? (
                matchingSections.length === 0 ? (
                  <div className="rp-empty-state" style={{ padding: '42px 24px', marginTop: 12 }}>
                    <div className="rp-empty-icon">
                      <IconSearch size={18} />
                    </div>
                    <div className="rp-empty-title">未找到匹配「{searchQuery}」的设置项</div>
                    <div className="rp-empty-desc">
                      可尝试搜索：主题、目录、模型、思考强度、并发、Pi、Poteto、SSH、CLI 路径。
                    </div>
                    <button
                      type="button"
                      className="btn sm primary"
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
                          {SECTION_ICONS[sec.id]}
                          <span>{sec.title}</span>
                          {sec.autoSave && (
                            <span className="badge success" style={{ fontSize: 10 }}>
                              自动保存
                            </span>
                          )}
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
        </div>

        <footer className={`capy-settings-save-bar ${hasAnyUnsaved ? 'is-dirty' : ''}`}>
          <div className="capy-settings-save-status">
            {statusFeedback ? (
              <span
                style={{
                  color: statusFeedback.tone === 'error' ? 'var(--danger)' : 'var(--primary)',
                  fontWeight: 500,
                }}
              >
                {statusFeedback.text}
              </span>
            ) : hasPersistableChanges ? (
              <span style={{ color: 'var(--primary)', fontWeight: 600 }}>
                有未保存的更改（{dirtySectionTitles.join('、')}）· 按 Ctrl+S 或点击「保存设置」生效
              </span>
            ) : customFormOpen ? (
              <span style={{ color: 'var(--fg-secondary)', fontWeight: 500 }}>
                正在编辑自定义模型表单 · 点击表单内「保存并立即生效」即可持久化
              </span>
            ) : (
              <span style={{ color: 'var(--fg-tertiary)' }}>
                所有设置已与本地磁盘同步（外观、常用目录与自定义模型修改即时保存）
              </span>
            )}
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
            {confirmResetDefaults ? (
              <div className="inline-confirm-group capy-settings-reset-confirm">
                <span className="inline-confirm-label">确认恢复默认（保留目录与自定义模型）？</span>
                <button
                  type="button"
                  className="btn sm danger"
                  disabled={resettingDefaults || saving}
                  onClick={() => void handleResetDefaults()}
                >
                  {resettingDefaults ? '恢复中…' : '确认恢复'}
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={resettingDefaults}
                  onClick={() => setConfirmResetDefaults(false)}
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn sm ghost"
                disabled={saving || resettingDefaults}
                title="恢复主题、模型、编排、工作流与 SSH 为出厂默认（保留常用目录与自定义模型）"
                onClick={() => setConfirmResetDefaults(true)}
              >
                <IconUndo size={12} />
                <span>恢复默认设置</span>
              </button>
            )}
            {hasAnyUnsaved && (
              <button
                type="button"
                className="btn sm ghost"
                disabled={saving || resettingDefaults}
                onClick={handleResetDraft}
              >
                撤销更改
              </button>
            )}
            <button
              type="button"
              className="btn primary"
              disabled={saving || resettingDefaults || !hasPersistableChanges}
              onClick={() => void handleSave()}
            >
              <IconCheck size={13} />
              <span>{saving ? '保存中…' : '保存设置'}</span>
            </button>
          </div>
        </footer>
      </section>
    );
  },
);
