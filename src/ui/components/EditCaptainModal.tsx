import React, { useEffect, useMemo, useState } from 'react';
import {
  AVATAR_PRESETS,
  CAPTAIN_ALIAS_MAX_LEN,
  type CaptainMeta,
  type RpcParams,
  type WorkspaceOption,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { AvatarStudio } from './AvatarStudio';
import {
  CaptainAvatar,
  IconCheck,
  IconClose,
  IconFolder,
  IconPin,
  IconTag,
} from './Icons';

export interface EditCaptainFormProps {
  captain: CaptainMeta;
  recentWorkspaces?: WorkspaceOption[];
  existingGroupTags?: string[];
  onBusyChange?: (busy: boolean) => void;
  onClose: () => void;
  onUpdated?: (captain: CaptainMeta) => void;
}

export interface EditCaptainModalProps {
  /** Captain record to edit. When null/undefined or `open === false`, renders nothing. */
  captain: CaptainMeta | null | undefined;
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

function formatPickFolderError(err: unknown): string {
  const rec = err as { code?: string; message?: string } | null;
  const msg = err instanceof Error ? err.message : rec?.message || String(err);
  if (rec?.code === 'FORBIDDEN') {
    return `所选目录无权访问（FORBIDDEN）：${msg}`;
  }
  return msg || '选择目录失败';
}

export const EditCaptainForm: React.FC<EditCaptainFormProps> = ({
  captain,
  recentWorkspaces = [],
  existingGroupTags = [],
  onBusyChange,
  onClose,
  onUpdated,
}) => {
  const initialWs = (captain.defaultWorkspacePath ?? '').trim();

  const [alias, setAlias] = useState(() => captain.alias ?? '');
  const [avatar, setAvatar] = useState(() => captain.avatar || AVATAR_PRESETS[0].id);
  const [accentColor, setAccentColor] = useState(() => (captain.accentColor ?? '').trim());
  const [description, setDescription] = useState(() => captain.description ?? '');
  const [workspacePath, setWorkspacePath] = useState(() => captain.defaultWorkspacePath ?? '');
  const [pinned, setPinned] = useState(() => Boolean(captain.pinned));
  const [groupTag, setGroupTag] = useState(() => (captain.groupTag ?? '').trim());

  const [pickingFolder, setPickingFolder] = useState(false);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setAlias(captain.alias ?? '');
    setAvatar(captain.avatar || AVATAR_PRESETS[0].id);
    setAccentColor((captain.accentColor ?? '').trim());
    setDescription(captain.description ?? '');
    setWorkspacePath(captain.defaultWorkspacePath ?? '');
    setPinned(Boolean(captain.pinned));
    setGroupTag((captain.groupTag ?? '').trim());
    setError(null);
  }, [captain.jamId]);

  const anyBusy = busy || avatarUploading;
  useEffect(() => {
    onBusyChange?.(anyBusy);
  }, [anyBusy, onBusyChange]);

  const aliasChars = useMemo(() => Array.from(alias.trim()), [alias]);
  const cleanAliasLength = aliasChars.length;
  const wsChanged = workspacePath.trim() !== initialWs;

  const uniqueGroupTags = useMemo(() => {
    const set = new Set<string>();
    for (const tag of existingGroupTags) {
      const clean = tag.trim();
      if (clean) set.add(clean);
    }
    return Array.from(set).slice(0, 8);
  }, [existingGroupTags]);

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
    if (wsChanged && !trimmedWs) {
      setError('默认工作目录不能为空（可选择其他有效本地目录）');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const payload: RpcParams<'captain.update'> = {
        captainId: captain.jamId,
        alias: trimmedAlias,
        avatar,
        accentColor: accentColor.trim(),
        description: description.trim(),
        pinned,
        groupTag: groupTag.trim(),
      };
      if (wsChanged && trimmedWs) {
        payload.defaultWorkspacePath = trimmedWs;
      }
      const res = await bridge.updateCaptain(payload);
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

      {/* 船长别名 */}
      <label className="form-label">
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
        <input
          className="field-input"
          autoFocus
          maxLength={CAPTAIN_ALIAS_MAX_LEN}
          value={alias}
          disabled={busy}
          onChange={(e) => setAlias(e.target.value)}
          placeholder="例如：架构总管 / 前端船长"
        />
      </label>

      {/* 头像与主题色工坊 */}
      <div className="form-label">
        <span>头像与主题色</span>
        <AvatarStudio
          avatar={avatar}
          accentColor={accentColor}
          captainName={alias || captain.alias}
          captainId={captain.jamId}
          mode="full"
          disabled={busy}
          onAvatarChange={setAvatar}
          onAccentColorChange={setAccentColor}
          onUploadingChange={setAvatarUploading}
        />
      </div>

      {/* 职责定位 */}
      <label className="form-label">
        <span>职责定位（可选，写入船长介绍与 AGENTS 上下文）</span>
        <textarea
          className="field-textarea"
          rows={2}
          value={description}
          disabled={busy}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="例如：负责架构拆单、代码审查与并行调度…"
        />
      </label>

      {/* 默认工作区目录 */}
      <div className="form-label">
        <span>默认工作目录</span>
        <div className="input-with-picker">
          <input
            className="field-input"
            value={workspacePath}
            disabled={busy}
            onChange={(e) => setWorkspacePath(e.target.value)}
            placeholder="输入或选择本地项目目录…"
          />
          <button
            type="button"
            className="btn-pick-folder"
            disabled={anyBusy || pickingFolder}
            onClick={() => void handlePickFolder()}
          >
            <IconFolder size={13} />
            <span>{pickingFolder ? '选择中…' : '选择目录…'}</span>
          </button>
        </div>
        {wsChanged && (
          <div className="edit-captain-ws-hint">
            变更默认工作目录将重建船长会话上下文以使新路径生效
          </div>
        )}
        {recentWorkspaces.length > 0 && (
          <div className="edit-captain-chip-row">
            {recentWorkspaces.slice(0, 5).map((ws) => {
              const active = workspacePath.trim().toLowerCase() === ws.path.toLowerCase();
              return (
                <button
                  key={ws.path}
                  type="button"
                  disabled={busy}
                  className={`btn sm ${active ? 'primary' : ''}`}
                  style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                  title={ws.path}
                  onClick={() => setWorkspacePath(ws.path)}
                >
                  <IconFolder size={11} />
                  <span>{ws.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 置顶与分组标签 */}
      <div className="edit-captain-meta-grid">
        <div className="capy-modal-switch-row edit-captain-pin-card">
          <div className="edit-captain-pin-text">
            <span className="edit-captain-pin-title">
              <IconPin size={13} />
              <span>置顶船长</span>
            </span>
            <span className="edit-captain-pin-sub">固定在舰队列表顶部优先展示</span>
          </div>
          <input
            type="checkbox"
            className="toggle-switch"
            checked={pinned}
            disabled={busy}
            aria-label="置顶船长"
            onChange={(e) => setPinned(e.target.checked)}
          />
        </div>

        <div className="form-label">
          <span className="edit-captain-tag-label">
            <IconTag size={12} />
            <span>分组标签（可选，留空即清除）</span>
          </span>
          <div className="edit-captain-tag-input-wrap">
            <input
              className="field-input"
              maxLength={32}
              value={groupTag}
              disabled={busy}
              onChange={(e) => setGroupTag(e.target.value)}
              placeholder="例如：核心引擎 / 前端 / 实验"
            />
            {groupTag && (
              <button
                type="button"
                className="icon-btn sm edit-captain-tag-clear"
                title="清除分组标签"
                aria-label="清除分组标签"
                disabled={busy}
                onClick={() => setGroupTag('')}
              >
                <IconClose size={11} />
              </button>
            )}
          </div>
          {uniqueGroupTags.length > 0 && (
            <div className="edit-captain-chip-row">
              {uniqueGroupTags.map((tag) => {
                const active = groupTag.trim() === tag;
                return (
                  <button
                    key={tag}
                    type="button"
                    disabled={busy}
                    className={`avatar-quick-text-chip ${active ? 'active' : ''}`}
                    onClick={() => setGroupTag(active ? '' : tag)}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <div className="modal-footer">
        <span style={{ fontSize: 11.5, color: 'var(--fg-tertiary)', marginRight: 'auto' }}>
          Esc 关闭 · Ctrl+Enter 保存
        </span>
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
  open = true,
  recentWorkspaces = [],
  existingGroupTags = [],
  onClose,
  onUpdated,
}) => {
  const [submitting, setSubmitting] = useState(false);
  const visible = Boolean(open && captain);

  useEffect(() => {
    if (!visible) setSubmitting(false);
  }, [visible]);

  // Capture-phase Escape handler matching Modals.tsx so closing never leaks to ChatPane
  useEffect(() => {
    if (!visible) return;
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
  }, [visible, onClose, submitting]);

  if (!visible || !captain) return null;

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="modal-card edit-captain-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={`编辑船长 ${captain.alias}`}
        onClick={(e) => e.stopPropagation()}
      >
        <EditCaptainForm
          captain={captain}
          recentWorkspaces={recentWorkspaces}
          existingGroupTags={existingGroupTags}
          onBusyChange={setSubmitting}
          onClose={onClose}
          onUpdated={onUpdated}
        />
      </div>
    </div>
  );
};
