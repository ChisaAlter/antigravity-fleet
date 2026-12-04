import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { OverflowFadeText } from './AnchoredPortalMenu';
import { registerEscapeHandler } from './overlayEscapeStack';
import {
  IconCheck,
  IconChevLeft,
  IconChevRight,
  IconPlus,
  IconSearch,
} from '../Icons';

export interface PanePickerItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  checked?: boolean;
  badge?: string;
  shortcut?: string;
  description?: string;
  keywords?: string[];
  disabled?: boolean;
  onSelect: () => void;
}

export interface PanePickerDrilldown {
  id: string;
  label: string;
  icon: React.ReactNode;
  count: number;
  searchPlaceholder?: string;
  emptyText?: string;
  items: PanePickerItem[];
}

export interface PanePickerSubagentItem {
  id: string;
  code: string;
  description: string;
  icon: React.ReactNode;
  checked?: boolean;
  badge?: React.ReactNode;
  unread?: boolean;
  onSelect: () => void;
  onSplit?: () => void;
}

export interface PaneAddMenuProps {
  title: string;
  triggerTitle?: string;
  triggerLabel?: string;
  surfaces: PanePickerItem[];
  quickActions?: PanePickerItem[];
  drilldownGroupLabel?: string;
  drilldowns?: PanePickerDrilldown[];
  subagentsLabel?: string;
  subagents?: PanePickerSubagentItem[];
  subagentsEmptyText?: string;
}

