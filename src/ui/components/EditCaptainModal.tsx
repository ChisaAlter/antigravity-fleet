import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AVATAR_PRESETS,
  CAPTAIN_ALIAS_MAX_LEN,
  type AppSettings,
  type CaptainMeta,
  type Jam,
  type RpcParams,
  type WorkspaceOption,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { formatShortcut } from '../platform';
import { formatPickFolderError } from '../utils/paths';
import { AvatarStudio, type AvatarStudioHandle } from './AvatarStudio';
import { ModalDialog } from './ModalDialog';
import {
  PermissionModeRadioGroup,
  resolveEffectiveAcpMode,
} from './chat/PermissionModePicker';
import {
  CaptainAvatar,
  IconCheck,
  IconClose,
  IconFolder,
} from './Icons';

interface EditCaptainFormProps {
  captain: CaptainMeta;
  captainJam?: Jam | null;
  settings?: AppSettings | null;
  recentWorkspaces?: WorkspaceOption[];
  onBusyChange?: (busy: boolean) => void;
  onClose: () => void;
  onUpdated?: (captain: CaptainMeta) => void;
}

export interface EditCaptainModalProps {
  /** Captain record to edit. When null/undefined or `open === false`, renders nothing. */
  captain: CaptainMeta | null | undefined;
  /** Captain primary Jam record (for permission mode display/update). */
  captainJam?: Jam | null;
  /** Current global settings (fallback for permission mode). */
  settings?: AppSettings | null;
  /** Controls visibility when mounted persistently (defaults to `true`). */
  open?: boolean;
  /** Optional recent workspace options for one-click switching. */
  recentWorkspaces?: WorkspaceOption[];
  /** Optional existing group tags across captains for quick selection. */
  existingGroupTags?: string[];
  /** Called when user cancels or presses Escape / clicks backdrop. */
  onClose: () => void;
  /** Called after `bridge.updateCaptain` persists changes. */
  onUpdated?: (captain: CaptainMeta) => void;
}

export interface CaptainIdentityFieldsProps {
  alias: string;
  onAliasChange: (next: string) => void;
  aliasPlaceholder: string;
  showAliasCounter?: boolean;
  cleanAliasLength?: number;
  avatar: string;
  onAvatarChange: (next: string) => void;
  accentColor: string;
  onAccentColorChange: (next: string) => void;
  avatarLabel: string;
  avatarMode: 'compact' | 'full';
  avatarCaptainName: string;
  captainId?: string;
  avatarStudioRef: React.RefObject<AvatarStudioHandle | null>;
  onAvatarUploadingChange: (uploading: boolean) => void;
  description: string;
  onDescriptionChange: (next: string) => void;
  descriptionLabel: string;
  descriptionPlaceholder: string;
  descriptionDisabled?: boolean;
  busy: boolean;
}

export const CaptainIdentityFields: React.FC<CaptainIdentityFieldsProps> = ({
  alias,
  onAliasChange,
  aliasPlaceholder,
  showAliasCounter = false,
  cleanAliasLength = 0,
  avatar,
  onAvatarChange,
  accentColor,
  onAccentColorChange,
  avatarLabel,
  avatarMode,
  avatarCaptainName,
  captainId,
  avatarStudioRef,
  onAvatarUploadingChange,
  description,
  onDescriptionChange,
  descriptionLabel,
  descriptionPlaceholder,
  descriptionDisabled = false,
  busy,
}) => (
  <>
    <label className="form-label">
      {showAliasCounter ? (
        <span className="edit-captain-label-row">
          <span>船长名称</span>
          <span
            className={`edit-captain-char-count ${
              cleanAliasLength > CAPTAIN_ALIAS_MAX_LEN ? 'is-over' : ''
            }`}
          >
            {cleanAliasLength} / {CAPTAIN_ALIAS_MAX_LEN}
          </span>
        </span>
      ) : (
        <span>船长名称</span>
      )}
      <input
        className="field-input"
        autoFocus
        maxLength={CAPTAIN_ALIAS_MAX_LEN}
        value={alias}
        disabled={busy}
        onChange={(e) => onAliasChange(e.target.value)}
        placeholder={aliasPlaceholder}
      />
    </label>

    <div className="form-label">
      <span>{avatarLabel}</span>
      <AvatarStudio
        ref={avatarStudioRef}
        avatar={avatar}
        accentColor={accentColor}
        captainName={avatarCaptainName}
        captainId={captainId}
        mode={avatarMode}
        disabled={busy}
        onAvatarChange={onAvatarChange}
        onAccentColorChange={onAccentColorChange}
        onUploadingChange={onAvatarUploadingChange}
      />
    </div>

    <label className="form-label">
      <span>{descriptionLabel}</span>
      <textarea
        className="field-textarea"
        rows={2}
        value={description}
        disabled={descriptionDisabled}
        onChange={(e) => onDescriptionChange(e.target.value)}
        placeholder={descriptionPlaceholder}
      />
    </label>
  </>
);

