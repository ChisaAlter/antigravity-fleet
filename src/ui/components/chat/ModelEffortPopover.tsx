import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ANTIGRAVITY_MODEL_FAMILIES,
  DEFAULT_ORCHESTRATOR_CONFIG,
  EFFORT_LABELS,
  ORCHESTRATOR_EXECUTOR_FAMILY_IDS,
  ORCHESTRATOR_PLANNER_FAMILY_IDS,
  getSupportedEfforts,
  isCustomModelId,
  isOrchestratorModelId,
  resolveModelId,
  splitModelId,
  type AntigravityModelFamily,
  type ConfigOptionChoice,
  type EffortTier,
  type OrchestratorConfig,
} from '../../../shared/protocol';
import { groupModelFamilies } from '../../modelGrouping';
import { toAcpThoughtLevel, toEffortTier } from '../../utils/paths';
import { IconCheck, IconProviderLogo } from '../Icons';
import { OverflowFadeText } from '../chrome/AnchoredPortalMenu';

const FAVORITE_MODELS_STORAGE_KEY = 'agy-captain-model-favorites-v1';
const EFFORT_PREFS_STORAGE_KEY = 'agy-captain-model-effort-prefs-v1';

interface FavoriteModelEntry {
  id: string;
  effort?: EffortTier;
}