interface PickerCoords {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

interface FlatRowAction {
  key: string;
  onSelect: () => void;
}

function matchesSearch(query: string, ...fields: Array<string | undefined>): boolean {
  if (!query) return true;
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = fields
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return terms.every((t) => haystack.includes(t));
}

export const PaneAddMenu: React.FC<PaneAddMenuProps> = React.memo(
  ({
    title,
    triggerTitle = '打开工作区视图、派发船员或切换子智能体',
    triggerLabel = '打开工作区面板或会话',
    surfaces,
    quickActions = [],
    drilldownGroupLabel = '小队',
    drilldowns = [],
    subagentsLabel = '子智能体',
    subagents,
    subagentsEmptyText = '暂无活跃子智能体',
  }) => {
    const showSubagentsSection = subagents !== undefined;
    const safeSubagents = useMemo(() => subagents ?? [], [subagents]);
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [activeDrilldownId, setActiveDrilldownId] = useState<string | null>(null);
    const [drillQuery, setDrillQuery] = useState('');
    const [highlightIndex, setHighlightIndex] = useState<number>(-1);
    const [coords, setCoords] = useState<PickerCoords | null>(null);

    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);

    const resetInternal = useCallback(() => {
      setQuery('');
      setActiveDrilldownId(null);
      setDrillQuery('');
      setHighlightIndex(-1);
    }, []);

    const closeMenu = useCallback(() => {
      setOpen(false);
      resetInternal();
    }, [resetInternal]);

    const computeCoords = useCallback((): PickerCoords | null => {
      const btn = triggerRef.current;
      if (!btn || typeof window === 'undefined') return null;
      const rect = btn.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(296, vw - 16);
      const left = Math.max(8, Math.min(rect.left, vw - width - 8));
      const spaceBelow = vh - rect.bottom - 12;
      const spaceAbove = rect.top - 12;

      if (spaceBelow < 260 && spaceAbove > spaceBelow) {
        return {
          left,
          bottom: Math.max(8, vh - rect.top + 6),
          maxHeight: Math.min(520, Math.max(220, spaceAbove)),
        };
      }
      return {
        left,
        top: Math.max(8, rect.bottom + 6),
        maxHeight: Math.min(520, Math.max(220, spaceBelow)),
      };
    }, []);

    useLayoutEffect(() => {
      if (!open) {
        setCoords(null);
        return;
      }
      setCoords(computeCoords());
    }, [open, computeCoords, activeDrilldownId]);

    useEffect(() => {
      if (!open) return;
      const raf = window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }, [open, activeDrilldownId]);

    useEffect(() => {
      if (!open) return;

      const handlePointerDown = (e: PointerEvent) => {
        const target = e.target;
        if (!(target instanceof Node)) return;
        if (triggerRef.current?.contains(target)) return;
        if (popoverRef.current?.contains(target)) return;
        closeMenu();
      };

      const unregisterEscape = registerEscapeHandler(() => {
        closeMenu();
        triggerRef.current?.focus();
        return true;
      });

      const handleResize = () => {
        setCoords(computeCoords());
      };

      const handleScroll = (e: Event) => {
        const target = e.target;
        if (!(target instanceof Node)) return;
        if (popoverRef.current?.contains(target)) return;
        if (triggerRef.current && target.contains(triggerRef.current)) {
          closeMenu();
        }
      };

      window.addEventListener('pointerdown', handlePointerDown, true);
      window.addEventListener('scroll', handleScroll, true);
      window.addEventListener('resize', handleResize);
      return () => {
        unregisterEscape();
        window.removeEventListener('pointerdown', handlePointerDown, true);
        window.removeEventListener('scroll', handleScroll, true);
        window.removeEventListener('resize', handleResize);
      };
    }, [open, closeMenu, computeCoords]);

    const activeDrilldown = useMemo(
      () => (activeDrilldownId ? drilldowns.find((d) => d.id === activeDrilldownId) ?? null : null),
      [activeDrilldownId, drilldowns],
    );

    const filteredSurfaces = useMemo(
      () =>
        surfaces.filter((s) =>
          matchesSearch(query, s.label, s.description, ...(s.keywords ?? [])),
        ),
      [surfaces, query],
    );

    const filteredQuickActions = useMemo(
      () =>
        quickActions.filter((a) =>
          matchesSearch(query, a.label, a.description, ...(a.keywords ?? [])),
        ),
      [quickActions, query],
    );

    const filteredDrilldowns = useMemo(
      () =>
        drilldowns.filter((d) => {
          if (!query.trim()) return true;
          if (matchesSearch(query, d.label)) return true;
          return d.items.some((item) =>
            matchesSearch(query, item.label, item.description, ...(item.keywords ?? [])),
          );
        }),
      [drilldowns, query],
    );

    const filteredSubagents = useMemo(
      () =>
        safeSubagents.filter((sa) => matchesSearch(query, sa.code, sa.description)),
      [safeSubagents, query],
    );

    const filteredDrilldownItems = useMemo(() => {
      if (!activeDrilldown) return [];
      return activeDrilldown.items.filter((item) =>
        matchesSearch(drillQuery, item.label, item.description, ...(item.keywords ?? [])),
      );
    }, [activeDrilldown, drillQuery]);

    const flatActions = useMemo<FlatRowAction[]>(() => {
      if (activeDrilldown) {
        return filteredDrilldownItems
          .filter((item) => !item.disabled)
          .map((item) => ({
            key: `drill-item:${item.id}`,
            onSelect: () => {
              closeMenu();
              item.onSelect();
            },
          }));
      }
      const list: FlatRowAction[] = [];
      for (const s of filteredSurfaces) {
        if (s.disabled) continue;
        list.push({
          key: `surf:${s.id}`,
          onSelect: () => {
            closeMenu();
            s.onSelect();
          },
        });
      }
      for (const qa of filteredQuickActions) {
        if (qa.disabled) continue;
        list.push({
          key: `qa:${qa.id}`,
          onSelect: () => {
            closeMenu();
            qa.onSelect();
          },
        });
      }
      for (const d of filteredDrilldowns) {
        list.push({
          key: `drill:${d.id}`,
          onSelect: () => {
            setActiveDrilldownId(d.id);
            setDrillQuery('');
            setHighlightIndex(-1);
          },
        });
      }
      for (const sa of filteredSubagents) {
        list.push({
          key: `sub:${sa.id}`,
          onSelect: () => {
            closeMenu();
            sa.onSelect();
          },
        });
      }
      return list;
    }, [
      activeDrilldown,
      closeMenu,
      filteredDrilldownItems,
      filteredDrilldowns,
      filteredQuickActions,
      filteredSubagents,
      filteredSurfaces,
    ]);

    const actionIndexMap = useMemo(() => {
      const m = new Map<string, number>();
      flatActions.forEach((a, idx) => m.set(a.key, idx));
      return m;
    }, [flatActions]);

    const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (flatActions.length === 0) return;
        setHighlightIndex((i) => (i + 1) % flatActions.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (flatActions.length === 0) return;
        setHighlightIndex((i) => (i <= 0 ? flatActions.length - 1 : i - 1));
      } else if (e.key === 'Enter') {
        if (flatActions.length === 0) return;
        e.preventDefault();
        const idx = highlightIndex >= 0 && highlightIndex < flatActions.length ? highlightIndex : 0;
        flatActions[idx]?.onSelect();
      } else if (e.key === 'Backspace' && activeDrilldown && !drillQuery) {
        e.preventDefault();
        setActiveDrilldownId(null);
        setHighlightIndex(-1);
      }
    };

