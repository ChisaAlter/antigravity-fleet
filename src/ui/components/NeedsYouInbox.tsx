import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CREW_TIER_META,
  type AskAnswer,
  type AskDiffPreview,
  type AskOption,
  type CaptainId,
  type CaptainMeta,
  type Jam,
  type JamId,
  type PendingAsk,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { formatAltShortcut } from '../platform';
import {
  CaptainAvatar,
  type CaptainAvatarStatus,
  formatRelativeTime,
  IconAlertTriangle,
  IconBranch,
  IconCheck,
  IconFile,
  IconFolder,
  IconInbox,
  IconSend,
  IconShield,
  IconThread,
} from './Icons';
import { Markdown } from './Markdown';
import { useToast } from './Toast';

export interface NeedsYouInboxProps {
  captains: CaptainMeta[];
  jams: Jam[];
  asks: PendingAsk[];
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  onOpenJam: (captainId: CaptainId, jamId: JamId) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}

type InboxTab = 'live' | 'history';

interface CardActionHandle {
  executePrimary: () => void;
}

const HIGH_RISK_COMMAND_PATTERNS: RegExp[] = [
  /\brm\s+-[a-z]*[rf][a-z]*\b/i,
  /\bdel\s+\/[sfq]/i,
  /\brmdir\s+\/s\b/i,
  /\bRemove-Item\b.*-(Recurse|Force)/i,
  /\b(format|mkfs|fdisk|diskpart)\b/i,
  /\bdd\s+if=/i,
  /\b(shutdown|reboot|halt|Stop-Computer|Restart-Computer)\b/i,
  /\b(kill\s+-9|taskkill\s+\/f)\b/i,
  /\bgit\s+push\s+.*(--force|-f)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\b(drop\s+(table|database|schema)|truncate\s+table)\b/i,
  /\b(chmod|chown)\s+-R\b/i,
  /\bsudo\b/i,
  /\breg\s+delete\b/i,
  /\bSet-ExecutionPolicy\b/i,
  /\b(Invoke-Expression|iex)\b/i,
  /\b(curl|wget)\b.*\|\s*(sh|bash|zsh|pwsh|powershell)/i,
  /\b(npm|yarn|pnpm|cargo|pip|twine)\s+publish\b/i,
];

const HIGH_RISK_PATH_PATTERN =
  /(?:^|[\\/])(?:\.ssh|\.env(?:\.[^\\/\s]+)?|id_rsa|id_ed25519|credentials|secrets?\.json|C:\\Windows|\/etc\/|\/usr\/|\/System\/)/i;

const HIGH_RISK_TOOL_PATTERN = /(delete|remove|unlink|drop|destroy|truncate|force_push|format)/i;

const TOOL_CATEGORY_LABELS: Record<string, string> = {
  read_file: '文件读取',
  view_file: '文件读取',
  list_dir: '目录浏览',
  grep_search: '代码检索',
  find_by_name: '文件查找',
  search: '内容搜索',
  write_file: '文件写入',
  write_to_file: '文件写入',
  edit_file: '文件编辑',
  replace_file_content: '文件编辑',
  multi_replace_file_content: '批量编辑',
  run_command: '终端命令',
  execute_command: '终端命令',
  bash: '终端命令',
  shell: '终端命令',
};

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

function inferOptionDecision(opt: AskOption): 'approve' | 'deny' {
  const k = opt.kind.toLowerCase();
  const n = opt.name.toLowerCase();
  if (
    k.includes('reject') ||
    k.includes('deny') ||
    n.includes('deny') ||
    n.includes('reject') ||
    n.includes('拒绝') ||
    n.includes('取消')
  ) {
    return 'deny';
  }
  return 'approve';
}

function isAlwaysOption(opt: AskOption): boolean {
  const k = opt.kind.toLowerCase();
  const n = opt.name.toLowerCase();
  return k.includes('always') || n.includes('always') || n.includes('始终');
}

function formatOptionLabel(opt: AskOption, decision: 'approve' | 'deny'): string {
  const low = opt.name.trim().toLowerCase();
  const kind = opt.kind.trim().toLowerCase();
  if (kind.includes('allow_always') || low === 'allow always') return '始终允许（本次会话）';
  if (kind.includes('allow_once') || low === 'allow' || low === 'allow once') return '允许一次';
  if (kind.includes('reject_always') || low === 'reject always') return '始终拒绝';
  if (kind.includes('reject') || low === 'deny' || low === 'reject' || low === 'reject once') {
    return '拒绝';
  }
  return opt.name || (decision === 'deny' ? '拒绝' : '允许');
}

function pickDefaultApproveOption(ask: PendingAsk): AskOption | null {
  if (!ask.options || ask.options.length === 0) return null;
  const allowOnce = ask.options.find(
    (opt) => inferOptionDecision(opt) === 'approve' && !isAlwaysOption(opt),
  );
  if (allowOnce) return allowOnce;
  const anyApprove = ask.options.find((opt) => inferOptionDecision(opt) === 'approve');
  return anyApprove ?? ask.options[0] ?? null;
}

