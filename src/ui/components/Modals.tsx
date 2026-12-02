import React, { useEffect, useMemo, useState } from 'react';
import {
  ANTIGRAVITY_MODELS,
  AVATAR_PRESETS,
  CREW_TIER_META,
  DEFAULT_COMPLEX_CREW_MODEL,
  DEFAULT_CREW_MODEL,
  DEFAULT_MODEL,
  DEFAULT_THOUGHT_LEVEL,
  EFFORT_LABELS,
  MODEL_GROUP_ORDER,
  getSupportedEfforts,
  isCustomModelId,
  resolveModelFamilies,
  resolveModelId,
  splitModelId,
  type AcpMode,
  type AcpThoughtLevel,
  type AntigravityModelFamily,
  type AntigravityModelInfo,
  type AppSettings,
  type CaptainId,
  type CaptainMeta,
  type CaptainTask,
  type CrewDifficultyRouting,
  type CrewDifficultyTier,
  type CrewExecutionTarget,
  type CrewRole,
  type DirtyStatus,
  type EffortTier,
  type Jam,
  type JamId,
  type MergeStrategy,
  type TaskId,
  type WorkspaceOption,
  type WorktreeRecord,
  type WorktreeReviewKind,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { formatAltShortcut, formatShortcut } from '../platform';
import {
  CaptainAvatar,
  IconAlertTriangle,
  IconBranch,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconCloud,
  IconExternalLink,
  IconFolder,
  IconRefresh,
  IconShield,
  IconSparkles,
} from './Icons';

export type ModalState =
  | null
  | { type: 'new_captain'; initialWorkspacePath?: string }
  | { type: 'promote_session'; sessionJam: Jam }
  | { type: 'dispatch_crew'; captainId: CaptainId; defaultTaskId?: TaskId }
  | { type: 'merge_worktree'; worktree: WorktreeRecord; crewJam: Jam }
  | {
      type: 'confirm_dirty_archive';
      crewJam: Jam;
      worktree?: WorktreeRecord | null;
      dirty: DirtyStatus;
    }
  | { type: 'shortcuts_help' };

export interface ModalsProps {
  modal: ModalState;
  jams: Jam[];
  captains: CaptainMeta[];
  tasks: CaptainTask[];
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  recentWorkspaces: WorkspaceOption[];
  onClose: () => void;
  onCreatedCaptain: (captainId: CaptainId) => void;
  onCreatedCrew?: (captainId: CaptainId, crewJamId: JamId) => void;
  onSelectCrew: (captainId: CaptainId, crewJamId: JamId) => void;
  onOpenNeedsYou: () => void;
  onMerged?: (msg: string) => void;
  onArchived?: (crewJamId: JamId) => void;
}

function formatPickFolderError(err: unknown): string {
  const rec = err as { code?: string; message?: string } | null;
  const msg = err instanceof Error ? err.message : rec?.message || String(err);
  if (rec?.code === 'FORBIDDEN') {
    return `所选目录无权访问（FORBIDDEN）：${msg}`;
  }
  return msg || '选择目录失败';
}

function extractConflictFiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function thoughtLevelToEffort(raw?: string | null): EffortTier | null {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean === 'low' || clean === 'medium' || clean === 'high') return clean;
  if (clean === 'xhigh' || clean === 'max') return 'max';
  return null;
}