    const hasRootMatches =
      filteredSurfaces.length > 0 ||
      filteredQuickActions.length > 0 ||
      filteredDrilldowns.length > 0 ||
      filteredSubagents.length > 0 ||
      (showSubagentsSection && !query.trim() && safeSubagents.length === 0);

    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          className="capy-pane-add-btn"
          data-open={open ? 'true' : undefined}
          title={triggerTitle}
          aria-label={triggerLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            if (open) closeMenu();
            else setOpen(true);
          }}
        >
          <IconPlus size={14} />
        </button>

        {open &&
          coords &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={popoverRef}
              role="dialog"
              aria-label={`${title} 窗格导航`}
              className="capy-pane-picker"
              style={{
                left: coords.left,
                maxHeight: coords.maxHeight,
                ...(coords.top !== undefined ? { top: coords.top } : {}),
                ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
              }}
            >
              {activeDrilldown ? (
                <>
                  <div className="capy-pane-picker-head">
                    <button
                      type="button"
                      className="capy-pane-picker-back"
                      onClick={() => {
                        setActiveDrilldownId(null);
                        setDrillQuery('');
                        setHighlightIndex(-1);
                      }}
                    >
                      <IconChevLeft size={13} />
                      <span>{activeDrilldown.label}</span>
                      <span className="capy-pane-picker-count">{activeDrilldown.count}</span>
                    </button>
                    <div className="capy-pane-picker-search">
                      <IconSearch size={13} className="capy-pane-picker-search-icon" />
                      <input
                        ref={searchInputRef}
                        type="text"
                        className="capy-pane-picker-input"
                        value={drillQuery}
                        placeholder={activeDrilldown.searchPlaceholder || '搜索'}
                        aria-label={activeDrilldown.searchPlaceholder || '搜索'}
                        onChange={(e) => {
                          setDrillQuery(e.target.value);
                          setHighlightIndex(-1);
                        }}
                        onKeyDown={handleSearchKeyDown}
                      />
                    </div>
                  </div>
                  <div className="capy-pane-picker-body">
                    {filteredDrilldownItems.length === 0 ? (
                      <div className="capy-pane-picker-empty">
                        {drillQuery.trim()
                          ? '未找到匹配项'
                          : activeDrilldown.emptyText || '暂无条目'}
                      </div>
                    ) : (
                      filteredDrilldownItems.map((item) => {
                        const rowIdx = actionIndexMap.get(`drill-item:${item.id}`) ?? -1;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            disabled={item.disabled}
                            className={`capy-pane-picker-item ${
                              item.description ? 'is-rich' : ''
                            } ${highlightIndex === rowIdx && rowIdx >= 0 ? 'is-highlighted' : ''}`}
                            onMouseEnter={() => rowIdx >= 0 && setHighlightIndex(rowIdx)}
                            onClick={() => {
                              closeMenu();
                              item.onSelect();
                            }}
                          >
                            <div className="capy-pane-picker-row">
                              <span className="capy-pane-picker-icon">{item.icon}</span>
                              <OverflowFadeText className="capy-pane-picker-label">
                                {item.label}
                              </OverflowFadeText>
                              {item.badge && (
                                <span className="capy-pane-picker-count">{item.badge}</span>
                              )}
                              {item.checked && (
                                <span className="capy-pane-picker-check">
                                  <IconCheck size={13} />
                                </span>
                              )}
                            </div>
                            {item.description && (
                              <OverflowFadeText as="div" className="capy-pane-picker-desc">
                                {item.description}
                              </OverflowFadeText>
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="capy-pane-picker-head">
                    <OverflowFadeText as="div" className="capy-pane-picker-title">
                      {title}
                    </OverflowFadeText>
                    <div className="capy-pane-picker-search">
                      <IconSearch size={13} className="capy-pane-picker-search-icon" />
                      <input
                        ref={searchInputRef}
                        type="text"
                        className="capy-pane-picker-input"
                        value={query}
                        placeholder="搜索"
                        aria-label="搜索工作区面板、会话或子智能体"
                        onChange={(e) => {
                          setQuery(e.target.value);
                          setHighlightIndex(-1);
                        }}
                        onKeyDown={handleSearchKeyDown}
                      />
                    </div>
                  </div>

                  <div className="capy-pane-picker-body">
                    {!hasRootMatches && (
                      <div className="capy-pane-picker-empty">未找到匹配「{query}」的选项</div>
                    )}

                    {filteredSurfaces.length > 0 && (
                      <div className="capy-pane-picker-group">
                        {filteredSurfaces.map((item) => {
                          const rowIdx = actionIndexMap.get(`surf:${item.id}`) ?? -1;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              disabled={item.disabled}
                              className={`capy-pane-picker-item ${
                                highlightIndex === rowIdx && rowIdx >= 0 ? 'is-highlighted' : ''
                              }`}
                              onMouseEnter={() => rowIdx >= 0 && setHighlightIndex(rowIdx)}
                              onClick={() => {
                                closeMenu();
                                item.onSelect();
                              }}
                            >
                              <div className="capy-pane-picker-row">
                                <span className="capy-pane-picker-icon">{item.icon}</span>
                                <OverflowFadeText className="capy-pane-picker-label">
                                  {item.label}
                                </OverflowFadeText>
                                {item.badge && (
                                  <span className="capy-pane-picker-count">{item.badge}</span>
                                )}
                                {item.shortcut && (
                                  <span className="capy-pane-picker-shortcut">{item.shortcut}</span>
                                )}
                                {item.checked && (
                                  <span className="capy-pane-picker-check">
                                    <IconCheck size={13} />
                                  </span>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {filteredQuickActions.length > 0 && (
                      <>
                        {filteredSurfaces.length > 0 && <div className="capy-menu-divider" />}
                        <div className="capy-pane-picker-group">
                          {filteredQuickActions.map((qa) => {
                            const rowIdx = actionIndexMap.get(`qa:${qa.id}`) ?? -1;
                            return (
                              <button
                                key={qa.id}
                                type="button"
                                disabled={qa.disabled}
                                className={`capy-pane-picker-item ${
                                  highlightIndex === rowIdx && rowIdx >= 0 ? 'is-highlighted' : ''
                                }`}
                                onMouseEnter={() => rowIdx >= 0 && setHighlightIndex(rowIdx)}
                                onClick={() => {
                                  closeMenu();
                                  qa.onSelect();
                                }}
                              >
                                <div className="capy-pane-picker-row">
                                  <span className="capy-pane-picker-icon">{qa.icon}</span>
                                  <OverflowFadeText className="capy-pane-picker-label">
                                    {qa.label}
                                  </OverflowFadeText>
                                  {qa.shortcut && (
                                    <span className="capy-pane-picker-shortcut">{qa.shortcut}</span>
                                  )}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </>
                    )}

                    {filteredDrilldowns.length > 0 && (
                      <>
                        <div className="capy-menu-divider" />
                        <div className="capy-pane-picker-section">{drilldownGroupLabel}</div>
                        <div className="capy-pane-picker-group">
                          {filteredDrilldowns.map((d) => {
                            const rowIdx = actionIndexMap.get(`drill:${d.id}`) ?? -1;
                            return (
                              <button
                                key={d.id}
                                type="button"
                                className={`capy-pane-picker-item ${
                                  highlightIndex === rowIdx && rowIdx >= 0 ? 'is-highlighted' : ''
                                }`}
                                onMouseEnter={() => rowIdx >= 0 && setHighlightIndex(rowIdx)}
                                onClick={() => {
                                  setActiveDrilldownId(d.id);
                                  setDrillQuery('');
                                  setHighlightIndex(-1);
                                }}
                              >
                                <div className="capy-pane-picker-row">
                                  <span className="capy-pane-picker-icon">{d.icon}</span>
                                  <OverflowFadeText className="capy-pane-picker-label">
                                    {d.label}
                                  </OverflowFadeText>
                                  <span className="capy-pane-picker-count">{d.count}</span>
                                  <IconChevRight size={12} className="capy-pane-picker-chev" />
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </>
                    )}

                    {showSubagentsSection &&
                      (filteredSubagents.length > 0 || (!query.trim() && safeSubagents.length === 0)) && (
                      <>
                        <div className="capy-menu-divider" />
                        <div className="capy-pane-picker-section">{subagentsLabel}</div>
                        {filteredSubagents.length === 0 ? (
                          <div className="capy-pane-picker-empty">{subagentsEmptyText}</div>
                        ) : (
                          <div className="capy-pane-picker-group">
                            {filteredSubagents.map((sa) => {
                              const rowIdx = actionIndexMap.get(`sub:${sa.id}`) ?? -1;
                              return (
                                <div
                                  key={sa.id}
                                  className={`capy-pane-picker-item is-rich is-split-row ${
                                    highlightIndex === rowIdx && rowIdx >= 0 ? 'is-highlighted' : ''
                                  }`}
                                  onMouseEnter={() => rowIdx >= 0 && setHighlightIndex(rowIdx)}
                                >
                                  <button
                                    type="button"
                                    className="capy-pane-picker-item-main"
                                    onClick={() => {
                                      closeMenu();
                                      sa.onSelect();
                                    }}
                                  >
                                    <div className="capy-pane-picker-row">
                                      <span className="capy-pane-picker-icon">{sa.icon}</span>
                                      <OverflowFadeText className="capy-pane-picker-label">
                                        {sa.code}
                                      </OverflowFadeText>
                                      {sa.badge}
                                      {sa.unread && (
                                        <span className="unread-blue-dot" aria-label="未读" />
                                      )}
                                      {sa.checked && (
                                        <span className="capy-pane-picker-check">
                                          <IconCheck size={13} />
                                        </span>
                                      )}
                                    </div>
                                    {sa.description && (
                                      <OverflowFadeText as="div" className="capy-pane-picker-desc">
                                        {sa.description}
                                      </OverflowFadeText>
                                    )}
                                  </button>
                                  <div className="capy-pane-picker-row-trail">
                                    <IconChevRight size={12} className="capy-pane-picker-chev" />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </>
              )}
            </div>,
            document.body,
          )}
      </>
    );
  },
);
