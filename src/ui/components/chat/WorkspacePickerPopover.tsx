import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { WorkspaceOption } from '../../../shared/protocol';
import { bridge } from '../../bridge';
import {
  IconCheck,
  IconClose,
  IconCopy,
  IconExternalLink,
  IconFolder,
  IconFolderPlus,
} from '../Icons';
import { emitCaptainToast } from '../Toast';
import { copyTextSafe } from '../../utils/dom';
import { pathBasename } from '../../utils/paths';
import { OverflowFadeText } from '../chrome/AnchoredPortalMenu';
import { registerEscapeHandler } from '../chrome/overlayEscapeStack';

export interface WorkspacePickerPopoverProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  workspacePath: string;
  recentWorkspaces?: WorkspaceOption[];
  busy?: boolean;
  title?: string;
  onClose: () => void;
  onBindPath: (path: string) => Promise<void> | void;
  onPickNativeFolder: () => Promise<void> | void;
  onClearWorkspace?: () => Promise<void> | void;
  footerExtra?: React.ReactNode;
}

function cleanWorkspaceInput(raw: string): string {
  let s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export const WorkspacePickerPopover: React.FC<WorkspacePickerPopoverProps> = ({
  open,
  anchorRef,
  workspacePath,
  recentWorkspaces = [],
  busy = false,
  title = '绑定本地项目工作区',
  onClose,
  onBindPath,
  onPickNativeFolder,
  onClearWorkspace,
  footerExtra,
}) => {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [manualPath, setManualPath] = useState('');
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });

  useEffect(() => {
    if (!open) {
      setPos((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    setManualPath(workspacePath || '');
    const focusTimer = window.setTimeout(() => {
      inputRef.current?.select();
    }, 30);
    return () => window.clearTimeout(focusTimer);
  }, [open, workspacePath]);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !popoverRef.current) return;
    const updatePosition = () => {
      const anchor = anchorRef.current;
      const pop = popoverRef.current;
      if (!anchor || !pop) return;
      const rect = anchor.getBoundingClientRect();
      const popRect = pop.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pad = 10;

      let left = rect.left;
      if (left + popRect.width > vw - pad) {
        left = vw - popRect.width - pad;
      }
      if (left < pad) left = pad;

      // Prefer opening upward above bottom bar trigger when space permits.
      let top = rect.top - popRect.height - 6;
      if (top < pad) {
        top = rect.bottom + 6;
      }
      if (top + popRect.height > vh - pad) {
        top = Math.max(pad, vh - popRect.height - pad);
      }
      setPos({ left, top, ready: true });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [open, anchorRef, recentWorkspaces.length, workspacePath]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (anchorRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    window.addEventListener('mousedown', handlePointerDown);
    const unregisterEscape = registerEscapeHandler(() => {
      onClose();
      return true;
    });
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      unregisterEscape();
    };
  }, [open, anchorRef, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const trimmedBound = workspacePath.trim();
  const normalizedManual = cleanWorkspaceInput(manualPath);

  const handleSubmitPath = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (busy || !normalizedManual) return;
    onClose();
    await onBindPath(normalizedManual);
  };

  const handleCopyPath = async () => {
    if (!trimmedBound) return;
    const ok = await copyTextSafe(trimmedBound);
    if (ok) {
      emitCaptainToast('已复制工作区路径', 'success');
    } else {
      emitCaptainToast('复制路径失败', 'warning');
    }
  };

  return createPortal(
    <div
      ref={popoverRef}
      className="ws-picker-popover"
      role="dialog"
      aria-label={title}
      style={{
        position: 'fixed',
        left: pos.left,
        top: pos.top,
        right: 'auto',
        bottom: 'auto',
        zIndex: 'var(--z-popover)' as unknown as number,
        opacity: pos.ready ? 1 : 0,
      }}
    >
      <div className="ws-picker-head">
        <span className="ws-picker-title">{title}</span>
        {trimmedBound && (
          <div className="ws-picker-head-actions">
            <button
              type="button"
              className="icon-btn sm"
              title="复制完整路径"
              onClick={() => void handleCopyPath()}
            >
              <IconCopy size={11.5} />
            </button>
            <button
              type="button"
              className="icon-btn sm"
              title="在文件管理器中打开"
              onClick={() => void bridge.showInFolder(trimmedBound)}
            >
              <IconExternalLink size={11.5} />
            </button>
            {onClearWorkspace && (
              <button
                type="button"
                className="ws-picker-unbind-btn"
                disabled={busy}
                onClick={() => {
                  onClose();
                  void onClearWorkspace();
                }}
              >
                <IconClose size={10.5} />
                <span>解绑</span>
              </button>
            )}
          </div>
        )}
      </div>

      {trimmedBound ? (
        <div className="ws-picker-current" title={trimmedBound}>
          <IconFolder size={13} />
          <div className="ws-picker-current-text">
            <div className="ws-picker-current-name">{pathBasename(trimmedBound) || trimmedBound}</div>
            <div className="ws-picker-current-path">{trimmedBound}</div>
          </div>
        </div>
      ) : (
        <div className="ws-picker-empty-hint">
          当前使用全局 Drive 工作区（无需固定目录）；如需默认聚焦单一项目，可粘贴路径、选择最近仓库或浏览文件夹。
        </div>
      )}

      <form className="ws-picker-form" onSubmit={(ev) => void handleSubmitPath(ev)}>
        <input
          ref={inputRef}
          type="text"
          className="ws-picker-input"
          value={manualPath}
          disabled={busy}
          placeholder="输入或粘贴本地项目路径，如 C:\AI\project"
          onChange={(ev) => setManualPath(ev.target.value)}
        />
        <button
          type="submit"
          className="btn sm primary"
          disabled={busy || !normalizedManual || normalizedManual === trimmedBound}
        >
          绑定
        </button>
      </form>

      {recentWorkspaces.length > 0 && (
        <div className="ws-picker-recent">
          <div className="popover-section-label">最近工作区</div>
          <div className="ws-picker-recent-list">
            {recentWorkspaces.slice(0, 6).map((ws) => {
              const active = ws.path === trimmedBound;
              return (
                <button
                  key={ws.path}
                  type="button"
                  disabled={busy}
                  className={`popover-menu-item ws-picker-recent-item ${active ? 'active' : ''}`}
                  title={ws.path}
                  onClick={() => {
                    onClose();
                    if (!active) {
                      void onBindPath(ws.path);
                    }
                  }}
                >
                  <IconFolder size={13} />
                  <div className="ws-picker-recent-meta">
                    <OverflowFadeText className="ws-picker-recent-name">{ws.name}</OverflowFadeText>
                    <OverflowFadeText className="ws-picker-recent-sub">
                      {ws.branch ? `${ws.branch} · ` : ''}
                      {ws.path}
                    </OverflowFadeText>
                  </div>
                  {active && <IconCheck size={12.5} />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="ws-picker-footer">
        <button
          type="button"
          className="btn sm ws-picker-browse-btn"
          disabled={busy}
          onClick={() => {
            onClose();
            void onPickNativeFolder();
          }}
        >
          <IconFolderPlus size={14} />
          <span>浏览本地文件夹</span>
        </button>
      </div>
      {footerExtra}
    </div>,
    document.body,
  );
};