export interface CaptainWorkspaceFieldProps {
  label: string;
  placeholder: string;
  workspacePath: string;
  onWorkspacePathChange: (next: string) => void;
  onSelectRecentWorkspace?: (ws: WorkspaceOption, active: boolean) => void;
  recentWorkspaces: WorkspaceOption[];
  recentChipsClassName?: string;
  recentChipTitleMode?: 'path' | 'toggle';
  allowClear?: boolean;
  hintText?: string | null;
  inputDisabled?: boolean;
  disabled: boolean;
  pickingFolder: boolean;
  onPickFolder: () => void;
}

export const CaptainWorkspaceField: React.FC<CaptainWorkspaceFieldProps> = ({
  label,
  placeholder,
  workspacePath,
  onWorkspacePathChange,
  onSelectRecentWorkspace,
  recentWorkspaces,
  recentChipsClassName,
  recentChipTitleMode = 'path',
  allowClear = false,
  hintText = null,
  inputDisabled = false,
  disabled,
  pickingFolder,
  onPickFolder,
}) => (
  <div className="form-label">
    <span>{label}</span>
    <div className="input-with-picker">
      <input
        className="field-input"
        value={workspacePath}
        disabled={inputDisabled}
        onChange={(e) => onWorkspacePathChange(e.target.value)}
        placeholder={placeholder}
      />
      {allowClear && workspacePath.trim() && (
        <button
          type="button"
          className="icon-btn sm"
          title="解绑工作目录"
          aria-label="解绑工作目录"
          disabled={disabled}
          onClick={() => onWorkspacePathChange('')}
        >
          <IconClose size={12} />
        </button>
      )}
      <button
        type="button"
        className="btn-pick-folder"
        disabled={disabled || pickingFolder}
        onClick={onPickFolder}
      >
        <IconFolder size={13} />
        <span>{pickingFolder ? '选择中…' : '选择目录…'}</span>
      </button>
    </div>
    {hintText && <div className="edit-captain-ws-hint">{hintText}</div>}
    {recentWorkspaces.length > 0 && (
      <div
        className={recentChipsClassName}
        style={
          recentChipsClassName
            ? undefined
            : { display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 4 }
        }
      >
        {recentWorkspaces.slice(0, 5).map((ws) => {
          const active = workspacePath.trim().toLowerCase() === ws.path.toLowerCase();
          return (
            <button
              key={ws.path}
              type="button"
              disabled={inputDisabled}
              className={`btn sm ${active ? 'primary' : ''}`}
              style={{ height: 22, padding: '0 8px', fontSize: 11 }}
              title={
                recentChipTitleMode === 'toggle' && active
                  ? '点击取消选中此目录'
                  : ws.path
              }
              onClick={() => {
                if (onSelectRecentWorkspace) {
                  onSelectRecentWorkspace(ws, active);
                } else {
                  onWorkspacePathChange(active ? '' : ws.path);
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
);

const EditCaptainForm: React.FC<EditCaptainFormProps> = ({
  captain,
  captainJam,
  settings,
  recentWorkspaces = [],
  onBusyChange,
  onClose,
  onUpdated,
}) => {
  const initialWs = (captain.defaultWorkspacePath ?? '').trim();
  const initialMode = resolveEffectiveAcpMode(captainJam, settings);

  const [alias, setAlias] = useState(() => captain.alias ?? '');
  const [avatar, setAvatar] = useState(() => captain.avatar || AVATAR_PRESETS[0].id);
  const [accentColor, setAccentColor] = useState(() => (captain.accentColor ?? '').trim());
  const [description, setDescription] = useState(() => captain.description ?? '');
  const [workspacePath, setWorkspacePath] = useState(() => captain.defaultWorkspacePath ?? '');
  const [acpMode, setAcpMode] = useState(() => initialMode);

  const [pickingFolder, setPickingFolder] = useState(false);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const avatarStudioRef = useRef<AvatarStudioHandle | null>(null);

  const syncedSnapshotRef = useRef({
    jamId: captain.jamId,
    alias: captain.alias ?? '',
    avatar: captain.avatar || AVATAR_PRESETS[0].id,
    accentColor: (captain.accentColor ?? '').trim(),
    description: captain.description ?? '',
    workspacePath: captain.defaultWorkspacePath ?? '',
    acpMode: resolveEffectiveAcpMode(captainJam, settings),
  });

  useEffect(() => {
    const nextSnapshot = {
      jamId: captain.jamId,
      alias: captain.alias ?? '',
      avatar: captain.avatar || AVATAR_PRESETS[0].id,
      accentColor: (captain.accentColor ?? '').trim(),
      description: captain.description ?? '',
      workspacePath: captain.defaultWorkspacePath ?? '',
      acpMode: resolveEffectiveAcpMode(captainJam, settings),
    };
    const prevSync = syncedSnapshotRef.current;
    const isCaptainSwitch = prevSync.jamId !== nextSnapshot.jamId;
    const isDirty =
      alias !== prevSync.alias ||
      avatar !== prevSync.avatar ||
      accentColor !== prevSync.accentColor ||
      description !== prevSync.description ||
      workspacePath !== prevSync.workspacePath ||
      acpMode !== prevSync.acpMode;

    if (isCaptainSwitch || !isDirty) {
      setAlias(nextSnapshot.alias);
      setAvatar(nextSnapshot.avatar);
      setAccentColor(nextSnapshot.accentColor);
      setDescription(nextSnapshot.description);
      setWorkspacePath(nextSnapshot.workspacePath);
      setAcpMode(nextSnapshot.acpMode);
      if (isCaptainSwitch) setError(null);
      syncedSnapshotRef.current = nextSnapshot;
    }
  }, [
    captain.jamId,
    captain.alias,
    captain.avatar,
    captain.accentColor,
    captain.description,
    captain.defaultWorkspacePath,
    captainJam,
    settings,
  ]);

  const anyBusy = busy || avatarUploading;
  useEffect(() => {
    onBusyChange?.(anyBusy);
  }, [anyBusy, onBusyChange]);

  const aliasChars = useMemo(() => Array.from(alias.trim()), [alias]);
  const cleanAliasLength = aliasChars.length;
  const wsChanged = workspacePath.trim() !== initialWs;

  const handlePickFolder = async () => {
    if (pickingFolder || anyBusy) return;
    setPickingFolder(true);
    setError(null);
    try {
      const picked = await bridge.pickFolder(
        workspacePath.trim() || undefined,
        '选择船长默认项目工作目录',
      );
      if (picked) {
        setWorkspacePath(picked);
      }
    } catch (err) {
      setError(formatPickFolderError(err));
    } finally {
      setPickingFolder(false);
    }
  };

  const submit = async () => {
    if (anyBusy) return;
    const trimmedAlias = alias.trim();
    const runeList = Array.from(trimmedAlias);
    if (runeList.length === 0) {
      setError('请输入船长名称');
      return;
    }
    if (runeList.length > CAPTAIN_ALIAS_MAX_LEN) {
      setError(`船长名称长度不能超过 ${CAPTAIN_ALIAS_MAX_LEN} 个字符`);
      return;
    }

    const trimmedWs = workspacePath.trim();

    setBusy(true);
    setError(null);
    try {
      const resolvedAvatar = avatarStudioRef.current
        ? await avatarStudioRef.current.commitPendingAvatar()
        : avatar;
      const payload: RpcParams<'captain.update'> = {
        captainId: captain.jamId,
        alias: trimmedAlias,
        avatar: resolvedAvatar,
        accentColor: accentColor.trim(),
        description: description.trim(),
      };
      if (wsChanged) {
        if (trimmedWs) {
          payload.defaultWorkspacePath = trimmedWs;
        } else {
          payload.clearWorkspace = true;
        }
      }
      const res = await bridge.updateCaptain(payload);
      if (acpMode.trim() && acpMode.trim() !== initialMode) {
        await bridge.setChatConfig(captain.jamId, 'mode', acpMode.trim());
      }
      onUpdated?.(res.captain);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="edit-captain-form"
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
        <span className="edit-captain-modal-title">
          <CaptainAvatar
            avatar={avatar}
            name={alias.trim() || captain.alias}
            accentColor={accentColor}
            size={22}
            flat
          />
          <span>编辑船长资料</span>
        </span>
        <button
          type="button"
          className="icon-btn sm"
          disabled={anyBusy}
          aria-label="关闭弹窗"
          onClick={onClose}
        >
          <IconClose size={13} />
        </button>
      </div>

      <CaptainIdentityFields
        alias={alias}
        onAliasChange={setAlias}
        aliasPlaceholder="例如：架构总管 / 前端船长"
        showAliasCounter
        cleanAliasLength={cleanAliasLength}
        avatar={avatar}
        onAvatarChange={setAvatar}
        accentColor={accentColor}
        onAccentColorChange={setAccentColor}
        avatarLabel="头像与主题色"
        avatarMode="full"
        avatarCaptainName={alias || captain.alias}
        captainId={captain.jamId}
        avatarStudioRef={avatarStudioRef}
        onAvatarUploadingChange={setAvatarUploading}
        description={description}
        onDescriptionChange={setDescription}
        descriptionLabel="职责定位（可选，写入船长介绍与 AGENTS 上下文）"
        descriptionPlaceholder="例如：负责架构拆单、代码审查与并行调度…"
        descriptionDisabled={busy}
        busy={busy}
      />

      {/* 默认工作区目录 */}
      <CaptainWorkspaceField
        label="默认项目目录（选填，留空则全局统筹）"
        placeholder="输入或选择本地项目目录…"
        workspacePath={workspacePath}
        onWorkspacePathChange={setWorkspacePath}
        recentWorkspaces={recentWorkspaces}
        recentChipsClassName="edit-captain-chip-row"
        recentChipTitleMode="toggle"
        allowClear
        hintText={
          wsChanged
            ? workspacePath.trim()
              ? '变更默认工作目录将重建船长会话上下文以使新路径生效'
              : '清空默认工作目录后，将退回仅使用船长专属 Drive 目录'
            : null
        }
        inputDisabled={busy}
        disabled={anyBusy}
        pickingFolder={pickingFolder}
        onPickFolder={() => void handlePickFolder()}
      />

      {/* 默认权限模式 */}
      <div className="form-label">
        <span>执行权限模式</span>
        <PermissionModeRadioGroup
          value={acpMode}
          disabled={busy}
          ariaLabel="执行权限模式"
          onChange={(nextMode) => setAcpMode(nextMode)}
        />
      </div>

      {error && <div className="error-banner">{error}</div>}

      <div className="modal-footer">
        <div className="capy-modal-kbd-hints">
          <span className="capy-modal-kbd-hint">
            <kbd className="capy-kbd">Esc</kbd>
            <span>关闭</span>
          </span>
          <span className="capy-modal-kbd-hint">
            <kbd className="capy-kbd">{formatShortcut('Enter')}</kbd>
            <span>保存</span>
          </span>
        </div>
        <button type="button" className="btn ghost" disabled={anyBusy} onClick={onClose}>
          取消
        </button>
        <button
          type="submit"
          className="btn primary"
          disabled={anyBusy || cleanAliasLength === 0 || cleanAliasLength > CAPTAIN_ALIAS_MAX_LEN}
        >
          <IconCheck size={13} />
          <span>{busy ? '保存中…' : avatarUploading ? '头像保存中…' : '保存修改'}</span>
        </button>
      </div>
    </form>
  );
};

export const EditCaptainModal: React.FC<EditCaptainModalProps> = ({
  captain,
  captainJam,
  settings,
  open = true,
  recentWorkspaces = [],
  onClose,
  onUpdated,
}) => {
  const [submitting, setSubmitting] = useState(false);
  const visible = Boolean(open && captain);

  useEffect(() => {
    if (!visible) setSubmitting(false);
  }, [visible]);

  if (!visible || !captain) return null;

  return (
    <ModalDialog
      open={visible}
      busy={submitting}
      onClose={onClose}
      cardClassName="edit-captain-modal-card"
      ariaLabel={`编辑船长 ${captain.alias}`}
    >
      <EditCaptainForm
        captain={captain}
        captainJam={captainJam}
        settings={settings}
        recentWorkspaces={recentWorkspaces}
        onBusyChange={setSubmitting}
        onClose={onClose}
        onUpdated={onUpdated}
      />
    </ModalDialog>
  );
};