export const ModelFamilyEffortSelect: React.FC<{
  label: string;
  value: string;
  thoughtLevel?: AcpThoughtLevel | string;
  families: AntigravityModelFamily[];
  onChange: (modelId: string, effort: EffortTier) => void;
}> = ({ label, value, thoughtLevel, families, onChange }) => {
  const { family, effort: splitEffort } = splitModelId(value, families);
  const isCustom = Boolean(family.isCustom || isCustomModelId(family.id));
  const customNoThinking = isCustom && !family.supportsThinking;
  const supportedEfforts = getSupportedEfforts(family);
  const effort: EffortTier =
    isCustom && family.supportsThinking
      ? (thoughtLevelToEffort(thoughtLevel) ?? splitEffort)
      : splitEffort;
  const groupedFamilies = useMemo(() => {
    return MODEL_GROUP_ORDER.map((group) => ({
      group,
      items: families.filter((f) => f.group === group),
    })).filter((g) => g.items.length > 0);
  }, [families]);

  return (
    <div className="form-label">
      <span>{label}</span>
      <div className="model-split-row">
        <select
          className="field-select"
          value={family.id}
          onChange={(e) => {
            const nextFamId = e.target.value;
            const nextId = resolveModelId(nextFamId, effort, families);
            const resolved = splitModelId(nextId, families);
            const nextEffort =
              resolved.family.isCustom && resolved.family.supportsThinking
                ? effort
                : resolved.effort;
            onChange(nextId, nextEffort);
          }}
        >
          {groupedFamilies.map(({ group, items }) => (
            <optgroup key={group} label={group}>
              {items.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.displayName}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <select
          className="field-select model-effort-select"
          value={effort}
          disabled={customNoThinking || supportedEfforts.length <= 1}
          title={
            customNoThinking
              ? '该自定义模型不区分思考档位'
              : supportedEfforts.length <= 1
                ? `该模型思考强度固定为「${EFFORT_LABELS[effort].zh}」`
                : '选择思考强度'
          }
          onChange={(e) => {
            const nextEffort = e.target.value as EffortTier;
            const nextId = resolveModelId(family.id, nextEffort, families);
            onChange(nextId, nextEffort);
          }}
        >
          {customNoThinking ? (
            <option value={effort}>不区分思考档位</option>
          ) : (
            supportedEfforts.map((tier) => (
              <option key={tier} value={tier}>
                {supportedEfforts.length <= 1
                  ? `${EFFORT_LABELS[tier].zh} · 固定`
                  : EFFORT_LABELS[tier].zh}
              </option>
            ))
          )}
        </select>
      </div>
    </div>
  );
};

export const Modals: React.FC<ModalsProps> = ({
  modal,
  jams,
  captains,
  tasks,
  settings,
  models,
  recentWorkspaces,
  onClose,
  onCreatedCaptain,
  onCreatedCrew,
  onSelectCrew,
  onOpenNeedsYou,
  onMerged,
  onArchived,
}) => {
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setSubmitting(false);
  }, [modal]);

  // Capture-phase Escape handler with stopPropagation + stopImmediatePropagation
  // so closing any modal NEVER leaks through to ChatPane to deny a pending approval!
  useEffect(() => {
    if (!modal) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!submitting) {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [modal, onClose, submitting]);

  if (!modal) return null;

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        {modal.type === 'new_captain' && (
          <NewCaptainModal
            initialWorkspacePath={modal.initialWorkspacePath}
            settings={settings}
            models={models}
            recentWorkspaces={recentWorkspaces}
            onBusyChange={setSubmitting}
            onClose={onClose}
            onCreated={(captainId) => {
              onClose();
              onCreatedCaptain(captainId);
            }}
          />
        )}

        {modal.type === 'promote_session' && (
          <PromoteSessionModal
            sessionJam={modal.sessionJam}
            onBusyChange={setSubmitting}
            onClose={onClose}
            onPromoted={(captainId) => {
              onClose();
              onCreatedCaptain(captainId);
            }}
          />
        )}

        {modal.type === 'dispatch_crew' && (
          <DispatchCrewModal
            captain={captains.find((c) => c.jamId === modal.captainId) ?? null}
            defaultTaskId={modal.defaultTaskId}
            jams={jams}
            tasks={tasks.filter((t) => t.captainId === modal.captainId)}
            settings={settings}
            models={models}
            recentWorkspaces={recentWorkspaces}
            onBusyChange={setSubmitting}
            onClose={onClose}
            onDispatched={(captainId, crewJamId) => {
              onClose();
              if (onCreatedCrew) {
                onCreatedCrew(captainId, crewJamId);
              } else {
                onSelectCrew(captainId, crewJamId);
              }
            }}
            onPendingConfirm={() => {
              onClose();
              onOpenNeedsYou();
            }}
          />
        )}

        {modal.type === 'merge_worktree' && (
          <MergeWorktreeModal
            worktree={modal.worktree}
            crewJam={modal.crewJam}
            captain={
              captains.find(
                (c) => c.jamId === (modal.crewJam.captainId || modal.worktree.captainId),
              ) ?? null
            }
            settings={settings}
            onBusyChange={setSubmitting}
            onClose={onClose}
            onMerged={(msg) => {
              onClose();
              onMerged?.(msg);
            }}
            onRebased={(captainId, crewJamId, msg) => {
              onClose();
              if (captainId) {
                onSelectCrew(captainId, crewJamId);
              }
              onMerged?.(msg);
            }}
            onOpenReviewCrew={(captainId, crewJamId, msg) => {
              onClose();
              if (captainId) {
                onSelectCrew(captainId, crewJamId);
              }
              if (msg) onMerged?.(msg);
            }}
          />
        )}

        {modal.type === 'confirm_dirty_archive' && (
          <ConfirmDirtyArchiveModal
            crewJam={modal.crewJam}
            worktree={modal.worktree}
            dirty={modal.dirty}
            onBusyChange={setSubmitting}
            onClose={onClose}
            onArchived={() => {
              onClose();
              onArchived?.(modal.crewJam.id);
            }}
          />
        )}

        {modal.type === 'shortcuts_help' && <ShortcutsHelpModal onClose={onClose} />}
      </div>
    </div>
  );
};

/* ==========================================================================
   1. 新建船长弹窗（纯净简洁，Ctrl+Enter 全表单生效）
   ========================================================================== */

const NewCaptainModal: React.FC<{
  initialWorkspacePath?: string;
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  recentWorkspaces: WorkspaceOption[];
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
  onCreated: (captainId: CaptainId) => void;
}> = ({
  initialWorkspacePath,
  settings,
  models,
  recentWorkspaces,
  onBusyChange,
  onClose,
  onCreated,
}) => {
  const catalogModels = models.length > 0 ? models : ANTIGRAVITY_MODELS;
  const families = useMemo(
    () => resolveModelFamilies(undefined, catalogModels).families,
    [catalogModels],
  );

  const initialName = initialWorkspacePath
    ? initialWorkspacePath.split(/[\\/]/).filter(Boolean).pop()?.slice(0, 32) || ''
    : '';

  const [avatar, setAvatar] = useState<string>(AVATAR_PRESETS[0].id);
  const [alias, setAlias] = useState(initialName);
  const [aliasTouched, setAliasTouched] = useState(Boolean(initialName));
  const [description, setDescription] = useState('');
  const [workspacePath, setWorkspacePath] = useState(initialWorkspacePath ?? '');
  const [model, setModel] = useState(settings?.defaultModel || DEFAULT_MODEL);
  const [thoughtLevel, setThoughtLevel] = useState(() => {
    const raw = settings?.defaultThoughtLevel || 'high';
    return raw === 'max' ? 'xhigh' : raw;
  });
  const [pickingFolder, setPickingFolder] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);

  const handlePickFolder = async () => {
    if (pickingFolder || busy) return;
    setPickingFolder(true);
    setError(null);
    try {
      const picked = await bridge.pickFolder(
        workspacePath.trim() || undefined,
        '选择船长默认项目工作目录',
      );
      if (picked) {
        setWorkspacePath(picked);
        if (!aliasTouched) {
          const folderName = picked.split(/[\\/]/).filter(Boolean).pop();
          if (folderName) setAlias(folderName.slice(0, 32));
        }
      }
    } catch (err) {
      setError(formatPickFolderError(err));
    } finally {
      setPickingFolder(false);
    }
  };

  const submit = async () => {
    if (busy) return;
    const cleanAlias = alias.trim().slice(0, 32);
    if (!cleanAlias) {
      setError('请输入船长名称');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.createCaptain({
        alias: cleanAlias,
        avatar,
        description: description.trim() || undefined,
        defaultWorkspacePath: workspacePath.trim() || undefined,
        model,
        acpThoughtLevel: thoughtLevel === 'max' ? 'xhigh' : thoughtLevel,
      });
      onCreated(res.captain.jamId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          void submit();
        }
      }}
    >
      <div className="modal-header">
        <span>新建船长</span>
        <button type="button" className="icon-btn sm" disabled={busy} onClick={onClose}>
          <IconClose size={13} />
        </button>
      </div>

      {/* 头像色板 + 名称 */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label className="form-label" style={{ flex: '1 1 200px' }}>
          <span>船长名称</span>
          <input
            className="field-input"
            autoFocus
            maxLength={32}
            value={alias}
            onChange={(e) => {
              setAliasTouched(true);
              setAlias(e.target.value);
            }}
            placeholder="例如：架构总管 / 前端船长 / agy-captain"
          />
        </label>

        <div className="form-label">
          <span>徽章色板</span>
          <div style={{ display: 'flex', gap: 5 }}>
            {AVATAR_PRESETS.map((preset) => {
              const active = avatar === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`avatar-pick-btn ${active ? 'active' : ''}`}
                  style={{
                    borderRadius: 9,
                    padding: 2,
                    border: active ? `1.5px solid ${preset.color}` : '1.5px solid transparent',
                    background: active ? preset.bg : 'transparent',
                  }}
                  title={preset.label}
                  onClick={() => setAvatar(preset.id)}
                >
                  <span style={{ display: 'inline-flex', color: preset.color }}>
                    <CaptainAvatar avatar={preset.id} name={alias || preset.label} size={28} />
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 职责定位（可选，写入 AGENTS.md） */}
      <label className="form-label">
        <span>职责定位（可选，自动写入船长 AGENTS.md）</span>
        <textarea
          className="field-textarea"
          rows={2}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="例如：负责 Go 桌面壳层与 React 工作台架构拆单，验收前必须跑完单测与类型检查"
        />
      </label>

      {/* 默认工作目录 */}
      <div className="form-label">
        <span>默认工作目录（选填）</span>
        <div className="input-with-picker">
          <input
            className="field-input"
            value={workspacePath}
            onChange={(e) => setWorkspacePath(e.target.value)}
            placeholder="留空则安全落到船长专属 Drive 目录…"
          />
          <button
            type="button"
            className="btn-pick-folder"
            disabled={busy || pickingFolder}
            onClick={() => void handlePickFolder()}
          >
            <IconFolder size={13} />
            <span>{pickingFolder ? '选择中…' : '选择目录…'}</span>
          </button>
        </div>
        {recentWorkspaces.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 4 }}>
            {recentWorkspaces.slice(0, 5).map((ws) => {
              const active = workspacePath.trim().toLowerCase() === ws.path.toLowerCase();
              return (
                <button
                  key={ws.path}
                  type="button"
                  className={`btn sm ${active ? 'primary' : ''}`}
                  style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                  title={ws.path}
                  onClick={() => {
                    const next = active ? '' : ws.path;
                    setWorkspacePath(next);
                    if (!aliasTouched && next) {
                      setAlias(ws.name.slice(0, 32));
                    }
                  }}
                >
                  <IconFolder size={11} />
                  <span>{ws.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 默认模型 */}
      <ModelFamilyEffortSelect
        label="默认模型与思考强度"
        value={model}
        thoughtLevel={thoughtLevel}
        families={families}
        onChange={(nextModel, effort) => {
          setModel(nextModel);
          setThoughtLevel(effort === 'max' ? 'xhigh' : effort);
        }}
      />

      {error && <div className="error-banner">{error}</div>}

      <div className="modal-footer">
        <span style={{ fontSize: 11.5, color: 'var(--fg-tertiary)', marginRight: 'auto' }}>
          Esc 关闭 · {formatShortcut('Enter')} 创建
        </span>
        <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? '创建中…' : '创建船长'}
        </button>
      </div>
    </form>
  );
};

/* ==========================================================================
   1B. 独立会话升级为船长弹窗
   ========================================================================== */

const PromoteSessionModal: React.FC<{
  sessionJam: Jam;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
  onPromoted: (captainId: CaptainId) => void;
}> = ({ sessionJam, onBusyChange, onClose, onPromoted }) => {
  const defaultAlias = (sessionJam.title || sessionJam.code || '新船长').trim().slice(0, 32);
  const [alias, setAlias] = useState(defaultAlias);
  const [avatar, setAvatar] = useState<string>(AVATAR_PRESETS[0].id);
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);

  const submit = async () => {
    if (busy) return;
    const cleanAlias = alias.trim().slice(0, 32);
    if (!cleanAlias) {
      setError('请输入船长名称');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.promoteSessionToCaptain({
        sessionId: sessionJam.id,
        alias: cleanAlias,
        description: description.trim() || undefined,
        avatar,
      });
      onPromoted(res.captain.jamId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          void submit();
        }
      }}
    >
      <div className="modal-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          <IconSparkles size={15} />
          <span>将独立会话升级为船长</span>
        </span>
        <button type="button" className="icon-btn sm" disabled={busy} onClick={onClose}>
          <IconClose size={13} />
        </button>
      </div>

      <div className="capy-info-callout">
        <div style={{ color: 'var(--fg-secondary)' }}>
          升级后将保留 <strong>{sessionJam.title || sessionJam.code}</strong> 的完整历史对话
          {sessionJam.workspacePath ? `与工作目录（${sessionJam.workspacePath}）` : ''}
          ，自动创建专属 Captain Drive（<code>AGENTS.md</code> / <code>CREW.md</code>）并解锁并行船员调度与任务看板。
        </div>
      </div>

      {/* 头像色板 + 船长名称 */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label className="form-label" style={{ flex: '1 1 200px' }}>
          <span>船长名称</span>
          <input
            className="field-input"
            autoFocus
            maxLength={32}
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
            placeholder="例如：架构总管 / 前端船长"
          />
        </label>

        <div className="form-label">
          <span>徽章色板</span>
          <div style={{ display: 'flex', gap: 5 }}>
            {AVATAR_PRESETS.map((preset) => {
              const active = avatar === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`avatar-pick-btn ${active ? 'active' : ''}`}
                  style={{
                    borderRadius: 9,
                    padding: 2,
                    border: active ? `1.5px solid ${preset.color}` : '1.5px solid transparent',
                    background: active ? preset.bg : 'transparent',
                  }}
                  title={preset.label}
                  onClick={() => setAvatar(preset.id)}
                >
                  <span style={{ display: 'inline-flex', color: preset.color }}>
                    <CaptainAvatar avatar={preset.id} name={alias || preset.label} size={28} />
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 职责定位（写入 AGENTS.md） */}
      <label className="form-label">
        <span>职责定位（可选，自动写入船长 AGENTS.md）</span>
        <textarea
          className="field-textarea"
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="例如：负责该项目的需求拆解与并行船员调度，交付前必须运行类型检查与单测"
        />
      </label>

      {error && <div className="error-banner">{error}</div>}

      <div className="modal-footer">
        <span style={{ fontSize: 11.5, color: 'var(--fg-tertiary)', marginRight: 'auto' }}>
          Esc 关闭 · {formatShortcut('Enter')} 升级
        </span>
        <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button type="submit" className="btn primary" disabled={busy || !alias.trim()}>
          {busy ? '升级中…' : '升级为船长'}
        </button>
      </div>
    </form>
  );
};

/* ==========================================================================
   2. 手动派发船员弹窗（角色预设 + 模型/思考强度/执行位置 + Poteto/反重力技能胶囊）
   ========================================================================== */

const CREW_ROLE_PRESETS: Array<{
  role: CrewRole;
  label: string;
  sub: string;
  defaultWorktree: boolean;
}> = [
  { role: 'coder', label: '编码', sub: 'coder · 隔离改动', defaultWorktree: true },
  { role: 'explorer', label: '探索', sub: 'explorer · 调研取证', defaultWorktree: false },
  { role: 'reviewer', label: '审查', sub: 'reviewer · 独立把关', defaultWorktree: false },
  { role: 'architect', label: '架构', sub: 'architect · 方案设计', defaultWorktree: false },
];

const QUICK_SKILL_CHIPS: Array<{ name: string; label: string; hint: string; isNativeCmd?: boolean }> = [
  { name: 'boost', label: '/boost', hint: '反重力深度多视角推进', isNativeCmd: true },
  { name: 'swarm', label: '/swarm', hint: '反重力并行拆解子任务', isNativeCmd: true },
  { name: 'blast-radius', label: '/blast-radius', hint: '改动前实证影响面扫描' },
  { name: 'architect', label: '/architect', hint: '先契约草图与模块设计' },
  { name: 'thermos', label: '/thermos', hint: '双路安全与代码质量审查' },
  { name: 'interrogate', label: '/interrogate', hint: '对抗式深度审查取证' },
  { name: 'tdd', label: '/tdd', hint: '复现单测先行再修复' },
  { name: 'deslop', label: '/deslop', hint: '清理冗余代码与废话注释' },
];

function normalizeThoughtForDispatch(raw?: string | null): AcpThoughtLevel {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean === 'low' || clean === 'medium' || clean === 'high' || clean === 'xhigh') {
    return clean;
  }
  if (clean === 'max') return 'xhigh';
  return 'high';
}

function resolveCrewProfileForRole(
  role: CrewRole,
  settings: AppSettings | null,
  captain: CaptainMeta | null,
): {
  model: string;
  thoughtLevel: AcpThoughtLevel;
  mode: AcpMode;
  executionTarget: CrewExecutionTarget;
} {
  const globalDef = settings?.crewDefaults?.defaultProfile;
  const globalRole = settings?.crewDefaults?.roleProfiles?.[role];
  const capDef = captain?.crewOverrides?.defaultProfile;
  const capRole = captain?.crewOverrides?.roleProfiles?.[role];

  const model =
    capRole?.model ||
    capDef?.model ||
    globalRole?.model ||
    globalDef?.model ||
    settings?.defaultModel ||
    DEFAULT_CREW_MODEL;

  const thoughtLevel = normalizeThoughtForDispatch(
    capRole?.thoughtLevel ||
      capDef?.thoughtLevel ||
      globalRole?.thoughtLevel ||
      globalDef?.thoughtLevel ||
      settings?.defaultThoughtLevel,
  );

  const mode = (capRole?.mode ||
    capDef?.mode ||
    globalRole?.mode ||
    globalDef?.mode ||
    settings?.defaultMode ||
    'auto') as AcpMode;

  const rawTarget = (capRole?.executionTarget ||
    capDef?.executionTarget ||
    globalRole?.executionTarget ||
    globalDef?.executionTarget ||
    'local') as CrewExecutionTarget;

  const executionTarget: CrewExecutionTarget =
    rawTarget === 'remote_ssh' && !settings?.remoteSsh?.enabled ? 'local' : rawTarget;

  return { model, thoughtLevel, mode, executionTarget };
}

function resolveEffectiveDifficultyRouting(
  settings: AppSettings | null,
  captain: CaptainMeta | null,
): CrewDifficultyRouting {
  const raw =
    captain?.crewOverrides?.difficultyRouting ?? settings?.crewDefaults?.difficultyRouting;
  return {
    enabled: raw?.enabled ?? true,
    standard: raw?.standard,
    complex: raw?.complex?.model?.trim()
      ? raw.complex
      : { model: DEFAULT_COMPLEX_CREW_MODEL, thoughtLevel: DEFAULT_THOUGHT_LEVEL },
  };
}

function getLockedRoleModel(
  role: CrewRole,
  settings: AppSettings | null,
  captain: CaptainMeta | null,
): string {
  return (
    captain?.crewOverrides?.roleProfiles?.[role]?.model?.trim() ||
    settings?.crewDefaults?.roleProfiles?.[role]?.model?.trim() ||
    ''
  );
}

function resolveTierPreviewProfile(
  role: CrewRole,
  tier: CrewDifficultyTier | undefined,
  settings: AppSettings | null,
  captain: CaptainMeta | null,
  routing: CrewDifficultyRouting,
): { model: string; thoughtLevel: AcpThoughtLevel } {
  const base = resolveCrewProfileForRole(role, settings, captain);
  const locked = Boolean(getLockedRoleModel(role, settings, captain));
  if (!tier || !routing.enabled || locked) {
    return { model: base.model, thoughtLevel: base.thoughtLevel };
  }
  const capDef = captain?.crewOverrides?.defaultProfile;
  const globalDef = settings?.crewDefaults?.defaultProfile;
  if (tier === 'standard') {
    const model =
      routing.standard?.model?.trim() ||
      capDef?.model?.trim() ||
      globalDef?.model?.trim() ||
      DEFAULT_CREW_MODEL;
    const thoughtLevel = normalizeThoughtForDispatch(
      routing.standard?.thoughtLevel ||
        capDef?.thoughtLevel ||
        globalDef?.thoughtLevel ||
        DEFAULT_THOUGHT_LEVEL,
    );
    return { model, thoughtLevel };
  }
  const model = routing.complex?.model?.trim() || DEFAULT_COMPLEX_CREW_MODEL;
  const thoughtLevel = normalizeThoughtForDispatch(
    routing.complex?.thoughtLevel || DEFAULT_THOUGHT_LEVEL,
  );
  return { model, thoughtLevel };
}

const DispatchCrewModal: React.FC<{
  captain: CaptainMeta | null;
  defaultTaskId?: TaskId;
  jams: Jam[];
  tasks: CaptainTask[];
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  recentWorkspaces: WorkspaceOption[];
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
  onDispatched: (captainId: CaptainId, crewJamId: JamId) => void;
  onPendingConfirm: () => void;
}> = ({
  captain,
  defaultTaskId,
  jams,
  tasks,
  settings,
  models,
  recentWorkspaces,
  onBusyChange,
  onClose,
  onDispatched,
  onPendingConfirm,
}) => {
  const catalogModels = models.length > 0 ? models : ANTIGRAVITY_MODELS;
  const families = useMemo(
    () => resolveModelFamilies(undefined, catalogModels).families,
    [catalogModels],
  );

  const initialTask = defaultTaskId ? tasks.find((t) => t.id === defaultTaskId) : undefined;
  const initialWorkspace =
    captain?.defaultWorkspacePath ||
    recentWorkspaces.find((w) => w.isGit)?.path ||
    recentWorkspaces[0]?.path ||
    '';
  const initialProfile = resolveCrewProfileForRole('coder', settings, captain);
  const difficultyRouting = resolveEffectiveDifficultyRouting(settings, captain);
  const remoteSshEnabled = Boolean(settings?.remoteSsh?.enabled && settings?.remoteSsh?.host?.trim());

  const [role, setRole] = useState<CrewRole>('coder');
  const [selectedTier, setSelectedTier] = useState<CrewDifficultyTier | undefined>(undefined);
  const [title, setTitle] = useState(initialTask?.title ?? '');
  const [brief, setBrief] = useState(initialTask?.description ?? '');
  const [workspacePath, setWorkspacePath] = useState(initialWorkspace);
  const [useWorktree, setUseWorktree] = useState(initialProfile.executionTarget !== 'remote_ssh');
  const [taskId, setTaskId] = useState<TaskId>(defaultTaskId ?? '');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [model, setModel] = useState(initialProfile.model);
  const [thoughtLevel, setThoughtLevel] = useState<AcpThoughtLevel>(initialProfile.thoughtLevel);
  const [mode, setMode] = useState<AcpMode>(initialProfile.mode);
  const [executionTarget, setExecutionTarget] = useState<CrewExecutionTarget>(
    initialProfile.executionTarget,
  );
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);

  if (!captain) return null;

  const activeCrew = jams.filter(
    (j) =>
      j.role === 'crew' &&
      j.captainId === captain.jamId &&
      j.status !== 'archived' &&
      !j.settledAt,
  );
  const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'canceled');
  const lockedRoleModel = getLockedRoleModel(role, settings, captain);
  const isRoleLocked = Boolean(lockedRoleModel);

  const handleSelectRole = (nextRole: CrewRole) => {
    setRole(nextRole);
    const preset = CREW_ROLE_PRESETS.find((p) => p.role === nextRole);
    const prof = resolveCrewProfileForRole(nextRole, settings, captain);
    const nextLocked = Boolean(getLockedRoleModel(nextRole, settings, captain));
    const effectiveTier = nextLocked ? undefined : selectedTier;
    if (nextLocked && selectedTier !== undefined) {
      setSelectedTier(undefined);
    }
    const preview = resolveTierPreviewProfile(
      nextRole,
      effectiveTier,
      settings,
      captain,
      difficultyRouting,
    );
    setModel(preview.model);
    setThoughtLevel(preview.thoughtLevel);
    setMode(prof.mode);
    setExecutionTarget(prof.executionTarget);
    setUseWorktree(prof.executionTarget === 'remote_ssh' ? false : Boolean(preset?.defaultWorktree));
  };

  const handleSelectTier = (nextTier: CrewDifficultyTier | undefined) => {
    if (isRoleLocked) return;
    setSelectedTier(nextTier);
    const preview = resolveTierPreviewProfile(
      role,
      nextTier,
      settings,
      captain,
      difficultyRouting,
    );
    setModel(preview.model);
    setThoughtLevel(preview.thoughtLevel);
  };

  const toggleSkill = (name: string) => {
    setSelectedSkills((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name],
    );
  };

  const handlePickFolder = async () => {
    if (pickingFolder || busy) return;
    setPickingFolder(true);
    setError(null);
    try {
      const picked = await bridge.pickFolder(
        workspacePath.trim() || undefined,
        '选择船员执行目录',
      );
      if (picked) setWorkspacePath(picked);
    } catch (err) {
      setError(formatPickFolderError(err));
    } finally {
      setPickingFolder(false);
    }
  };

  const selectedNativeCmds = selectedSkills.filter((s) => s === 'boost' || s === 'swarm');

  const submit = async () => {
    if (busy) return;
    const rawBrief = brief.trim() || title.trim();
    if (!rawBrief) {
      setError('请填写任务简报或标题');
      return;
    }

    // If native Antigravity slash commands (/boost, /swarm) were picked, ensure prefix visibility when not already present
    const missingPrefixes = selectedNativeCmds
      .filter((cmd) => !new RegExp(`(^|\\s)/${cmd}(\\s|$)`, 'i').test(rawBrief))
      .map((cmd) => `/${cmd}`);
    const finalBrief =
      missingPrefixes.length > 0 ? `${missingPrefixes.join(' ')} ${rawBrief}` : rawBrief;

    setBusy(true);
    setError(null);
    try {
      const res = await bridge.dispatchCrew({
        captainId: captain.jamId,
        title: title.trim() || undefined,
        brief: finalBrief,
        workspacePath: workspacePath.trim() || undefined,
        useWorktree: executionTarget === 'remote_ssh' ? false : useWorktree,
        taskId: taskId || undefined,
        role,
        ...(selectedTier && !isRoleLocked
          ? { tier: selectedTier }
          : { model, thoughtLevel }),
        mode,
        executionTarget,
        skills: selectedSkills.length > 0 ? selectedSkills : undefined,
      });
      if (res.pendingConfirm) {
        onPendingConfirm();
        return;
      }
      if (res.jam) {
        onDispatched(captain.jamId, res.jam.id);
      } else {
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          void submit();
        }
      }}
    >
      <div className="modal-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <CaptainAvatar avatar={captain.avatar} name={captain.alias} size={22} />
          <span>{captain.alias} · 派发船员</span>
        </span>
        <button type="button" className="icon-btn sm" disabled={busy} onClick={onClose}>
          <IconClose size={13} />
        </button>
      </div>

      {/* 4 枚船员角色预设胶囊 */}
      <div className="form-label">
        <span>船员角色预设（自动联动 Worktree 与分档模型）</span>
        <div className="capy-role-presets">
          {CREW_ROLE_PRESETS.map((item) => {
            const active = role === item.role;
            return (
              <button
                key={item.role}
                type="button"
                className={`capy-role-pill ${active ? 'active' : ''}`}
                onClick={() => handleSelectRole(item.role)}
              >
                <span className="capy-role-pill-name">{item.label}</span>
                <span className="capy-role-pill-sub">{item.sub}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 难度分档选择（未锁定角色且启用分档时可选） */}
      {difficultyRouting.enabled && (
        <div className="form-label">
          <span>任务难度分档（智能选模 · 平衡质量与额度）</span>
          {isRoleLocked ? (
            <div
              style={{
                fontSize: 11.5,
                color: 'var(--fg-secondary)',
                padding: '6px 9px',
                borderRadius: 8,
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border-secondary)',
                lineHeight: 1.45,
              }}
            >
              当前角色已固定模型（{splitModelId(lockedRoleModel, families).family.displayName}），已自动忽略难度分档。
            </div>
          ) : (
            <div className="capy-tier-pills">
              {(() => {
                const stdPreview = resolveTierPreviewProfile(
                  role,
                  'standard',
                  settings,
                  captain,
                  difficultyRouting,
                );
                const cpxPreview = resolveTierPreviewProfile(
                  role,
                  'complex',
                  settings,
                  captain,
                  difficultyRouting,
                );
                const stdLabel = splitModelId(stdPreview.model, families).family.displayName;
                const cpxLabel = splitModelId(cpxPreview.model, families).family.displayName;
                const options: Array<{
                  tier: CrewDifficultyTier | undefined;
                  name: string;
                  sub: string;
                  title: string;
                }> = [
                  {
                    tier: undefined,
                    name: '跟随角色/默认',
                    sub: '按默认规则选模',
                    title: '不显式指定分档，沿用角色或船员默认配置',
                  },
                  {
                    tier: 'standard',
                    name: CREW_TIER_META.standard.label,
                    sub: stdLabel,
                    title: CREW_TIER_META.standard.desc,
                  },
                  {
                    tier: 'complex',
                    name: CREW_TIER_META.complex.label,
                    sub: cpxLabel,
                    title: CREW_TIER_META.complex.desc,
                  },
                ];
                return options.map((opt) => {
                  const active = selectedTier === opt.tier;
                  return (
                    <button
                      key={opt.tier ?? 'auto'}
                      type="button"
                      className={`capy-tier-pill ${opt.tier === 'complex' ? 'is-complex' : ''} ${active ? 'active' : ''}`}
                      title={opt.title}
                      onClick={() => handleSelectTier(opt.tier)}
                    >
                      <span className="capy-role-pill-name">{opt.name}</span>
                      <span className="capy-role-pill-sub">{opt.sub}</span>
                    </button>
                  );
                });
              })()}
            </div>
          )}
        </div>
      )}

      <label className="form-label">
        <span>任务标题</span>
        <input
          className="field-input"
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="例如：修复流式思考折叠与补充单测"
        />
      </label>

      <label className="form-label">
        <span>任务简报（船员启动指令）</span>
        <textarea
          className="field-textarea"
          rows={3}
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          placeholder="明确改动范围、约束与完成标准；船员会自动读取船长的 CREW.md"
        />
      </label>

      {/* 附加指令 / Poteto 技能快捷多选胶囊 */}
      <div className="form-label">
        <span>附加指令 / Poteto 技能（可多选）</span>
        <div className="capy-skill-chips">
          {QUICK_SKILL_CHIPS.map((chip) => {
            const active = selectedSkills.includes(chip.name);
            return (
              <button
                key={chip.name}
                type="button"
                className={`capy-skill-chip ${active ? 'active' : ''}`}
                title={chip.hint}
                onClick={() => toggleSkill(chip.name)}
              >
                <span>{chip.label}</span>
              </button>
            );
          })}
        </div>
        {selectedSkills.length > 0 && (
          <div style={{ fontSize: 11, color: 'var(--fg-tertiary)', lineHeight: 1.4 }}>
            已选 {selectedSkills.map((s) => `/${s}`).join(' · ')}
            {selectedNativeCmds.length > 0
              ? `（反重力指令 ${selectedNativeCmds.map((s) => `/${s}`).join(' ')} 将作为指令前缀激活并同步传入 skills[]）`
              : '（将通过 skills[] 注入船员任务上下文）'}
          </div>
        )}
      </div>

      {/* 执行位置选择 */}
      <div className="form-label">
        <span>执行位置</span>
        <div className="capy-exec-target-row">
          <button
            type="button"
            className={`capy-exec-target-btn ${executionTarget === 'local' ? 'active' : ''}`}
            onClick={() => setExecutionTarget('local')}
          >
            <span className="capy-role-pill-name">本机独立</span>
            <span className="capy-role-pill-sub">全速隔离并发</span>
          </button>
          <button
            type="button"
            className={`capy-exec-target-btn ${executionTarget === 'lightweight' ? 'active' : ''}`}
            onClick={() => setExecutionTarget('lightweight')}
          >
            <span className="capy-role-pill-name">轻量省内存</span>
            <span className="capy-role-pill-sub">空闲 60s 自动休眠</span>
          </button>
          <button
            type="button"
            className={`capy-exec-target-btn ${executionTarget === 'remote_ssh' ? 'active' : ''}`}
            disabled={!remoteSshEnabled}
            title={
              remoteSshEnabled
                ? `远端节点：${settings?.remoteSsh?.label || settings?.remoteSsh?.host}`
                : '尚未启用云端 SSH 节点，请前往设置页「云端 / 远程船员节点」开启并测试连接'
            }
            onClick={() => {
              setExecutionTarget('remote_ssh');
              setUseWorktree(false);
            }}
          >
            <span className="capy-role-pill-name" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <IconCloud size={11} />
              <span>云端 SSH</span>
            </span>
            <span className="capy-role-pill-sub">
              {remoteSshEnabled
                ? settings?.remoteSsh?.label || settings?.remoteSsh?.host
                : '未启用 · 去设置开启'}
            </span>
          </button>
        </div>
      </div>

      {/* 目标目录 */}
      <div className="form-label">
        <span>目标工作目录</span>
        <div className="input-with-picker">
          <input
            className="field-input"
            value={workspacePath}
            onChange={(e) => setWorkspacePath(e.target.value)}
            placeholder="留空则沿用船长目录或 Drive"
          />
          <button
            type="button"
            className="btn-pick-folder"
            disabled={busy || pickingFolder}
            onClick={() => void handlePickFolder()}
          >
            <IconFolder size={13} />
            <span>{pickingFolder ? '选择中…' : '浏览…'}</span>
          </button>
        </div>
        {recentWorkspaces.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 4 }}>
            {recentWorkspaces.slice(0, 4).map((ws) => {
              const active = workspacePath.trim().toLowerCase() === ws.path.toLowerCase();
              return (
                <button
                  key={ws.path}
                  type="button"
                  className={`btn sm ${active ? 'primary' : ''}`}
                  style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                  onClick={() => setWorkspacePath(ws.path)}
                  title={ws.path}
                >
                  {ws.isGit ? <IconBranch size={10} /> : <IconFolder size={10} />}
                  <span>{ws.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 可选关联任务单 */}
      {openTasks.length > 0 && (
        <label className="form-label">
          <span>关联任务单（可选）</span>
          <select
            className="field-select"
            value={taskId}
            onChange={(e) => {
              const pickedId = e.target.value;
              setTaskId(pickedId);
              const t = openTasks.find((x) => x.id === pickedId);
              if (t && !title.trim()) setTitle(t.title);
              if (t && !brief.trim() && t.description) setBrief(t.description);
            }}
          >
            <option value="">不关联任务单</option>
            {openTasks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.code} · {t.title}
              </option>
            ))}
          </select>
        </label>
      )}

      {/* 隔离 Worktree 开关 */}
      <label
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          fontSize: 12.5,
          cursor: executionTarget === 'remote_ssh' ? 'not-allowed' : 'pointer',
          opacity: executionTarget === 'remote_ssh' ? 0.6 : 1,
          padding: '6px 8px',
          borderRadius: 8,
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-secondary)',
        }}
      >
        <input
          type="checkbox"
          checked={executionTarget === 'remote_ssh' ? false : useWorktree}
          disabled={executionTarget === 'remote_ssh'}
          onChange={(e) => setUseWorktree(e.target.checked)}
        />
        <span>
          {executionTarget === 'remote_ssh'
            ? '云端 SSH 节点直接在远端工作目录执行，不创建本地 Git Worktree'
            : '开启独立 Git Worktree 隔离（编码推荐，完工后可审查 Diff 并按 Squash / Merge 合并）'}
        </span>
      </label>

      {/* 可折叠模型、思考强度与权限覆盖 */}
      {(() => {
        const selectedSplit = splitModelId(model, families);
        const isSelectedCustom = Boolean(
          selectedSplit.family.isCustom || isCustomModelId(model),
        );
        const summaryModelLabel = isSelectedCustom
          ? `${selectedSplit.family.displayName} (Pi)`
          : model;
        const summaryThoughtLabel =
          isSelectedCustom && !selectedSplit.family.supportsThinking
            ? '不区分思考档位'
            : thoughtLevel;
        return (
          <div>
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: '0 4px', height: 24, fontSize: 12, color: 'var(--fg-secondary)' }}
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              {advancedOpen ? <IconChevDown size={12} /> : <IconChevRight size={12} />}
              <span>
                模型与权限覆盖（当前：
                {selectedTier && !isRoleLocked ? `${CREW_TIER_META[selectedTier].label} · ` : ''}
                {summaryModelLabel} · {summaryThoughtLabel} · {mode}）
              </span>
            </button>
            {advancedOpen && (
              <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <ModelFamilyEffortSelect
                  label="指定模型与思考强度"
                  value={model}
                  thoughtLevel={thoughtLevel}
                  families={families}
                  onChange={(nextModel, effort) => {
                    setSelectedTier(undefined);
                    setModel(nextModel);
                    setThoughtLevel(effort === 'max' ? 'xhigh' : effort);
                  }}
                />
                <label className="form-label">
                  <span>ACP 权限模式</span>
                  <select
                    className="field-select"
                    value={mode}
                    onChange={(e) => setMode(e.target.value as AcpMode)}
                  >
                    <option value="auto">全自动 (auto · 推荐)</option>
                    <option value="accept-edits">自动编辑 (accept-edits)</option>
                    <option value="default">默认询问 (default)</option>
                    <option value="plan">规划只读 (plan)</option>
                  </select>
                </label>
              </div>
            )}
          </div>
        );
      })()}

      {activeCrew.length > 0 && (
        <div style={{ fontSize: 11.5, color: 'var(--fg-tertiary)' }}>
          当前已有 {activeCrew.length} 名活跃船员（并发上限 {settings?.maxConcurrentCrew ?? 3}）
        </div>
      )}

      {error && <div className="error-banner">{error}</div>}

      <div className="modal-footer">
        <span style={{ fontSize: 11.5, color: 'var(--fg-tertiary)', marginRight: 'auto' }}>
          Esc 关闭 · {formatShortcut('Enter')} 派发
        </span>
        <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button
          type="submit"
          className="btn primary"
          disabled={busy || (!title.trim() && !brief.trim())}
        >
          {busy ? '派发中…' : '派发船员'}
        </button>
      </div>
    </form>
  );
};