function readFavoriteModels(): FavoriteModelEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(FAVORITE_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: FavoriteModelEntry[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item === 'string' && item && !seen.has(item)) {
        seen.add(item);
        out.push({ id: item });
      } else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
        const id = String((item as { id: string }).id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const eff = (item as { effort?: unknown }).effort;
        out.push({
          id,
          effort: eff === 'low' || eff === 'medium' || eff === 'high' || eff === 'max' ? eff : undefined,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function writeFavoriteModels(entries: FavoriteModelEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FAVORITE_MODELS_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // ignore storage failures
  }
}

function readEffortPrefs(): Record<string, EffortTier> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(EFFORT_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, EffortTier> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === 'low' || v === 'medium' || v === 'high' || v === 'max') {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeEffortPrefs(map: Record<string, EffortTier>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(EFFORT_PREFS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage failures
  }
}

export function resolveModelProvider(fam: Pick<AntigravityModelFamily, 'id' | 'displayName' | 'group' | 'isCustom'>): {
  provider: string;
  label: string;
} {
  const hay = `${fam.id} ${fam.displayName} ${fam.group}`.toLowerCase();
  if (hay.includes('deepseek')) return { provider: 'deepseek', label: 'DeepSeek' };
  if (hay.includes('anthropic') || hay.includes('claude') || hay.includes('fable')) {
    return { provider: 'anthropic', label: 'Anthropic' };
  }
  if (hay.includes('openai') || hay.includes('gpt') || hay.includes('codex')) {
    return { provider: 'openai', label: 'OpenAI' };
  }
  if (hay.includes('glm') || hay.includes('zhipu') || hay.includes('z.ai') || hay.includes('zai')) {
    return { provider: 'glm', label: 'Zhipu AI' };
  }
  if (hay.includes('gemini') || hay.includes('google') || hay.includes('orchestrator')) {
    return { provider: 'google', label: fam.group || 'Google' };
  }
  if (fam.isCustom) return { provider: fam.group || 'custom', label: fam.group || 'Pi 自定义' };
  return { provider: fam.group || 'model', label: fam.group || '其他模型' };
}

function formatContextWindowLabel(fam: AntigravityModelFamily): string {
  const cw = fam.contextWindow;
  if (typeof cw === 'number' && Number.isFinite(cw) && cw > 0) {
    if (cw >= 1000000) {
      const m = cw / 1000000;
      return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
    }
    if (cw >= 1000) {
      return `${Math.round(cw / 1000)}K`;
    }
    return String(cw);
  }
  const hay = `${fam.id} ${fam.displayName}`.toLowerCase();
  if (hay.includes('gemini') || hay.includes('orchestrator')) return '1M';
  if (hay.includes('claude')) return '200K';
  if (hay.includes('gpt-5') || hay.includes('codex')) return '400K';
  return '128K';
}

export interface ModelSelectionMeta {
  activeFamily: AntigravityModelFamily;
  parsedEffort: EffortTier;
  isActiveCustomModel: boolean;
  customSupportsThinking: boolean;
  supportedEfforts: EffortTier[];
  hasDynamicThoughtOptions: boolean;
  canAdjustEffort: boolean;
  currentThoughtValue: string;
  activeEffortTier: EffortTier;
}

/**
 * Resolve available Orchestrator role families (planner or executor) in canonical order.
 */
export function resolveOrchestratorRoleFamilies(
  role: 'planner' | 'executor',
  families: AntigravityModelFamily[],
): AntigravityModelFamily[] {
  const allowedIds =
    role === 'planner' ? ORCHESTRATOR_PLANNER_FAMILY_IDS : ORCHESTRATOR_EXECUTOR_FAMILY_IDS;
  const byId = new Map<string, AntigravityModelFamily>();
  for (const fam of ANTIGRAVITY_MODEL_FAMILIES) {
    byId.set(fam.id, fam);
  }
  for (const fam of families) {
    if (fam && !fam.isCustom) {
      const existing = byId.get(fam.id);
      const hasVariants = getSupportedEfforts(fam).length > 1;
      byId.set(
        fam.id,
        hasVariants || !existing ? fam : { ...existing, displayName: fam.displayName || existing.displayName },
      );
    }
  }
  return allowedIds
    .map((id) => byId.get(id))
    .filter((fam): fam is AntigravityModelFamily => Boolean(fam));
}

export function formatOrchestratorShortSummary(
  config: OrchestratorConfig | null | undefined,
  families: AntigravityModelFamily[],
): string {
  const plannerId = config?.planner?.trim() || DEFAULT_ORCHESTRATOR_CONFIG.planner;
  const { family, effort } = splitModelId(plannerId, families.length > 0 ? families : ANTIGRAVITY_MODEL_FAMILIES);
  const shortFam = family.displayName
    .replace(/^Gemini\s*4\s*/i, '')
    .replace(/^Claude\s*/i, '')
    .trim();
  const shortEffort = EFFORT_LABELS[effort]?.short || effort;
  return `${shortFam} ${shortEffort}`;
}

/**
 * Derive normalized active model family, custom/thinking flags, and current thought effort tier.
 */
export function deriveModelSelectionMeta(params: {
  effectiveModelId: string;
  families: AntigravityModelFamily[];
  thoughtOverride?: string | null;
  catalogCurrentThought?: string | null;
  fallbackThought?: string | null;
}): ModelSelectionMeta {
  const {
    effectiveModelId,
    families,
    thoughtOverride,
    catalogCurrentThought,
    fallbackThought,
  } = params;
  const { family: activeFamily, effort: parsedEffort } = splitModelId(effectiveModelId, families);
  const isActiveCustomModel = Boolean(activeFamily.isCustom || isCustomModelId(effectiveModelId));
  const customSupportsThinking = isActiveCustomModel
    ? Boolean(activeFamily.supportsThinking)
    : true;
  const supportedEfforts = getSupportedEfforts(activeFamily);
  const hasDynamicThoughtOptions = Boolean(
    !isActiveCustomModel && activeFamily.thoughtOptions && activeFamily.thoughtOptions.length > 1,
  );
  const canAdjustEffort = isActiveCustomModel
    ? customSupportsThinking && supportedEfforts.length > 1
    : hasDynamicThoughtOptions || supportedEfforts.length > 1;
  const currentThoughtValue =
    toAcpThoughtLevel(thoughtOverride) ??
    toAcpThoughtLevel(catalogCurrentThought) ??
    toAcpThoughtLevel(fallbackThought) ??
    toAcpThoughtLevel(parsedEffort) ??
    'high';
  const activeEffortTier: EffortTier = toEffortTier(currentThoughtValue) ?? parsedEffort;

  return {
    activeFamily,
    parsedEffort,
    isActiveCustomModel,
    customSupportsThinking,
    supportedEfforts,
    hasDynamicThoughtOptions,
    canAdjustEffort,
    currentThoughtValue,
    activeEffortTier,
  };
}

interface OrchestratorRoleRowProps {
  roleLabel: string;
  valueModelId: string;
  roleFamilies: AntigravityModelFamily[];
  disabled?: boolean;
  onChangeModelId: (nextModelId: string) => void;
}

const OrchestratorRoleRow: React.FC<OrchestratorRoleRowProps> = ({
  roleLabel,
  valueModelId,
  roleFamilies,
  disabled = false,
  onChangeModelId,
}) => {
  const split = useMemo(
    () => splitModelId(valueModelId, roleFamilies),
    [valueModelId, roleFamilies],
  );
  const efforts = getSupportedEfforts(split.family);

  return (
    <div className="orch-combo-row">
      <span className="orch-combo-role">{roleLabel}</span>
      <select
        className="orch-combo-select"
        aria-label={`${roleLabel}模型`}
        value={split.family.id}
        disabled={disabled}
        onChange={(e) => {
          const nextId = resolveModelId(e.target.value, split.effort, roleFamilies);
          onChangeModelId(nextId);
        }}
      >
        {roleFamilies.map((f) => (
          <option key={f.id} value={f.id}>
            {f.displayName}
          </option>
        ))}
      </select>
      <div className="orch-combo-efforts" role="group" aria-label={`${roleLabel}思考强度`}>
        {efforts.map((tier) => {
          const active = tier === split.effort;
          const meta = EFFORT_LABELS[tier];
          return (
            <button
              key={tier}
              type="button"
              disabled={disabled}
              className={`orch-effort-btn ${active ? 'active' : ''}`}
              title={meta.desc}
              onClick={() => onChangeModelId(resolveModelId(split.family.id, tier, roleFamilies))}
            >
              {meta.short}
            </button>
          );
        })}
      </div>
    </div>
  );
};

interface NavOptionEntry {
  navKey: string;
  family: AntigravityModelFamily;
  preferredEffort?: EffortTier;
}

export interface ModelEffortPopoverProps {
  popoverRef?: React.Ref<HTMLDivElement>;
  style?: React.CSSProperties;
  portal?: boolean;
  families: AntigravityModelFamily[];
  activeFamily: AntigravityModelFamily;
  isActiveCustomModel: boolean;
  customSupportsThinking: boolean;
  supportedEfforts: EffortTier[];
  hasDynamicThoughtOptions?: boolean;
  canAdjustEffort: boolean;
  currentThoughtValue: string;
  activeEffortTier: EffortTier;
  orchestratorConfig?: OrchestratorConfig | null;
  savingOrchestratorConfig?: boolean;
  modelQuery: string;
  onModelQueryChange: (query: string) => void;
  defaultGroupLabel?: string;
  onSelectModelFamily: (family: AntigravityModelFamily) => void;
  onSelectThoughtLevel: (acpValue: string, tier: EffortTier) => void;
  onSelectModelWithThought?: (family: AntigravityModelFamily, acpValue: string, tier: EffortTier) => void;
  onChangeOrchestratorConfig?: (next: OrchestratorConfig) => void;
  onClose?: () => void;
}

const ModelEffortPopoverInner: React.FC<ModelEffortPopoverProps> = ({
  popoverRef,
  style,
  portal = false,
  families,
  activeFamily,
  isActiveCustomModel,
  customSupportsThinking,
  supportedEfforts,
  hasDynamicThoughtOptions = false,
  canAdjustEffort,
  currentThoughtValue,
  activeEffortTier,
  orchestratorConfig,
  savingOrchestratorConfig = false,
  modelQuery,
  onModelQueryChange,
  defaultGroupLabel,
  onSelectModelFamily,
  onSelectThoughtLevel,
  onSelectModelWithThought,
  onChangeOrchestratorConfig,
  onClose,
}) => {
  const localRootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const sliderRef = useRef<HTMLDivElement | null>(null);

  const assignRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      localRootRef.current = node;
      if (!popoverRef) return;
      if (typeof popoverRef === 'function') {
        popoverRef(node);
      } else {
        (popoverRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
      }
    },
    [popoverRef],
  );

  const [groupByProvider, setGroupByProvider] = useState(true);
  const [favorites, setFavorites] = useState<FavoriteModelEntry[]>(() => readFavoriteModels());
  const [effortPrefs, setEffortPrefs] = useState<Record<string, EffortTier>>(() => readEffortPrefs());
  const [inspectedFamilyId, setInspectedFamilyId] = useState<string>(activeFamily.id);
  const [highlightedNavKey, setHighlightedNavKey] = useState<string>(`list:${activeFamily.id}`);
  const [flyoutOnLeft, setFlyoutOnLeft] = useState(false);

  useEffect(() => {
    setInspectedFamilyId(activeFamily.id);
    setHighlightedNavKey(`list:${activeFamily.id}`);
  }, [activeFamily.id]);

  useLayoutEffect(() => {
    const updateFlyoutSide = () => {
      const root = localRootRef.current;
      if (!root || typeof window === 'undefined') return;
      const rect = root.getBoundingClientRect();
      const needsLeft = rect.right + 11 + 288 > window.innerWidth - 8 && rect.left - 11 - 288 >= 8;
      setFlyoutOnLeft(needsLeft);
    };
    updateFlyoutSide();
    window.addEventListener('resize', updateFlyoutSide);
    return () => window.removeEventListener('resize', updateFlyoutSide);
  }, [families.length, modelQuery, groupByProvider]);

  const familyById = useMemo(() => {
    const m = new Map<string, AntigravityModelFamily>();
    for (const f of families) m.set(f.id, f);
    return m;
  }, [families]);

  const groupedModels = useMemo(
    () => groupModelFamilies(families, modelQuery, defaultGroupLabel),
    [families, modelQuery, defaultGroupLabel],
  );

  const flatFilteredFamilies = useMemo(() => {
    if (groupByProvider) return [];
    const list: AntigravityModelFamily[] = [];
    for (const g of groupedModels) {
      for (const fam of g.families) list.push(fam);
    }
    return list;
  }, [groupedModels, groupByProvider]);

  const favoriteItems = useMemo(() => {
    if (modelQuery.trim()) return [];
    const items: Array<{ family: AntigravityModelFamily; effort: EffortTier; hotkey?: number }> = [];
    for (const fav of favorites) {
      const fam = familyById.get(fav.id);
      if (!fam) continue;
      const effort =
        fam.id === activeFamily.id
          ? activeEffortTier
          : effortPrefs[fam.id] ?? fav.effort ?? fam.defaultEffort ?? 'high';
      items.push({
        family: fam,
        effort,
        hotkey: items.length < 3 ? items.length + 1 : undefined,
      });
    }
    return items;
  }, [favorites, familyById, modelQuery, activeFamily.id, activeEffortTier, effortPrefs]);

  const featuredItems = useMemo(() => {
    if (modelQuery.trim()) return [];
    const picked: AntigravityModelFamily[] = [];
    const seen = new Set<string>();
    const preferredIds = [
      'gemini-pro-orchestrator-neon',
      'gemini-4-neon',
      'gemini-4-hydrogen',
    ];
    for (const id of preferredIds) {
      const fam = familyById.get(id);
      if (fam && !seen.has(fam.id)) {
        seen.add(fam.id);
        picked.push(fam);
      }
    }
    if (picked.length < 3) {
      for (const fam of families) {
        if (seen.has(fam.id)) continue;
        seen.add(fam.id);
        picked.push(fam);
        if (picked.length >= 3) break;
      }
    }
    return picked;
  }, [families, familyById, modelQuery]);

  const navigableOptions = useMemo<NavOptionEntry[]>(() => {
    const list: NavOptionEntry[] = [];
    for (const fav of favoriteItems) {
      list.push({
        navKey: `fav:${fav.family.id}`,
        family: fav.family,
        preferredEffort: fav.effort,
      });
    }
    for (const fam of featuredItems) {
      list.push({
        navKey: `feat:${fam.id}`,
        family: fam,
        preferredEffort: effortPrefs[fam.id],
      });
    }
    if (groupByProvider) {
      for (const grp of groupedModels) {
        for (const fam of grp.families) {
          list.push({
            navKey: `list:${fam.id}`,
            family: fam,
            preferredEffort: effortPrefs[fam.id],
          });
        }
      }
    } else {
      for (const fam of flatFilteredFamilies) {
        list.push({
          navKey: `list:${fam.id}`,
          family: fam,
          preferredEffort: effortPrefs[fam.id],
        });
      }
    }
    return list;
  }, [favoriteItems, featuredItems, groupByProvider, groupedModels, flatFilteredFamilies, effortPrefs]);

  useEffect(() => {
    if (navigableOptions.length === 0) return;
    if (!navigableOptions.some((o) => o.navKey === highlightedNavKey)) {
      const first = navigableOptions[0];
      setHighlightedNavKey(first.navKey);
      setInspectedFamilyId(first.family.id);
    }
  }, [navigableOptions, highlightedNavKey]);

  const selectFamilyOption = useCallback(
    (fam: AntigravityModelFamily, desiredEffort?: EffortTier) => {
      const targetEffort = desiredEffort ?? effortPrefs[fam.id];
      if (targetEffort && onSelectModelWithThought) {
        onSelectModelWithThought(fam, toAcpThoughtLevel(targetEffort) ?? 'high', targetEffort);
        return;
      }
      onSelectModelFamily(fam);
      if (targetEffort && fam.id === activeFamily.id) {
        onSelectThoughtLevel(toAcpThoughtLevel(targetEffort) ?? 'high', targetEffort);
      }
    },
    [effortPrefs, onSelectModelWithThought, onSelectModelFamily, activeFamily.id, onSelectThoughtLevel],
  );

  const inspectedFamily = useMemo(
    () => familyById.get(inspectedFamilyId) ?? activeFamily,
    [familyById, inspectedFamilyId, activeFamily],
  );
  const inspectedProvider = useMemo(() => resolveModelProvider(inspectedFamily), [inspectedFamily]);
  const isInspectedOrchestrator =
    !Boolean(inspectedFamily.isCustom || isCustomModelId(inspectedFamily.id)) &&
    isOrchestratorModelId(inspectedFamily.id);

  const inspectedDynamicThoughts = useMemo<
    Array<{ opt: ConfigOptionChoice; acpValue: string; tier: EffortTier }>
  >(() => {
    if (inspectedFamily.id !== activeFamily.id || !hasDynamicThoughtOptions || !activeFamily.thoughtOptions) {
      return [];
    }
    const seen = new Set<string>();
    const list: Array<{ opt: ConfigOptionChoice; acpValue: string; tier: EffortTier }> = [];
    for (const opt of activeFamily.thoughtOptions) {
      const acpValue = toAcpThoughtLevel(opt.value) ?? opt.value.toLowerCase();
      if (seen.has(acpValue)) continue;
      seen.add(acpValue);
      const tier = toEffortTier(opt.value) ?? 'high';
      list.push({ opt, acpValue, tier });
    }
    return list;
  }, [inspectedFamily.id, activeFamily.id, hasDynamicThoughtOptions, activeFamily.thoughtOptions]);

  const sliderSteps = useMemo<Array<{ acpValue: string; tier: EffortTier; label: string }>>(() => {
    if (inspectedDynamicThoughts.length > 1) {
      return inspectedDynamicThoughts.map((d) => ({
        acpValue: d.acpValue,
        tier: d.tier,
        label: EFFORT_LABELS[d.tier]?.short || d.opt.name,
      }));
    }
    const isInspectedCustom = Boolean(
      inspectedFamily.isCustom || isCustomModelId(inspectedFamily.id),
    );
    const supportsCustomThinking =
      inspectedFamily.id === activeFamily.id
        ? customSupportsThinking
        : Boolean(inspectedFamily.supportsThinking);
    if (isInspectedCustom && !supportsCustomThinking) {
      return [];
    }
    const rawEfforts =
      inspectedFamily.id === activeFamily.id && canAdjustEffort && supportedEfforts.length > 1
        ? supportedEfforts
        : getSupportedEfforts(inspectedFamily);
    if (rawEfforts.length <= 1) return [];
    return rawEfforts.map((tier) => ({
      acpValue: toAcpThoughtLevel(tier) ?? 'high',
      tier,
      label: EFFORT_LABELS[tier]?.short || tier,
    }));
  }, [
    inspectedDynamicThoughts,
    inspectedFamily,
    activeFamily.id,
    customSupportsThinking,
    canAdjustEffort,
    supportedEfforts,
  ]);

  const inspectedEffortTier: EffortTier = useMemo(() => {
    if (inspectedFamily.id === activeFamily.id) {
      return toEffortTier(currentThoughtValue) ?? activeEffortTier;
    }
    const favMatch = favorites.find((f) => f.id === inspectedFamily.id);
    return effortPrefs[inspectedFamily.id] ?? favMatch?.effort ?? inspectedFamily.defaultEffort ?? 'high';
  }, [
    inspectedFamily,
    activeFamily.id,
    currentThoughtValue,
    activeEffortTier,
    favorites,
    effortPrefs,
  ]);

  const sliderActiveIdx = useMemo(() => {
    if (sliderSteps.length === 0) return 0;
    const exact = sliderSteps.findIndex((s) => s.tier === inspectedEffortTier);
    return exact >= 0 ? exact : 0;
  }, [sliderSteps, inspectedEffortTier]);

  const applySliderIndex = useCallback(
    (nextIdx: number) => {
      if (sliderSteps.length === 0) return;
      const clamped = Math.max(0, Math.min(sliderSteps.length - 1, nextIdx));
      const step = sliderSteps[clamped];
      if (!step) return;
      setEffortPrefs((prev) => {
        const next = { ...prev, [inspectedFamily.id]: step.tier };
        writeEffortPrefs(next);
        return next;
      });
      setFavorites((prev) => {
        if (!prev.some((f) => f.id === inspectedFamily.id)) return prev;
        const next = prev.map((f) =>
          f.id === inspectedFamily.id ? { ...f, effort: step.tier } : f,
        );
        writeFavoriteModels(next);
        return next;
      });
      if (inspectedFamily.id === activeFamily.id) {
        onSelectThoughtLevel(step.acpValue, step.tier);
      } else if (onSelectModelWithThought) {
        onSelectModelWithThought(inspectedFamily, step.acpValue, step.tier);
      }
    },
    [sliderSteps, inspectedFamily, activeFamily.id, onSelectThoughtLevel, onSelectModelWithThought],
  );

  const handleSliderPointer = useCallback(
    (clientX: number) => {
      const el = sliderRef.current;
      if (!el || sliderSteps.length <= 1) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const nextIdx = Math.round(ratio * (sliderSteps.length - 1));
      applySliderIndex(nextIdx);
    },
    [sliderSteps.length, applySliderIndex],
  );

  const isInspectedFavorite = useMemo(
    () => favorites.some((f) => f.id === inspectedFamily.id),
    [favorites, inspectedFamily.id],
  );

  const toggleInspectedFavorite = useCallback(() => {
    setFavorites((prev) => {
      const exists = prev.some((f) => f.id === inspectedFamily.id);
      const next = exists
        ? prev.filter((f) => f.id !== inspectedFamily.id)
        : [...prev, { id: inspectedFamily.id, effort: inspectedEffortTier }];
      writeFavoriteModels(next);
      return next;
    });
  }, [inspectedFamily.id, inspectedEffortTier]);

  const plannerFamilies = useMemo(
    () => resolveOrchestratorRoleFamilies('planner', families),
    [families],
  );
  const executorFamilies = useMemo(
    () => resolveOrchestratorRoleFamilies('executor', families),
    [families],
  );
  const currentPlanner = orchestratorConfig?.planner?.trim() || DEFAULT_ORCHESTRATOR_CONFIG.planner;
  const currentExecutor = orchestratorConfig?.executor?.trim() || DEFAULT_ORCHESTRATOR_CONFIG.executor;

  const handlePopoverKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose?.();
      return;
    }
    if (navigableOptions.length === 0) return;

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const curIdx = navigableOptions.findIndex((o) => o.navKey === highlightedNavKey);
      const nextIdx =
        e.key === 'ArrowDown'
          ? curIdx < 0
            ? 0
            : (curIdx + 1) % navigableOptions.length
          : curIdx <= 0
            ? navigableOptions.length - 1
            : curIdx - 1;
      const target = navigableOptions[nextIdx];
      if (target) {
        setHighlightedNavKey(target.navKey);
        setInspectedFamilyId(target.family.id);
        optionRefs.current[target.navKey]?.scrollIntoView({ block: 'nearest' });
      }
      return;
    }

    if (e.key === 'Enter' && e.target !== sliderRef.current) {
      const cur = navigableOptions.find((o) => o.navKey === highlightedNavKey);
      if (cur) {
        e.preventDefault();
        selectFamilyOption(cur.family, cur.preferredEffort);
      }
    }
  };

  const renderModelRow = (opts: {
    navKey: string;
    fam: AntigravityModelFamily;
    effortBadge?: string;
    hotkey?: number;
    tag?: string;
    tagTone?: 'featured' | 'custom';
    preferredEffort?: EffortTier;
  }) => {
    const { navKey, fam, effortBadge, hotkey, tag, tagTone, preferredEffort } = opts;
    const isActive = fam.id === activeFamily.id;
    const isHighlighted = navKey === highlightedNavKey;
    const { provider } = resolveModelProvider(fam);

    return (
      <button
        key={navKey}
        ref={(el) => {
          optionRefs.current[navKey] = el;
        }}
        type="button"
        role="option"
        aria-selected={isActive}
        className={`capy-model-option model-item ${isActive ? 'is-active active' : ''} ${
          isHighlighted ? 'is-highlighted' : ''
        }`}
        title={fam.description || fam.id}
        onMouseEnter={() => {
          setHighlightedNavKey(navKey);
          setInspectedFamilyId(fam.id);
        }}
        onClick={() => selectFamilyOption(fam, preferredEffort)}
      >
        <span className="capy-model-option-icon" aria-hidden="true">
          <IconProviderLogo provider={provider} size={16} />
        </span>
        <OverflowFadeText className="capy-model-option-name">{fam.displayName}</OverflowFadeText>
        {effortBadge && <span className="capy-model-option-effort">{effortBadge}</span>}
        {tag && (
          <span className={`capy-model-tag ${tagTone === 'featured' ? 'is-featured' : 'is-custom'}`}>
            {tag}
          </span>
        )}
        {hotkey !== undefined && <span className="capy-model-hotkey">{hotkey}</span>}
        {isActive && (
          <span className="capy-model-option-check" aria-hidden="true">
            <IconCheck size={14} />
          </span>
        )}
      </button>
    );
  };

  const sliderFillPct =
    sliderSteps.length > 1 ? (sliderActiveIdx / (sliderSteps.length - 1)) * 100 : 0;

  const content = (
    <div
      ref={assignRootRef}
      className="model-popover capy-model-popover"
      role="dialog"
      aria-label="选择模型"
      style={style}
      onKeyDown={handlePopoverKeyDown}
    >
      <div className="capy-model-popover-inner">
        <div className="capy-model-search-bar">
          <input
            ref={searchInputRef}
            type="text"
            className="capy-model-search-input model-search-input"
            placeholder="Search models"
            aria-label="Search models"
            value={modelQuery}
            autoFocus
            onChange={(e) => onModelQueryChange(e.target.value)}
          />
          <button
            type="button"
            className={`capy-model-sort-btn ${groupByProvider ? 'is-active' : ''}`}
            aria-label="分组方式"
            aria-pressed={groupByProvider}
            onClick={() => {
              setGroupByProvider((v) => !v);
              searchInputRef.current?.focus();
            }}
          >
            <span>{groupByProvider ? '按提供商' : '全部'}</span>
          </button>
        </div>

        <div className="capy-menu-divider" role="separator" />

        <div
          className="capy-model-list-scroll model-popover-scroll"
          role="listbox"
          aria-label="可用模型列表"
        >
          {groupedModels.length === 0 ? (
            <div className="model-popover-empty">未找到匹配模型</div>
          ) : (
            <>
              {favoriteItems.length > 0 && (
                <div className="capy-model-group">
                  <div className="capy-model-group-label">收藏</div>
                  {favoriteItems.map((fav) =>
                    renderModelRow({
                      navKey: `fav:${fav.family.id}`,
                      fam: fav.family,
                      effortBadge: EFFORT_LABELS[fav.effort]?.short || fav.effort,
                      hotkey: fav.hotkey,
                      preferredEffort: fav.effort,
                    }),
                  )}
                </div>
              )}

              {featuredItems.length > 0 && (
                <div className="capy-model-group">
                  <div className="capy-model-group-label">精选</div>
                  {featuredItems.map((fam) => {
                    const isCustomFam = Boolean(fam.isCustom || isCustomModelId(fam.id));
                    return renderModelRow({
                      navKey: `feat:${fam.id}`,
                      fam,
                      tag: isCustomFam ? 'Pi' : isOrchestratorModelId(fam.id) ? '编排' : undefined,
                      tagTone: isCustomFam ? 'custom' : 'featured',
                      preferredEffort: effortPrefs[fam.id],
                    });
                  })}
                </div>
              )}

              {groupByProvider ? (
                groupedModels.map(({ group, families: groupFamilies }) => {
                  const first = groupFamilies[0];
                  const grpProvider = first ? resolveModelProvider(first).provider : group;
                  return (
                    <div key={group} className="capy-model-group">
                      <div className="capy-model-group-label is-sticky">
                        <IconProviderLogo provider={grpProvider} size={12} />
                        <span>{group}</span>
                      </div>
                      {groupFamilies.map((fam) => {
                        const isCustomFam = Boolean(fam.isCustom || isCustomModelId(fam.id));
                        return renderModelRow({
                          navKey: `list:${fam.id}`,
                          fam,
                          tag: isCustomFam ? 'Pi' : undefined,
                          tagTone: isCustomFam ? 'custom' : undefined,
                          preferredEffort: effortPrefs[fam.id],
                        });
                      })}
                    </div>
                  );
                })
              ) : (
                <div className="capy-model-group">
                  {flatFilteredFamilies.map((fam) => {
                    const isCustomFam = Boolean(fam.isCustom || isCustomModelId(fam.id));
                    return renderModelRow({
                      navKey: `list:${fam.id}`,
                      fam,
                      tag: isCustomFam ? 'Pi' : undefined,
                      tagTone: isCustomFam ? 'custom' : undefined,
                      preferredEffort: effortPrefs[fam.id],
                    });
                  })}
                </div>
              )}
            </>
          )}
        </div>

        {/* Right 288px Capy Model Detail Flyout */}
        <div
          className={`capy-model-detail-flyout ${flyoutOnLeft ? 'is-left' : ''}`}
          role="region"
          aria-label={`${inspectedFamily.displayName} 详情`}
        >
          <div className="capy-model-detail-hero">
            <div className="capy-model-detail-dots" aria-hidden="true" />
            <div className="capy-model-detail-title-row">
              <span className="capy-model-detail-logo" aria-hidden="true">
                <IconProviderLogo provider={inspectedProvider.provider} size={14} />
              </span>
              <OverflowFadeText className="capy-model-detail-name" style={{ minWidth: 0 }}>
                {inspectedFamily.displayName}
              </OverflowFadeText>
            </div>

            <div className="capy-model-detail-meta">
              <div className="capy-model-detail-meta-row">
                <span className="capy-model-detail-meta-key">Context</span>
                <span className="capy-model-detail-meta-val">
                  {formatContextWindowLabel(inspectedFamily)}
                </span>
              </div>
              <div className="capy-model-detail-meta-row">
                <span className="capy-model-detail-meta-key">提供商</span>
                <span className="capy-model-detail-meta-val">{inspectedProvider.label}</span>
              </div>
              {inspectedFamily.description && (
                <div className="capy-model-detail-desc">{inspectedFamily.description}</div>
              )}
            </div>
          </div>

          {isInspectedOrchestrator && onChangeOrchestratorConfig ? (
            <div className="capy-model-detail-orch">
              <div className="capy-model-detail-slider-head">
                <span>规划 / 执行组合</span>
                {savingOrchestratorConfig && <span>保存中…</span>}
              </div>
              <div className="orch-combo-panel">
                <OrchestratorRoleRow
                  roleLabel="规划"
                  valueModelId={currentPlanner}
                  roleFamilies={plannerFamilies}
                  disabled={savingOrchestratorConfig}
                  onChangeModelId={(nextPlanner) =>
                    onChangeOrchestratorConfig({ planner: nextPlanner, executor: currentExecutor })
                  }
                />
                <OrchestratorRoleRow
                  roleLabel="执行"
                  valueModelId={currentExecutor}
                  roleFamilies={executorFamilies}
                  disabled={savingOrchestratorConfig}
                  onChangeModelId={(nextExecutor) =>
                    onChangeOrchestratorConfig({ planner: currentPlanner, executor: nextExecutor })
                  }
                />
              </div>
            </div>
          ) : (
            sliderSteps.length > 1 && (
              <div className="capy-model-detail-effort">
                <div className="capy-model-detail-slider-head">
                  <span>推理</span>
                  <span className="capy-model-detail-effort-val">
                    {EFFORT_LABELS[inspectedEffortTier]?.short || inspectedEffortTier}
                  </span>
                </div>
                <div
                  ref={sliderRef}
                  className="capy-model-effort-slider"
                  role="slider"
                  tabIndex={0}
                  aria-label="推理"
                  aria-valuemin={0}
                  aria-valuemax={sliderSteps.length - 1}
                  aria-valuenow={sliderActiveIdx}
                  aria-valuetext={EFFORT_LABELS[inspectedEffortTier]?.zh || inspectedEffortTier}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.currentTarget.focus();
                    handleSliderPointer(e.clientX);
                    const onMove = (ev: PointerEvent) => handleSliderPointer(ev.clientX);
                    const onUp = () => {
                      window.removeEventListener('pointermove', onMove);
                      window.removeEventListener('pointerup', onUp);
                    };
                    window.addEventListener('pointermove', onMove);
                    window.addEventListener('pointerup', onUp);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                      e.preventDefault();
                      e.stopPropagation();
                      applySliderIndex(sliderActiveIdx - 1);
                    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                      e.preventDefault();
                      e.stopPropagation();
                      applySliderIndex(sliderActiveIdx + 1);
                    }
                  }}
                >
                  <div className="capy-model-effort-track">
                    <div
                      className="capy-model-effort-fill"
                      style={{ width: `${sliderFillPct}%` }}
                    />
                  </div>
                  <div
                    className="capy-model-effort-thumb"
                    style={{ left: `${sliderFillPct}%` }}
                  />
                </div>
              </div>
            )
          )}

          <button
            type="button"
            className={`capy-model-fav-btn ${isInspectedFavorite ? 'is-favorited' : ''}`}
            onClick={toggleInspectedFavorite}
          >
            <span className="capy-model-fav-default">
              {isInspectedFavorite ? '已收藏' : 'Favorite'}
            </span>
            {isInspectedFavorite && (
              <span className="capy-model-fav-hover">取消收藏</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );

  if (portal && typeof document !== 'undefined') {
    return createPortal(content, document.body);
  }
  return content;
};

export const ModelEffortPopover = React.memo(ModelEffortPopoverInner);