function isHighRiskPermission(ask: PendingAsk): boolean {
  if (ask.kind !== 'permission') return true;
  const tool = (ask.toolName ?? '').trim();
  const cmd = (ask.command ?? '').trim();
  const title = (ask.title ?? '').trim();

  if (HIGH_RISK_TOOL_PATTERN.test(tool)) return true;
  if (cmd && HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(cmd))) return true;
  if (title && HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(title))) return true;
  if (cmd && HIGH_RISK_PATH_PATTERN.test(cmd)) return true;
  if (ask.locations?.some((loc) => HIGH_RISK_PATH_PATTERN.test(loc.path))) return true;
  // Shell commands with no explicit command preview are treated cautiously
  if (/^(run_command|execute_command|bash|shell)$/i.test(tool) && !cmd) return true;
  return false;
}

function getPermissionCategory(ask: PendingAsk): { key: string; label: string } {
  const tool = (ask.toolName ?? '').trim();
  const normalized = tool.toLowerCase();
  if (normalized && TOOL_CATEGORY_LABELS[normalized]) {
    return { key: normalized, label: TOOL_CATEGORY_LABELS[normalized] };
  }
  if (tool) {
    return { key: normalized, label: tool };
  }
  return { key: 'general-permission', label: '常规权限' };
}

function getCaptainAvatarStatus(
  captain: CaptainMeta,
  captainJam?: Jam,
  asksCount = 0,
): CaptainAvatarStatus {
  if (captain.paused) return 'paused';
  if (asksCount > 0 || captainJam?.status === 'waiting' || captainJam?.finalState === 'pending_user') {
    return 'needs_you';
  }
  if (captainJam?.status === 'working') return 'working';
  return 'idle';
}

function buildDiffLines(
  preview: AskDiffPreview,
): Array<{ text: string; kind: 'add' | 'del' | 'hunk' | 'ctx' }> {
  if (preview.diff && preview.diff.trim()) {
    return preview.diff
      .split('\n')
      .slice(0, 120)
      .map((line) => {
        if (line.startsWith('+') && !line.startsWith('+++')) return { text: line, kind: 'add' };
        if (line.startsWith('-') && !line.startsWith('---')) return { text: line, kind: 'del' };
        if (line.startsWith('@@')) return { text: line, kind: 'hunk' };
        return { text: line, kind: 'ctx' };
      });
  }
  const out: Array<{ text: string; kind: 'add' | 'del' | 'hunk' | 'ctx' }> = [];
  if (preview.oldText) {
    for (const line of preview.oldText.split('\n').slice(0, 60)) {
      out.push({ text: `- ${line}`, kind: 'del' });
    }
  }
  if (preview.newText) {
    for (const line of preview.newText.split('\n').slice(0, 60)) {
      out.push({ text: `+ ${line}`, kind: 'add' });
    }
  }
  return out;
}

function describeHistoryResolution(ask: PendingAsk): {
  label: string;
  badgeClass: string;
  detail?: string;
} {
  if (ask.status === 'dismissed') {
    return { label: '已忽略', badgeClass: '' };
  }
  const decision = ask.answer?.decision;
  if (decision === 'deny') {
    return { label: '已拒绝', badgeClass: 'danger', detail: ask.answer?.note };
  }
  if (ask.kind === 'clarify') {
    const parts: string[] = [];
    if (ask.answer?.optionId) {
      const opt = ask.options?.find((o) => o.optionId === ask.answer?.optionId);
      if (opt?.name) parts.push(opt.name);
    }
    if (ask.answer?.text) parts.push(ask.answer.text);
    return {
      label: '已回复',
      badgeClass: 'success',
      detail: parts.join(' · ') || undefined,
    };
  }
  return {
    label: '已批准',
    badgeClass: 'success',
    detail: ask.answer?.note || undefined,
  };
}