/* ==========================================================================
   3. Worktree 合并策略弹窗（独立审查门禁 + Squash vs Merge + 冲突 Rebase）
   ========================================================================== */

const MergeWorktreeModal: React.FC<{
  worktree: WorktreeRecord;
  crewJam: Jam;
  captain: CaptainMeta | null;
  settings: AppSettings | null;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
  onMerged: (msg: string) => void;
  onRebased: (captainId: CaptainId, crewJamId: JamId, msg: string) => void;
  onOpenReviewCrew: (captainId: CaptainId, crewJamId: JamId, msg?: string) => void;
}> = ({
  worktree,
  crewJam,
  captain,
  settings,
  onBusyChange,
  onClose,
  onMerged,
  onRebased,
  onOpenReviewCrew,
}) => {
  const [strategy, setStrategy] = useState<MergeStrategy>('squash');
  const [commitMessage, setCommitMessage] = useState(
    `${crewJam.code}: ${crewJam.title || worktree.branch}`,
  );
  const [archiveCrew, setArchiveCrew] = useState(true);
  const [busy, setBusy] = useState(false);
  const [rebasing, setRebasing] = useState(false);
  const [dispatchingReview, setDispatchingReview] = useState<WorktreeReviewKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflicted, setConflicted] = useState(false);
  const [conflictFiles, setConflictFiles] = useState<string[]>([]);
  const [reviewBlocked, setReviewBlocked] = useState(false);
  const [forceBypassReview, setForceBypassReview] = useState(false);

  const reviewStatus = worktree.reviewStatus ?? 'none';
  const reviewGateMode =
    captain?.workflowPolicy?.reviewGateMode ?? settings?.workflowPolicy?.reviewGateMode ?? 'recommend';
  const capId = crewJam.captainId || worktree.captainId || '';

  useEffect(() => {
    onBusyChange(busy || rebasing || dispatchingReview !== null);
  }, [busy, rebasing, dispatchingReview, onBusyChange]);

  const handleDispatchReview = async (kind: WorktreeReviewKind) => {
    if (busy || rebasing || dispatchingReview) return;
    setDispatchingReview(kind);
    setError(null);
    try {
      const res = await bridge.reviewWorktree({
        worktreeId: worktree.id,
        reviewKind: kind,
      });
      const targetCap = res.jam.captainId || capId;
      onOpenReviewCrew(
        targetCap,
        res.jam.id,
        `已派独立审查船员 ${res.jam.code} 执行 /${kind}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDispatchingReview(null);
    }
  };

  const executeMerge = async () => {
    if (busy || rebasing || dispatchingReview) return;
    setBusy(true);
    setError(null);
    setConflicted(false);
    setConflictFiles([]);
    try {
      const res = await bridge.mergeWorktree({
        worktreeId: worktree.id,
        strategy,
        commitMessage: commitMessage.trim() || undefined,
        archiveCrew,
        ...(forceBypassReview ? { forceBypassReview: true } : {}),
      });
      if (res.reviewBlocked) {
        setReviewBlocked(true);
        setError(
          res.error ||
            res.message ||
            '严格审查门禁已启用：请先完成独立审查，或在下方勾选确认后强行绕过合并。',
        );
        return;
      }
      const files = extractConflictFiles(res.conflictFiles);
      if (res.conflicted || files.length > 0) {
        setConflicted(true);
        setConflictFiles(files);
        setError(
          res.error ||
            res.message ||
            '合并存在冲突，建议直接派回船员自动 Rebase 解决，或手动打开 Worktree 目录处理。',
        );
        return;
      }
      if (!res.merged) {
        setError(res.error || res.message || '合并未完成，请检查仓库状态。');
        return;
      }
      const sha = (res.commitSha || res.commitHash || '').slice(0, 7) || 'ok';
      const taskNote = res.completedTask ? `，并已自动完结任务 ${res.completedTask.code}` : '';
      onMerged(
        `已通过 ${strategy === 'squash' ? 'Squash' : 'Merge --no-ff'} 合并 (${sha})${taskNote}`,
      );
    } catch (err) {
      const errRec = err as {
        code?: string;
        message?: string;
        data?: { conflictFiles?: unknown; detail?: string };
      } | null;
      const errFiles = extractConflictFiles(errRec?.data?.conflictFiles);
      if (errFiles.length > 0 || errRec?.code === 'CONFLICT') {
        setConflicted(true);
        setConflictFiles(errFiles);
        setError(
          (err instanceof Error && err.message) ||
            errRec?.data?.detail ||
            '合并存在冲突，建议直接派回船员自动 Rebase 解决，或手动打开 Worktree 目录处理。',
        );
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDispatchRebase = async () => {
    if (busy || rebasing || dispatchingReview) return;
    setRebasing(true);
    setError(null);
    try {
      await bridge.rebaseWorktree({
        worktreeId: worktree.id,
        conflictFiles: conflictFiles.length > 0 ? conflictFiles : undefined,
      });
      onRebased(
        capId,
        crewJam.id,
        `已派回船员 ${crewJam.code} 自动 Rebase 并解决 ${conflictFiles.length || '合并'} 处冲突`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRebasing(false);
    }
  };

  const anyBusy = busy || rebasing || dispatchingReview !== null;

  return (
    <form
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
      onSubmit={(e) => {
        e.preventDefault();
        void executeMerge();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          void executeMerge();
        }
      }}
    >
      <div className="modal-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          <IconBranch size={15} />
          <span>合并 Worktree 变更</span>
        </span>
        <button type="button" className="icon-btn sm" disabled={anyBusy} onClick={onClose}>
          <IconClose size={13} />
        </button>
      </div>

      {/* 独立审查门禁状态卡 */}
      <div className={`capy-review-gate-card is-${reviewStatus}`}>
        <div className="capy-review-gate-head">
          <span className={`capy-review-badge-${reviewStatus}`}>
            <IconShield size={11.5} />
            <span>
              {reviewStatus === 'passed'
                ? '独立审查已通过'
                : reviewStatus === 'running'
                  ? '独立审查进行中'
                  : reviewStatus === 'issues'
                    ? '独立审查发现待处理问题'
                    : '尚未执行独立审查'}
            </span>
          </span>
          {reviewGateMode === 'strict' && reviewStatus !== 'passed' && (
            <span className="badge danger">严格门禁生效中</span>
          )}
          {worktree.reviewCrewId && capId && (
            <button
              type="button"
              className="btn sm"
              style={{ marginLeft: 'auto', height: 23, fontSize: 11 }}
              disabled={anyBusy}
              onClick={() => onOpenReviewCrew(capId, worktree.reviewCrewId!)}
            >
              查看审查船员
            </button>
          )}
        </div>

        {worktree.reviewSummary && (
          <div className="capy-review-gate-summary">{worktree.reviewSummary}</div>
        )}

        {reviewStatus === 'none' && (
          <div className="capy-review-gate-summary">
            建议在合并前派出独立审查船员检查安全边界、潜在 Bug 与代码整洁度。
          </div>
        )}

        {(reviewStatus === 'none' || reviewStatus === 'issues') && (
          <div className="capy-review-gate-actions">
            <button
              type="button"
              className="btn sm primary"
              disabled={anyBusy}
              onClick={() => void handleDispatchReview('thermos')}
            >
              <IconSparkles size={11.5} />
              <span>
                {dispatchingReview === 'thermos' ? '派发中…' : '先派 /thermos 独立审查'}
              </span>
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={anyBusy}
              onClick={() => void handleDispatchReview('interrogate')}
            >
              <span>
                {dispatchingReview === 'interrogate' ? '派发中…' : '/interrogate 对抗审查'}
              </span>
            </button>
          </div>
        )}
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexWrap: 'wrap',
          fontSize: 12,
          padding: '8px 10px',
          borderRadius: 9,
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-secondary)',
        }}
      >
        <span className="badge primary" style={{ fontFamily: 'var(--font-code)' }}>
          {worktree.branch}
        </span>
        <span style={{ color: 'var(--fg-tertiary)' }}>→</span>
        <span className="badge" style={{ fontFamily: 'var(--font-code)' }}>
          {worktree.baseBranch || '当前主分支'}
        </span>
      </div>

      <div className="form-label">
        <span>选择合并策略</span>
        <div className="merge-strategy-grid">
          <button
            type="button"
            className={`merge-strategy-card acp-mode-card ${strategy === 'squash' ? 'active' : ''}`}
            onClick={() => setStrategy('squash')}
          >
            <span className="acp-mode-card-title">Squash 压缩合并（推荐）</span>
            <span className="acp-mode-card-desc">
              将船员全部改动压缩为一条整洁提交，保持主干历史线性清晰
            </span>
          </button>
          <button
            type="button"
            className={`merge-strategy-card acp-mode-card ${strategy === 'merge' ? 'active' : ''}`}
            onClick={() => setStrategy('merge')}
          >
            <span className="acp-mode-card-title">Merge (--no-ff)</span>
            <span className="acp-mode-card-desc">
              生成标准合并提交并保留分支内完整提交记录
            </span>
          </button>
        </div>
      </div>

      <label className="form-label">
        <span>提交信息（Commit Message）</span>
        <input
          className="field-input"
          value={commitMessage}
          onChange={(e) => setCommitMessage(e.target.value)}
          placeholder="输入合并提交说明…"
        />
      </label>

      <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, cursor: 'pointer' }}>
        <input
          type="checkbox"
          checked={archiveCrew}
          onChange={(e) => setArchiveCrew(e.target.checked)}
        />
        <span>合并成功后自动归档该船员并回收 Worktree</span>
      </label>

      {/* Strict review gate bypass secondary confirmation */}
      {reviewBlocked && (
        <div className="capy-review-bypass-box" role="alert">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, color: 'var(--danger)' }}>
            <IconAlertTriangle size={14} />
            <span>严格审查门禁拦截：该 Worktree 尚未通过独立审查</span>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={forceBypassReview}
              onChange={(e) => setForceBypassReview(e.target.checked)}
            />
            <span>我已知晓风险，强行绕过门禁合并</span>
          </label>
        </div>
      )}

      {/* Conflict Files Card + One-Click Crew Rebase Action */}
      {(conflicted || conflictFiles.length > 0) && (
        <div className="capy-conflict-card" role="alert">
          <div className="capy-conflict-head">
            <IconAlertTriangle size={14} />
            <span>
              合并冲突
              {conflictFiles.length > 0 ? `（共 ${conflictFiles.length} 个文件）` : ''}
            </span>
          </div>
          {conflictFiles.length > 0 && (
            <div className="capy-conflict-files">
              {conflictFiles.map((f) => (
                <div key={f} className="capy-conflict-file-row">
                  • {f}
                </div>
              ))}
            </div>
          )}
          <div className="capy-conflict-actions">
            <button
              type="button"
              className="btn sm primary"
              disabled={anyBusy}
              onClick={() => void handleDispatchRebase()}
            >
              <IconRefresh size={12} />
              <span>{rebasing ? '正在派回船员…' : '派回船员自动 Rebase'}</span>
            </button>
            {worktree.wtPath && (
              <button
                type="button"
                className="btn sm"
                disabled={anyBusy}
                onClick={() => void bridge.showInFolder(worktree.wtPath)}
              >
                <IconExternalLink size={12} />
                <span>打开 Worktree 目录</span>
              </button>
            )}
          </div>
        </div>
      )}

      {error && <div className="error-banner">{error}</div>}

      <div className="modal-footer">
        <span style={{ fontSize: 11.5, color: 'var(--fg-tertiary)', marginRight: 'auto' }}>
          Esc 关闭 · {formatShortcut('Enter')} 合并
        </span>
        <button type="button" className="btn ghost" disabled={anyBusy} onClick={onClose}>
          取消
        </button>
        <button
          type="submit"
          className={`btn ${reviewBlocked && forceBypassReview ? 'danger' : 'primary'}`}
          disabled={anyBusy || (reviewBlocked && !forceBypassReview)}
        >
          <IconCheck size={13} />
          <span>
            {busy ? '合并中…' : reviewBlocked && forceBypassReview ? '强行合并' : '确认合并'}
          </span>
        </button>
      </div>
    </form>
  );
};

/* ==========================================================================
   4. 脏工作树归档二次确认弹窗
   ========================================================================== */

const ConfirmDirtyArchiveModal: React.FC<{
  crewJam: Jam;
  worktree?: WorktreeRecord | null;
  dirty: DirtyStatus;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
  onArchived: () => void;
}> = ({ crewJam, worktree, dirty, onBusyChange, onClose, onArchived }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);

  const forceArchive = async () => {
    setBusy(true);
    setError(null);
    try {
      await bridge.archiveCrew(crewJam.id, { force: true, discardWorktree: Boolean(worktree) });
      onArchived();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="modal-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, color: 'var(--warning)' }}>
          <IconAlertTriangle size={15} />
          <span>检测到未提交代码变更</span>
        </span>
        <button type="button" className="icon-btn sm" disabled={busy} onClick={onClose}>
          <IconClose size={13} />
        </button>
      </div>

      <div style={{ fontSize: 13, color: 'var(--fg-secondary)', lineHeight: 1.55 }}>
        船员 <strong>{crewJam.code}</strong>
        {worktree ? `（分支 ${worktree.branch}）` : ''} 仍有{' '}
        <strong>{dirty.total}</strong> 处未提交改动（已修改 {dirty.modified} · 未跟踪{' '}
        {dirty.untracked}）。建议先审查 Diff 并合并，或确认强制归档。
      </div>

      {dirty.files.length > 0 && (
        <div
          className="dirty-warning-box"
          style={{
            maxHeight: 150,
            overflowY: 'auto',
            fontFamily: 'var(--font-code)',
            fontSize: 11.5,
          }}
        >
          {dirty.files.slice(0, 30).map((f) => (
            <div key={f}>{f}</div>
          ))}
          {dirty.files.length > 30 && (
            <div style={{ color: 'var(--fg-tertiary)' }}>… 及另外 {dirty.files.length - 30} 个文件</div>
          )}
        </div>
      )}

      {error && <div className="error-banner">{error}</div>}

      <div className="modal-footer">
        <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>
          返回检查
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={busy}
          onClick={() => void forceArchive()}
        >
          {busy ? '归档中…' : '强制归档'}
        </button>
      </div>
    </>
  );
};

/* ==========================================================================
   5. 快捷键速查弹窗（对应原生 toggle-shortcuts & DOM Ctrl+/）
   ========================================================================== */

const ShortcutsHelpModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const rows: Array<[string, string]> = [
    [formatShortcut('K'), '打开 / 关闭全局命令面板'],
    [formatShortcut('N'), '新建船长'],
    [formatShortcut('B'), '收起 / 展开左侧栏'],
    [formatShortcut(','), '打开设置'],
    [formatShortcut('/'), '打开 / 关闭快捷键指南'],
    [`${formatAltShortcut('1')} / Esc`, '快捷批准 / 拒绝当前聚焦审批卡'],
    ['Enter / Shift + Enter', 'Enter 排队待发 / Shift+Enter 换行'],
    [formatShortcut('S'), '在 Drive 编辑器中保存文档'],
  ];

  return (
    <>
      <div className="modal-header">
        <span>快捷键指南</span>
        <button type="button" className="icon-btn sm" onClick={onClose}>
          <IconClose size={13} />
        </button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {rows.map(([keys, desc]) => (
          <div
            key={keys}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: '6px 8px',
              borderRadius: 8,
              background: 'var(--bg-secondary)',
              fontSize: 12.5,
            }}
          >
            <span style={{ color: 'var(--fg-secondary)' }}>{desc}</span>
            <kbd className="cmd-palette-kbd">{keys}</kbd>
          </div>
        ))}
      </div>
      <div className="modal-footer">
        <button type="button" className="btn primary" onClick={onClose}>
          知道了
        </button>
      </div>
    </>
  );
};
