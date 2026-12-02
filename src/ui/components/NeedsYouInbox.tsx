import React, { useEffect, useMemo, useState } from 'react';
import {
  CREW_TIER_META,
  findAvatarPreset,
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
import { formatShortcut } from '../platform';
import {
  CaptainAvatar,
  formatRelativeTime,
  IconBranch,
  IconCheck,
  IconFile,
  IconFolder,
  IconInbox,
  IconSend,
  IconShield,
  IconSidebar,
  IconThread,
} from './Icons';

export interface NeedsYouInboxProps {
  captains: CaptainMeta[];
  jams: Jam[];
  asks: PendingAsk[];
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenJam: (captainId: CaptainId, jamId: JamId) => void;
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

export const NeedsYouInbox: React.FC<NeedsYouInboxProps> = ({
  captains,
  jams,
  asks,
  sidebarOpen,
  onToggleSidebar,
  onOpenJam,
}) => {
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const captainsById = useMemo(() => new Map(captains.map((c) => [c.jamId, c])), [captains]);
  const jamsById = useMemo(() => new Map(jams.map((j) => [j.id, j])), [jams]);

  const liveAsks = useMemo(
    () =>
      asks
        .filter((a) => a.status === 'live')
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [asks],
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
      {/* Unified 44px Internal Card Header (matches SettingsView & CaptainWorkspace 1:1) */}
      <header className="capy-card-header">
        {!sidebarOpen && (
          <button
            type="button"
            className="capy-header-icon-btn"
            title={`展开左侧栏 (${formatShortcut('B')})`}
            aria-label="展开左侧栏"
            onClick={onToggleSidebar}
          >
            <IconSidebar size={15} />
          </button>
        )}
        <IconInbox size={15} />
        <span style={{ fontSize: 14, fontWeight: 550 }}>待你审批</span>
        <span className={`badge ${liveAsks.length > 0 ? 'warning' : ''}`}>{liveAsks.length}</span>
      </header>

      {/* Main Scrollable Feed */}
      <div
        className="v2-page"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '20px 24px 36px',
        }}
      >
        <div
          style={{
            maxWidth: 840,
            margin: '0 auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          {errorMsg && <div className="error-banner">{errorMsg}</div>}

          {liveAsks.length === 0 ? (
            <div className="rp-empty-state" style={{ padding: '48px 24px', marginTop: 20 }}>
              <div className="rp-empty-icon">
                <IconCheck size={20} />
              </div>
              <div className="rp-empty-title">当前没有待你审批的事项</div>
              <div className="rp-empty-desc">
                当任意船长或后台船员请求工具权限审批、派发确认或发起澄清提问时，都会第一时间集中显示在这里。
              </div>
            </div>
          ) : (
            liveAsks.map((ask) => {
              const jam = jamsById.get(ask.jamId);
              const captainId = ask.captainId || jam?.captainId || ask.jamId;
              const captain = captainsById.get(captainId);
              return (
                <AskInboxCard
                  key={ask.id}
                  ask={ask}
                  jam={jam}
                  captain={captain}
                  captainId={captainId}
                  onOpenJam={onOpenJam}
                  onError={setErrorMsg}
                />
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};

const AskInboxCard: React.FC<{
  ask: PendingAsk;
  jam?: Jam;
  captain?: CaptainMeta;
  captainId: CaptainId;
  onOpenJam: (captainId: CaptainId, jamId: JamId) => void;
  onError: (msg: string | null) => void;
}> = ({ ask, jam, captain, captainId, onOpenJam, onError }) => {
  const [note, setNote] = useState('');
  const [clarifyReply, setClarifyReply] = useState('');
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setNote('');
    setClarifyReply('');
    setSelectedOptionId(null);
  }, [ask.id]);

  const respond = async (answer: AskAnswer) => {
    if (ask.kind === 'clarify' && !answer.optionId && !answer.text?.trim()) {
      onError('请先选择一个预设选项或输入回复内容');
      return;
    }
    setBusy(true);
    onError(null);
    try {
      await bridge.respondAsk(ask.id, answer);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const dismiss = async () => {
    setBusy(true);
    onError(null);
    try {
      await bridge.dismissAsk(ask.id, '收件箱忽略');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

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

  const preset = captain ? findAvatarPreset(captain.avatar) : null;
  const isCrewSource = Boolean(jam && jam.role === 'crew');
  const canSubmitClarify = Boolean(clarifyReply.trim() || selectedOptionId);

  return (
    <article
      className="v2-card ask-card"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '14px 16px',
        borderRadius: 12,
        border: '1px solid var(--border-secondary)',
        background: 'var(--bg-primary)',
      }}
    >
      {/* Header Row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
        {captain && (
          <span style={{ display: 'inline-flex', color: preset?.color }}>
            <CaptainAvatar avatar={captain.avatar} name={captain.alias} size={22} />
          </span>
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
        <span
          className="mask-fade-r"
          style={{ fontSize: 13.5, fontWeight: 600, flex: 1, minWidth: 140 }}
          title={ask.title}
        >
          {ask.title || '需要你确认'}
        </span>
        <span style={{ fontSize: 11.5, color: 'var(--fg-tertiary)', flexShrink: 0 }}>
          {formatRelativeTime(ask.createdAt)}
        </span>
        <button
          type="button"
          className="btn sm"
          onClick={() => onOpenJam(captainId, ask.jamId)}
        >
          <IconThread size={12} />
          <span>{isCrewSource ? '围观船员' : '跳回船长'}</span>
        </button>
      </div>

      {/* Description */}
      {ask.description && (
        <div
          style={{
            fontSize: 12.5,
            color: 'var(--fg-secondary)',
            whiteSpace: 'pre-wrap',
            lineHeight: 1.5,
          }}
        >
          {ask.description}
        </div>
      )}

      {/* Kind 1: Permission Details (Command + Locations + Highlighted Diff Preview) */}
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

          <input
            className="field-input"
            placeholder="审批备注（可选）"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      )}

      {/* Kind 2: Dispatch Confirm (Planned Crew Task List) */}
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

      {/* Kind 3: Clarify Structured Options + Freeform Reply (strictly forbids empty submit) */}
      {ask.kind === 'clarify' && (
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

      {/* Action Footer */}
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
            ask.options.map((opt) => {
              const decision = inferOptionDecision(opt);
              const always = isAlwaysOption(opt);
              const label = formatOptionLabel(opt, decision);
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
                  {label}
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
                允许一次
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
    </article>
  );
};