const NeedsYouInboxInner: React.FC<NeedsYouInboxProps> = ({
  captains,
  jams,
  asks,
  onOpenJam,
  onPreviewImage,
}) => {
  const toast = useToast();
  const [activeTab, setActiveTab] = useState<InboxTab>('live');
  const [focusedAskId, setFocusedAskId] = useState<string | null>(null);
  const [batchBusyKey, setBatchBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const cardElementRefs = useRef<Map<string, HTMLElement>>(new Map());
  const cardHandleRefs = useRef<Map<string, CardActionHandle>>(new Map());
  const shouldScrollFocusRef = useRef(false);

  const captainsById = useMemo(() => new Map(captains.map((c) => [c.jamId, c])), [captains]);
  const jamsById = useMemo(() => new Map(jams.map((j) => [j.id, j])), [jams]);

  const liveAsksByCaptainId = useMemo(() => {
    const map = new Map<CaptainId, number>();
    for (const ask of asks) {
      if (ask.status !== 'live') continue;
      const capId = ask.captainId || jamsById.get(ask.jamId)?.captainId || ask.jamId;
      map.set(capId, (map.get(capId) ?? 0) + 1);
    }
    return map;
  }, [asks, jamsById]);

  const liveAsks = useMemo(
    () =>
      asks
        .filter((a) => a.status === 'live')
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [asks],
  );

  const historyAsks = useMemo(
    () =>
      asks
        .filter((a) => a.status !== 'live')
        .sort(
          (a, b) =>
            Date.parse(b.resolvedAt || b.createdAt) - Date.parse(a.resolvedAt || a.createdAt),
        ),
    [asks],
  );

  const displayedAsks = activeTab === 'live' ? liveAsks : historyAsks;

  // Keep focusedAskId valid against the current tab's list
  useEffect(() => {
    if (displayedAsks.length === 0) {
      setFocusedAskId(null);
      return;
    }
    if (!focusedAskId || !displayedAsks.some((a) => a.id === focusedAskId)) {
      setFocusedAskId(displayedAsks[0].id);
    }
  }, [displayedAsks, focusedAskId]);

  useEffect(() => {
    if (!shouldScrollFocusRef.current || !focusedAskId) return;
    shouldScrollFocusRef.current = false;
    const el = cardElementRefs.current.get(focusedAskId);
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [focusedAskId]);

  // Listen for Alt+[ / Alt+] step requests from App.tsx while inbox is active
  useEffect(() => {
    const onStepEvent = (ev: Event) => {
      if (displayedAsks.length === 0) return;
      const delta = (ev as CustomEvent<{ delta?: number }>).detail?.delta ?? 1;
      const curIdx = displayedAsks.findIndex((a) => a.id === focusedAskId);
      const baseIdx = curIdx >= 0 ? curIdx : 0;
      const nextIdx = (baseIdx + delta + displayedAsks.length) % displayedAsks.length;
      shouldScrollFocusRef.current = true;
      setFocusedAskId(displayedAsks[nextIdx].id);
    };
    window.addEventListener('captain-inbox-step', onStepEvent);
    return () => window.removeEventListener('captain-inbox-step', onStepEvent);
  }, [displayedAsks, focusedAskId]);

  // Pure keyboard workflow: J/K or Up/Down move focus, Alt+1/Enter approve/primary, Esc skip
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (displayedAsks.length === 0) return;
      if (document.querySelector('[aria-modal="true"]')) return;

      const editable = isEditableTarget(e.target);

      if (e.key === 'Escape') {
        if (editable && e.target instanceof HTMLElement) {
          e.preventDefault();
          e.stopPropagation();
          e.target.blur();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (displayedAsks.length > 1) {
          const curIdx = displayedAsks.findIndex((a) => a.id === focusedAskId);
          const nextIdx = ((curIdx >= 0 ? curIdx : 0) + 1) % displayedAsks.length;
          shouldScrollFocusRef.current = true;
          setFocusedAskId(displayedAsks[nextIdx].id);
        } else {
          setFocusedAskId(null);
        }
        return;
      }

      // Alt+1 approves/executes primary option of focused live card even when input is focused
      if (
        activeTab === 'live' &&
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        e.key === '1'
      ) {
        const targetAsk =
          displayedAsks.find((a) => a.id === focusedAskId) ?? displayedAsks[0];
        if (!targetAsk) return;
        e.preventDefault();
        e.stopPropagation();
        cardHandleRefs.current.get(targetAsk.id)?.executePrimary();
        return;
      }

      if (editable) return;

      if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'J')
      ) {
        e.preventDefault();
        const curIdx = displayedAsks.findIndex((a) => a.id === focusedAskId);
        const nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % displayedAsks.length;
        shouldScrollFocusRef.current = true;
        setFocusedAskId(displayedAsks[nextIdx].id);
        return;
      }

      if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.key === 'ArrowUp' || e.key === 'k' || e.key === 'K')
      ) {
        e.preventDefault();
        const curIdx = displayedAsks.findIndex((a) => a.id === focusedAskId);
        const nextIdx =
          curIdx < 0
            ? displayedAsks.length - 1
            : (curIdx - 1 + displayedAsks.length) % displayedAsks.length;
        shouldScrollFocusRef.current = true;
        setFocusedAskId(displayedAsks[nextIdx].id);
        return;
      }

      if (
        activeTab === 'live' &&
        e.key === 'Enter' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        !(e.target instanceof HTMLButtonElement) &&
        !(e.target instanceof HTMLAnchorElement)
      ) {
        const targetAsk =
          displayedAsks.find((a) => a.id === focusedAskId) ?? displayedAsks[0];
        if (!targetAsk) return;
        e.preventDefault();
        cardHandleRefs.current.get(targetAsk.id)?.executePrimary();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeTab, displayedAsks, focusedAskId]);

  const safeLivePermissions = useMemo(
    () => liveAsks.filter((a) => a.kind === 'permission' && !isHighRiskPermission(a)),
    [liveAsks],
  );

  const batchPermissionGroups = useMemo(() => {
    const groups = new Map<string, { key: string; label: string; items: PendingAsk[] }>();
    for (const ask of safeLivePermissions) {
      const cat = getPermissionCategory(ask);
      const cur = groups.get(cat.key);
      if (cur) {
        cur.items.push(ask);
      } else {
        groups.set(cat.key, { key: cat.key, label: cat.label, items: [ask] });
      }
    }
    return Array.from(groups.values()).filter((g) => g.items.length >= 2);
  }, [safeLivePermissions]);

  const runBatchAction = useCallback(
    async (
      batchKey: string,
      items: PendingAsk[],
      mode: 'approve' | 'dismiss',
      label: string,
    ) => {
      if (batchBusyKey || items.length === 0) return;
      setBatchBusyKey(batchKey);
      setErrorMsg(null);
      try {
        const results = await Promise.allSettled(
          items.map((ask) => {
            if (mode === 'dismiss') {
              return bridge.dismissAsk(ask.id, `收件箱批量忽略（${label}）`);
            }
            const opt = pickDefaultApproveOption(ask);
            return bridge.respondAsk(ask.id, {
              decision: 'approve',
              ...(opt ? { optionId: opt.optionId } : {}),
              note: `收件箱批量批准（${label}）`,
            });
          }),
        );
        const okCount = results.filter((r) => r.status === 'fulfilled').length;
        const failCount = results.length - okCount;
        if (failCount === 0) {
          toast.success(
            mode === 'approve'
              ? `已批量批准 ${okCount} 项「${label}」权限`
              : `已批量忽略 ${okCount} 项「${label}」权限`,
          );
        } else {
          const msg = `批量操作完成：成功 ${okCount} 项，失败 ${failCount} 项`;
          setErrorMsg(msg);
          toast.warning(msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorMsg(msg);
        toast.error(msg);
      } finally {
        setBatchBusyKey(null);
      }
    },
    [batchBusyKey, toast],
  );

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        height: '100%',
        minWidth: 0,
        minHeight: 0,
      }}
    >
      {/* Unified 44px Internal Card Header */}
      <header className="capy-card-header">
        <IconInbox size={15} />
        <span style={{ fontSize: 14, fontWeight: 600 }}>待你审批</span>

        <div className="inbox-tabs" role="tablist" aria-label="审批视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'live'}
            className={`inbox-tab-btn ${activeTab === 'live' ? 'active' : ''}`}
            onClick={() => setActiveTab('live')}
          >
            <span>待处理</span>
            <span className={`badge ${liveAsks.length > 0 ? 'warning' : ''}`}>
              {liveAsks.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'history'}
            className={`inbox-tab-btn ${activeTab === 'history' ? 'active' : ''}`}
            onClick={() => setActiveTab('history')}
          >
            <span>已处理历史</span>
            <span className="badge">{historyAsks.length}</span>
          </button>
        </div>

        {activeTab === 'live' && liveAsks.length > 0 && (
          <div className="inbox-kbd-hints" title="收件箱快捷键">
            <span><kbd>J</kbd>/<kbd>K</kbd> 移动</span>
            <span><kbd>{formatAltShortcut('1')}</kbd> / <kbd>Enter</kbd> 批准首项</span>
            <span><kbd>Esc</kbd> 跳过</span>
          </div>
        )}
      </header>

      {/* Main Scrollable Feed */}
      <div
        className="v2-page"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '18px 24px 36px',
        }}
      >
        <div
          style={{
            maxWidth: 860,
            margin: '0 auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          {errorMsg && <div className="error-banner">{errorMsg}</div>}

          {activeTab === 'live' && safeLivePermissions.length >= 2 && (
            <div className="inbox-batch-bar" role="region" aria-label="非高危权限批量操作">
              <div className="inbox-batch-info">
                <IconShield size={13.5} />
                <span>
                  可批量处理 <strong>{safeLivePermissions.length}</strong> 项非高危权限（高危操作仍需逐项确认）
                </span>
              </div>
              <div className="inbox-batch-actions">
                {batchPermissionGroups.map((group) => (
                  <div key={group.key} className="inbox-batch-group">
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={Boolean(batchBusyKey)}
                      onClick={() =>
                        void runBatchAction(`app:${group.key}`, group.items, 'approve', group.label)
                      }
                    >
                      <IconCheck size={12} />
                      <span>
                        批量批准「{group.label}」({group.items.length})
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={Boolean(batchBusyKey)}
                      onClick={() =>
                        void runBatchAction(`dis:${group.key}`, group.items, 'dismiss', group.label)
                      }
                    >
                      <span>忽略同类</span>
                    </button>
                  </div>
                ))}
                {batchPermissionGroups.length === 0 && (
                  <>
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={Boolean(batchBusyKey)}
                      onClick={() =>
                        void runBatchAction(
                          'app:all-safe',
                          safeLivePermissions,
                          'approve',
                          '非高危权限',
                        )
                      }
                    >
                      <IconCheck size={12} />
                      <span>批量批准非高危 ({safeLivePermissions.length})</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={Boolean(batchBusyKey)}
                      onClick={() =>
                        void runBatchAction(
                          'dis:all-safe',
                          safeLivePermissions,
                          'dismiss',
                          '非高危权限',
                        )
                      }
                    >
                      <span>批量忽略</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {displayedAsks.length === 0 ? (
            <div className="rp-empty-state" style={{ padding: '48px 24px', marginTop: 20 }}>
              <div className="rp-empty-icon">
                <IconCheck size={20} />
              </div>
              <div className="rp-empty-title">
                {activeTab === 'live' ? '当前没有待你审批的事项' : '暂无已处理的审批记录'}
              </div>
              <div className="rp-empty-desc">
                {activeTab === 'live'
                  ? '当任意船长或后台船员请求工具权限审批、派发确认或发起澄清提问时，都会第一时间集中显示在这里。'
                  : '你批准、拒绝、回复或忽略过的审批事项都会保留在此处，方便随时回溯审计。'}
              </div>
            </div>
          ) : (
            displayedAsks.map((ask) => {
              const jam = jamsById.get(ask.jamId);
              const captainId = ask.captainId || jam?.captainId || ask.jamId;
              const captain = captainsById.get(captainId);
              const captainJam = jamsById.get(captainId);
              const isFocused = focusedAskId === ask.id;
              return (
                <AskInboxCard
                  key={ask.id}
                  ask={ask}
                  jam={jam}
                  captain={captain}
                  captainJam={captainJam}
                  captainLiveAsks={liveAsksByCaptainId.get(captainId) ?? 0}
                  captainId={captainId}
                  isFocused={isFocused}
                  isHistory={activeTab === 'history'}
                  onFocus={() => setFocusedAskId(ask.id)}
                  onOpenJam={onOpenJam}
                  onPreviewImage={onPreviewImage}
                  onError={setErrorMsg}
                  registerElement={(el) => {
                    if (el) cardElementRefs.current.set(ask.id, el);
                    else cardElementRefs.current.delete(ask.id);
                  }}
                  registerActions={(handle) => {
                    if (handle) cardHandleRefs.current.set(ask.id, handle);
                    else cardHandleRefs.current.delete(ask.id);
                  }}
                />
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};

export const NeedsYouInbox = React.memo(NeedsYouInboxInner);

const AskInboxCard: React.FC<{
  ask: PendingAsk;
  jam?: Jam;
  captain?: CaptainMeta;
  captainJam?: Jam;
  captainLiveAsks: number;
  captainId: CaptainId;
  isFocused: boolean;
  isHistory: boolean;
  onFocus: () => void;
  onOpenJam: (captainId: CaptainId, jamId: JamId) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
  onError: (msg: string | null) => void;
  registerElement: (el: HTMLElement | null) => void;
  registerActions: (handle: CardActionHandle | null) => void;
}> = React.memo(
  ({
    ask,
    jam,
    captain,
    captainJam,
    captainLiveAsks,
    captainId,
    isFocused,
    isHistory,
    onFocus,
    onOpenJam,
    onPreviewImage,
    onError,
    registerElement,
    registerActions,
  }) => {
    const toast = useToast();
    const [note, setNote] = useState('');
    const [clarifyReply, setClarifyReply] = useState('');
    const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
      setNote('');
      setClarifyReply('');
      setSelectedOptionId(null);
    }, [ask.id]);

    const respond = useCallback(
      async (answer: AskAnswer) => {
        if (busy || isHistory) return;
        if (ask.kind === 'clarify' && !answer.optionId && !answer.text?.trim()) {
          const msg = '请先选择一个预设选项或输入回复内容';
          onError(msg);
          toast.warning(msg);
          return;
        }
        setBusy(true);
        onError(null);
        try {
          await bridge.respondAsk(ask.id, answer);
          if (answer.decision === 'deny') {
            toast.info('已拒绝该请求');
          } else if (ask.kind === 'dispatch_confirm') {
            toast.success('已批准派发船员');
          } else if (ask.kind === 'clarify') {
            toast.success('已提交回复并唤醒任务');
          } else {
            toast.success('已批准权限请求');
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          onError(msg);
          toast.error(msg);
        } finally {
          setBusy(false);
        }
      },
      [ask.id, ask.kind, busy, isHistory, onError, toast],
    );

    const dismiss = useCallback(async () => {
      if (busy || isHistory) return;
      setBusy(true);
      onError(null);
      try {
        await bridge.dismissAsk(ask.id, '收件箱忽略');
        toast.info('已忽略该审批项');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        onError(msg);
        toast.error(msg);
      } finally {
        setBusy(false);
      }
    }, [ask.id, busy, isHistory, onError, toast]);

    const executePrimary = useCallback(() => {
      if (busy || isHistory) return;
      if (ask.kind === 'permission') {
        const defaultOpt = pickDefaultApproveOption(ask);
        void respond({
          decision: 'approve',
          ...(defaultOpt ? { optionId: defaultOpt.optionId } : {}),
          note: note.trim() || undefined,
        });
        return;
      }
      if (ask.kind === 'dispatch_confirm') {
        void respond({ decision: 'approve' });
        return;
      }
      if (ask.kind === 'clarify') {
        const firstOptId = selectedOptionId || ask.options?.[0]?.optionId;
        if (!firstOptId && !clarifyReply.trim()) {
          const msg = '该澄清卡需要输入回复后再提交';
          onError(msg);
          toast.warning(msg);
          return;
        }
        void respond({
          optionId: firstOptId || undefined,
          text: clarifyReply.trim() || undefined,
        });
      }
    }, [ask, busy, clarifyReply, isHistory, note, onError, respond, selectedOptionId, toast]);

    useEffect(() => {
      registerActions({ executePrimary });
      return () => registerActions(null);
    }, [executePrimary, registerActions]);

    const diffLines = useMemo(
      () => (ask.diffPreview ? buildDiffLines(ask.diffPreview) : []),
      [ask.diffPreview],
    );

    const selectedClarifyOpt = useMemo(
      () =>
        selectedOptionId ? ask.options?.find((o) => o.optionId === selectedOptionId) ?? null : null,
      [ask.options, selectedOptionId],
    );

    const kindLabel =
      ask.kind === 'permission'
        ? '权限审批'
        : ask.kind === 'dispatch_confirm'
          ? '派发船员确认'
          : '澄清提问';

    const highRisk = useMemo(
      () => ask.kind === 'permission' && isHighRiskPermission(ask),
      [ask],
    );

    const resolutionMeta = useMemo(
      () => (isHistory ? describeHistoryResolution(ask) : null),
      [ask, isHistory],
    );

    const isCrewSource = Boolean(jam && jam.role === 'crew');
    const canSubmitClarify = Boolean(clarifyReply.trim() || selectedOptionId);
    const captainStatus = captain
      ? getCaptainAvatarStatus(captain, captainJam, captainLiveAsks)
      : undefined;

    return (
      <article
        ref={registerElement}
        className={`v2-card ask-card capy-inbox-card ${isFocused ? 'is-focused' : ''} ${isHistory ? 'is-history' : ''}`}
        tabIndex={-1}
        onClick={onFocus}
      >
        {/* Header Row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          {captain && (
            <CaptainAvatar
              avatar={captain.avatar}
              name={captain.alias}
              accentColor={captain.accentColor}
              status={captainStatus}
              size={22}
            />
          )}
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>
            {captain?.alias || jam?.code || ask.jamId.slice(0, 8)}
          </span>
          {isCrewSource && jam && (
            <span className="badge primary" style={{ fontFamily: 'var(--font-code)', fontSize: 10.5 }}>
              {jam.code}
            </span>
          )}
          <span className={`badge ${ask.kind === 'permission' ? 'warning' : 'primary'}`}>
            <IconShield size={11} />
            <span style={{ marginLeft: 3 }}>{kindLabel}</span>
          </span>
          {highRisk && !isHistory && (
            <span className="badge danger inbox-risk-badge" title="涉及高危命令或敏感路径，需逐项确认">
              <IconAlertTriangle size={11} />
              <span>高危确认</span>
            </span>
          )}
          {resolutionMeta && (
            <span className={`badge ${resolutionMeta.badgeClass}`}>
              {resolutionMeta.label}
            </span>
          )}
          <span
            className="mask-fade-r"
            style={{ fontSize: 13.5, fontWeight: 600, flex: 1, minWidth: 140 }}
            title={ask.title}
          >
            {ask.title || '需要你确认'}
          </span>
          <span style={{ fontSize: 11.5, color: 'var(--fg-tertiary)', flexShrink: 0 }}>
            {formatRelativeTime(isHistory ? ask.resolvedAt || ask.createdAt : ask.createdAt)}
          </span>
          <button
            type="button"
            className="btn sm"
            onClick={(e) => {
              e.stopPropagation();
              onOpenJam(captainId, ask.jamId);
            }}
          >
            <IconThread size={12} />
            <span>{isCrewSource ? '围观船员' : '跳回船长'}</span>
          </button>
        </div>

        {/* Markdown Description */}
        {ask.description && (
          <div className="inbox-ask-markdown">
            <Markdown
              text={ask.description}
              workspacePath={captain?.defaultWorkspacePath}
              driveDir={captain?.driveDir}
              onPreviewImage={onPreviewImage}
              stateScopeKey={`inbox-ask:${ask.id}`}
            />
          </div>
        )}

        {/* Kind 1: Permission Details */}
        {ask.kind === 'permission' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {(ask.toolName || ask.command) && (
              <div className="acp-permission-target">
                {ask.toolName && (
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: 'var(--primary)',
                      marginRight: 8,
                    }}
                  >
                    {ask.toolName}
                  </span>
                )}
                {ask.command && <code>{ask.command}</code>}
              </div>
            )}

            {ask.locations && ask.locations.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {ask.locations.map((loc, idx) => (
                  <button
                    key={`${loc.path}-${idx}`}
                    type="button"
                    className="btn sm"
                    style={{ height: 24, fontFamily: 'var(--font-code)', fontSize: 11.5 }}
                    title={`打开 ${loc.path}`}
                    onClick={() => void bridge.openFileInHost(loc.path)}
                  >
                    <IconFile size={11.5} />
                    <span>
                      {loc.path}
                      {loc.line ? `:${loc.line}` : ''}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {ask.diffPreview && diffLines.length > 0 && (
              <div
                className="ask-diff-box"
                style={{
                  border: '1px solid var(--border-secondary)',
                  borderRadius: 9,
                  overflow: 'hidden',
                  background: 'var(--bg-secondary)',
                }}
              >
                <div
                  className="ask-diff-file"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '5px 10px',
                    fontSize: 11.5,
                    fontFamily: 'var(--font-code)',
                    color: 'var(--fg-secondary)',
                    borderBottom: '1px solid var(--border-secondary)',
                  }}
                >
                  <IconFile size={12} />
                  <span className="mask-fade-r">{ask.diffPreview.path}</span>
                </div>
                <div
                  style={{
                    maxHeight: 200,
                    overflowY: 'auto',
                    fontFamily: 'var(--font-code)',
                    fontSize: 11.5,
                    lineHeight: 1.5,
                  }}
                >
                  {diffLines.map((ln, idx) => (
                    <div
                      key={idx}
                      className={`diff-line ${ln.kind === 'ctx' ? '' : ln.kind}`}
                      style={{
                        padding: '1px 10px',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-all',
                        background:
                          ln.kind === 'add'
                            ? 'var(--diff-add-wash)'
                            : ln.kind === 'del'
                              ? 'var(--diff-del-wash)'
                              : 'transparent',
                        color:
                          ln.kind === 'add'
                            ? 'var(--diff-add)'
                            : ln.kind === 'del'
                              ? 'var(--diff-del)'
                              : 'var(--fg-primary)',
                      }}
                    >
                      {ln.text || ' '}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {!isHistory && (
              <input
                className="field-input"
                placeholder="审批备注（可选）"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            )}
          </div>
        )}

        {/* Kind 2: Dispatch Confirm */}
        {ask.kind === 'dispatch_confirm' && ask.dispatchPayload && (
          <div
            className="ask-dispatch-list"
            style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
          >
            {ask.dispatchPayload.reason && (
              <div style={{ fontSize: 12, color: 'var(--fg-secondary)' }}>
                派发原因：{ask.dispatchPayload.reason}
              </div>
            )}
            {ask.dispatchPayload.tasks.map((t, idx) => (
              <div
                key={`${t.title}-${idx}`}
                className="ask-dispatch-item"
                style={{
                  padding: '9px 11px',
                  borderRadius: 9,
                  border: '1px solid var(--border-secondary)',
                  background: 'var(--bg-secondary)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{t.title}</span>
                  {t.tier && CREW_TIER_META[t.tier] && (
                    <span
                      className={`badge ${t.tier === 'complex' ? 'warning' : 'primary'}`}
                      title={CREW_TIER_META[t.tier].desc}
                      style={{ fontSize: 10.5 }}
                    >
                      {CREW_TIER_META[t.tier].label}
                    </span>
                  )}
                  {Boolean(t.useWorktree) && (
                    <span className="badge primary" style={{ fontSize: 10.5 }}>
                      <IconBranch size={10} />
                      <span style={{ marginLeft: 3 }}>Worktree 隔离</span>
                    </span>
                  )}
                  {t.model && (
                    <span className="badge" style={{ fontFamily: 'var(--font-code)', fontSize: 10.5 }}>
                      {t.model}
                    </span>
                  )}
                </div>
                {t.tierReason && (
                  <div style={{ fontSize: 11.5, color: 'var(--fg-secondary)' }}>
                    派发判难：{t.tierReason}
                  </div>
                )}
                {t.brief && (
                  <div style={{ fontSize: 12, color: 'var(--fg-secondary)', whiteSpace: 'pre-wrap' }}>
                    {t.brief}
                  </div>
                )}
                {t.workspacePath && (
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      fontSize: 11,
                      color: 'var(--fg-tertiary)',
                      fontFamily: 'var(--font-code)',
                    }}
                  >
                    <IconFolder size={11} />
                    <span>{t.workspacePath}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Kind 3: Clarify */}
        {ask.kind === 'clarify' && !isHistory && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {ask.options && ask.options.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {ask.options.map((opt) => {
                  const active = selectedOptionId === opt.optionId;
                  return (
                    <button
                      key={opt.optionId}
                      type="button"
                      className={`btn sm ${active ? 'primary' : ''}`}
                      title={opt.description || opt.name}
                      disabled={busy}
                      onClick={() => setSelectedOptionId(active ? null : opt.optionId)}
                    >
                      {opt.name}
                    </button>
                  );
                })}
              </div>
            )}
            {selectedClarifyOpt?.description && (
              <div style={{ fontSize: 11.5, color: 'var(--fg-tertiary)' }}>
                已选说明：{selectedClarifyOpt.description}
              </div>
            )}
            <input
              className="field-input"
              placeholder="输入你的回复或补充决定（Enter 提交）…"
              value={clarifyReply}
              disabled={busy}
              onChange={(e) => setClarifyReply(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSubmitClarify && !busy) {
                  e.preventDefault();
                  void respond({
                    optionId: selectedOptionId || undefined,
                    text: clarifyReply.trim() || undefined,
                  });
                }
              }}
            />
          </div>
        )}

        {/* History Resolution Detail */}
        {isHistory ? (
          resolutionMeta?.detail && (
            <div className="inbox-history-note">
              <span>处理记录：{resolutionMeta.detail}</span>
            </div>
          )
        ) : (
          /* Action Footer */
          <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {ask.kind === 'clarify' && !canSubmitClarify && (
              <span style={{ fontSize: 11.5, color: 'var(--fg-tertiary)', marginRight: 'auto' }}>
                请选择上方选项或输入回复后再提交
              </span>
            )}
            <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void dismiss()}>
              忽略
            </button>

            {ask.kind === 'permission' &&
              (ask.options && ask.options.length > 0 ? (
                ask.options.map((opt, idx) => {
                  const decision = inferOptionDecision(opt);
                  const always = isAlwaysOption(opt);
                  const label = formatOptionLabel(opt, decision);
                  const defaultApprove = pickDefaultApproveOption(ask);
                  const isDefaultPrimary = defaultApprove?.optionId === opt.optionId || (idx === 0 && !defaultApprove);
                  return (
                    <button
                      key={opt.optionId}
                      type="button"
                      className={`btn sm ${
                        decision === 'deny' ? 'danger' : always ? '' : 'primary'
                      }`}
                      title={always ? '本次会话内自动放行同类操作' : opt.description || label}
                      disabled={busy}
                      onClick={() =>
                        void respond({
                          decision,
                          optionId: opt.optionId,
                          note: note.trim() || undefined,
                        })
                      }
                    >
                      <span>{label}</span>
                      {isDefaultPrimary && isFocused && <kbd className="ask-kbd">{formatAltShortcut('1')}</kbd>}
                    </button>
                  );
                })
              ) : (
                <>
                  <button
                    type="button"
                    className="btn sm danger"
                    disabled={busy}
                    onClick={() => void respond({ decision: 'deny', note: note.trim() || undefined })}
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={busy}
                    onClick={() =>
                      void respond({ decision: 'approve', note: note.trim() || undefined })
                    }
                  >
                    <span>允许一次</span>
                    {isFocused && <kbd className="ask-kbd">{formatAltShortcut('1')}</kbd>}
                  </button>
                </>
              ))}

            {ask.kind === 'dispatch_confirm' && (
              <>
                <button
                  type="button"
                  className="btn sm danger"
                  disabled={busy}
                  onClick={() => void respond({ decision: 'deny' })}
                >
                  取消派发
                </button>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busy}
                  onClick={() => void respond({ decision: 'approve' })}
                >
                  <IconCheck size={12} />
                  <span>
                    一键批准派发
                    {ask.dispatchPayload?.tasks?.length
                      ? ` (${ask.dispatchPayload.tasks.length})`
                      : ''}
                  </span>
                  {isFocused && <kbd className="ask-kbd">{formatAltShortcut('1')}</kbd>}
                </button>
              </>
            )}

            {ask.kind === 'clarify' && (
              <button
                type="button"
                className="btn sm primary"
                disabled={busy || !canSubmitClarify}
                onClick={() => {
                  if (!canSubmitClarify) return;
                  void respond({
                    optionId: selectedOptionId || undefined,
                    text: clarifyReply.trim() || undefined,
                  });
                }}
              >
                <IconSend size={12} />
                <span>提交并唤醒</span>
              </button>
            )}
          </div>
        )}
      </article>
    );
  },
);
