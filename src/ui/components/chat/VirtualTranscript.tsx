import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  stripMarkdownForPreview,
  type AssistantEventPayload,
  type EventRecord,
  type JamId,
  type MessageEventPayload,
} from '../../../shared/protocol';

// ============================================================================
// Constants & Incremental Minimap Anchor Index Cache
// ============================================================================

export const VIRTUAL_TRANSCRIPT_THRESHOLD = 32;
const DEFAULT_ITEM_GAP_PX = 16;
const DEFAULT_OVERSCAN_PX = 240;
const DEFAULT_ESTIMATED_HEIGHT_PX = 136;
const MIN_OVERSCAN_ITEMS = 2;
const TAIL_MOUNT_COUNT = 6;
const MAX_MINIMAP_CACHE_ENTRIES = 6000;

export interface MinimapEntry {
  id: string;
  kind: 'user' | 'assistant' | 'heading' | 'card';
  label: string;
  itemIndex: number;
}

interface CachedTurnAnchors {
  seq: number;
  textHash: string;
  previewLabel: string;
}

export interface MinimapIndexCache {
  entries: Map<string, CachedTurnAnchors>;
}

export function createMinimapIndexCache(): MinimapIndexCache {
  return { entries: new Map() };
}

/** Fast deterministic FNV-1a 32-bit hash + length fingerprint for incremental invalidation. */
function computeTextHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

export type MinimapTranscriptItem =
  | {
      kind: 'assistant_turn';
      key: string;
      events: EventRecord[];
    }
  | {
      kind: 'single';
      key: string;
      event: EventRecord;
    };

type ExtendedAssistantPayload = Partial<AssistantEventPayload>;

function pruneMinimapCache(cache: MinimapIndexCache): void {
  if (cache.entries.size <= MAX_MINIMAP_CACHE_ENTRIES) return;
  const excess = cache.entries.size - MAX_MINIMAP_CACHE_ENTRIES;
  let removed = 0;
  for (const key of cache.entries.keys()) {
    cache.entries.delete(key);
    removed++;
    if (removed >= excess) break;
  }
}

/**
 * Incrementally build Minimap entries, caching `extractMarkdownAnchors` + `stripMarkdownForPreview`
 * results per `(seq, textHash)` so new streaming chunks or messages do not rescan thousands of turns.
 */
export function buildIncrementalMinimapEntries(
  items: ReadonlyArray<MinimapTranscriptItem>,
  jamId: JamId,
  cache: MinimapIndexCache,
): MinimapEntry[] {
  const entries: MinimapEntry[] = [];

  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex];
    if (item.kind === 'assistant_turn') {
      const first = item.events[0];
      if (!first) continue;
      const turnAnchorId = `ev-${jamId}-${first.seq}`;
      const textSegments: string[] = [];
      for (const ev of item.events) {
        const p = ev.payload as ExtendedAssistantPayload | undefined;
        if (!p?.blocks) continue;
        for (const b of p.blocks) {
          if (b?.type === 'text' && b.text?.trim()) {
            textSegments.push(b.text);
          }
        }
      }
      const rawCombined = textSegments.join('\n\n').trim();
      const cleanedCombined = rawCombined.replace(/^\[SILENT\]\s*/i, '').trim();
      const textHash = computeTextHash(cleanedCombined);
      const cacheKey = `${jamId}:a:${first.seq}`;

      let cached = cache.entries.get(cacheKey);
      if (!cached || cached.seq !== first.seq || cached.textHash !== textHash) {
        const previewLabel = stripMarkdownForPreview(cleanedCombined, 44) || '助手回复';
        cached = {
          seq: first.seq,
          textHash,
          previewLabel,
        };
        cache.entries.set(cacheKey, cached);
      }

      entries.push({
        id: turnAnchorId,
        kind: 'assistant',
        label: cached.previewLabel,
        itemIndex,
      });
    } else if (item.event.type === 'message') {
      const p = item.event.payload as Partial<MessageEventPayload> | undefined;
      if (p?.actor?.type === 'user') {
        const rawText = p.text || '用户消息';
        const textHash = computeTextHash(rawText);
        const seq = item.event.seq;
        const cacheKey = `${jamId}:u:${seq}`;

        let cached = cache.entries.get(cacheKey);
        if (!cached || cached.seq !== seq || cached.textHash !== textHash) {
          cached = {
            seq,
            textHash,
            previewLabel: stripMarkdownForPreview(rawText, 44) || '用户消息',
          };
          cache.entries.set(cacheKey, cached);
        }

        entries.push({
          id: `ev-${jamId}-${seq}`,
          kind: 'user',
          label: cached.previewLabel,
          itemIndex,
        });
      }
    }
  }

  pruneMinimapCache(cache);
  return entries;
}

// ============================================================================
// Dynamic Virtualized Transcript
// ============================================================================

export interface VirtualTranscriptItemMeta {
  key: string;
  estimatedHeight?: number;
}

export interface VirtualTranscriptHandle {
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  scrollToAnchor: (anchorId: string, targetItemIndex?: number) => boolean;
  cancelScroll: () => void;
  getMountedRange: () => { start: number; end: number; total: number };
}

export interface VirtualTranscriptProps<T extends VirtualTranscriptItemMeta> {
  items: T[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  isNearBottomRef: React.MutableRefObject<boolean>;
  isProgrammaticScrollRef: React.MutableRefObject<boolean>;
  threshold?: number;
  itemGap?: number;
  overscanPx?: number;
  onScrollSettlement?: () => void;
  renderItem: (item: T, index: number) => React.ReactNode;
}

interface WindowRange {
  start: number;
  end: number;
}

function getFallbackItemHeight(item: VirtualTranscriptItemMeta | undefined): number {
  if (item?.estimatedHeight && item.estimatedHeight > 0) {
    return item.estimatedHeight;
  }
  return DEFAULT_ESTIMATED_HEIGHT_PX;
}

function clampRange(start: number, end: number, total: number): WindowRange {
  if (total <= 0) return { start: 0, end: -1 };
  const s = Math.max(0, Math.min(start, total - 1));
  const e = Math.max(s, Math.min(end, total - 1));
  return { start: s, end: e };
}

function buildTailRange(total: number): WindowRange {
  if (total <= 0) return { start: 0, end: -1 };
  return {
    start: Math.max(0, total - TAIL_MOUNT_COUNT),
    end: total - 1,
  };
}

function findOffsetIndex(offsets: Float64Array, targetY: number): number {
  const count = offsets.length - 1;
  if (count <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1] >= targetY) {
      best = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return best;
}

function parseSeqFromAnchorId(anchorId: string): number | null {
  const match = /^ev-.+-(\d+)(?:-b\d+.*)?$/.exec(anchorId);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
}

function VirtualTranscriptInner<T extends VirtualTranscriptItemMeta>(
  props: VirtualTranscriptProps<T>,
  ref: React.ForwardedRef<VirtualTranscriptHandle>,
) {
  const {
    items,
    scrollContainerRef,
    isNearBottomRef,
    isProgrammaticScrollRef,
    threshold = VIRTUAL_TRANSCRIPT_THRESHOLD,
    itemGap = DEFAULT_ITEM_GAP_PX,
    overscanPx = DEFAULT_OVERSCAN_PX,
    onScrollSettlement,
    renderItem,
  } = props;

  const isVirtualized = items.length > threshold;
  const listRef = useRef<HTMLDivElement>(null);
  const nonVirtListRef = useRef<HTMLDivElement>(null);
  const heightCacheRef = useRef<Map<string, number>>(new Map());
  const nodeToKeyRef = useRef<Map<Element, string>>(new Map());
  const keyToNodeRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  const [range, setRange] = useState<WindowRange>(() => buildTailRange(items.length));
  const rangeRef = useRef<WindowRange>(range);
  rangeRef.current = range;

  const [layoutVersion, setLayoutVersion] = useState(0);
  const prevItemsMetaRef = useRef<{ length: number; firstKey: string | null }>({
    length: items.length,
    firstKey: items[0]?.key ?? null,
  });

  const scrollRafRef = useRef<number | null>(null);
  const measureRafRef = useRef<number | null>(null);
  const autoBottomRafRef = useRef<number | null>(null);
  const jumpRafRef = useRef<number | null>(null);
  const smoothTimerRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<{ anchorId: string; itemIndex: number } | null>(null);
  const pendingBottomScrollRef = useRef<boolean>(false);
  const pinBottomOnLayoutRef = useRef<boolean>(false);

  const itemsRef = useRef(items);
  itemsRef.current = items;

  const cancelActiveNavigation = useCallback(() => {
    if (jumpRafRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = null;
    }
    if (autoBottomRafRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(autoBottomRafRef.current);
      autoBottomRafRef.current = null;
    }
    if (smoothTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(smoothTimerRef.current);
      smoothTimerRef.current = null;
    }
    pendingJumpRef.current = null;
    pendingBottomScrollRef.current = false;
    pinBottomOnLayoutRef.current = false;
  }, []);

  const scheduleAutoBottomPin = useCallback(() => {
    if (autoBottomRafRef.current !== null || typeof window === 'undefined') return;
    autoBottomRafRef.current = window.requestAnimationFrame(() => {
      autoBottomRafRef.current = null;
      const cur = scrollContainerRef.current;
      if (
        cur &&
        isNearBottomRef.current &&
        (!isProgrammaticScrollRef.current || pendingBottomScrollRef.current)
      ) {
        cur.scrollTop = cur.scrollHeight;
      }
    });
  }, [scrollContainerRef, isNearBottomRef, isProgrammaticScrollRef]);

  useEffect(() => {
    return () => {
      cancelActiveNavigation();
      if (scrollRafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
      if (measureRafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(measureRafRef.current);
      }
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
    };
  }, [cancelActiveNavigation]);

  // Prefix sum array (length = items.length + 1), rebuilt in microseconds on layoutVersion or items change
  const offsets = useMemo(() => {
    const n = items.length;
    const arr = new Float64Array(n + 1);
    if (!isVirtualized) return arr;
    const cache = heightCacheRef.current;
    for (let i = 0; i < n; i++) {
      const item = items[i];
      const cached = cache.get(item.key);
      const h = cached !== undefined ? cached : getFallbackItemHeight(item);
      arr[i + 1] = arr[i] + h;
    }
    return arr;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, isVirtualized, layoutVersion]);

  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;

  // Compute current visible + overscan range from scroll container metrics
  const recomputeWindowFromScroll = useCallback(() => {
    if (!isVirtualized) return;
    if (pendingJumpRef.current !== null) return;
    const container = scrollContainerRef.current;
    const listEl = listRef.current;
    const curItems = itemsRef.current;
    const curOffsets = offsetsRef.current;
    if (!container || !listEl || curItems.length === 0) return;

    const containerRect = container.getBoundingClientRect();
    const listRect = listEl.getBoundingClientRect();
    const localTop = Math.max(0, containerRect.top - listRect.top);
    const localBottom = Math.max(localTop, containerRect.bottom - listRect.top);

    const startPx = Math.max(0, localTop - overscanPx);
    const endPx = localBottom + overscanPx;

    const rawStart = findOffsetIndex(curOffsets, startPx);
    const rawEnd = findOffsetIndex(curOffsets, endPx);

    const next = clampRange(
      rawStart - MIN_OVERSCAN_ITEMS,
      rawEnd + MIN_OVERSCAN_ITEMS,
      curItems.length,
    );

    const prev = rangeRef.current;
    if (next.start !== prev.start || next.end !== prev.end) {
      rangeRef.current = next;
      setRange(next);
    }
  }, [isVirtualized, overscanPx, scrollContainerRef]);

  // Adjust window cleanly when switching into virtualized mode, prepending older items, or appending new items
  useLayoutEffect(() => {
    const prevMeta = prevItemsMetaRef.current;
    const curFirstKey = items[0]?.key ?? null;
    prevItemsMetaRef.current = { length: items.length, firstKey: curFirstKey };

    if (!isVirtualized) {
      return;
    }

    const total = items.length;
    if (prevMeta.length <= threshold) {
      const container = scrollContainerRef.current;
      let initial: WindowRange;
      if (isNearBottomRef.current) {
        initial = buildTailRange(total);
      } else {
        const scrollTop = Math.max(0, container?.scrollTop ?? 0);
        const viewH = Math.max(320, container?.clientHeight ?? 600);
        const curOffsets = offsetsRef.current;
        const startIdx = findOffsetIndex(curOffsets, Math.max(0, scrollTop - overscanPx));
        const endIdx = findOffsetIndex(curOffsets, scrollTop + viewH + overscanPx);
        initial = clampRange(startIdx - MIN_OVERSCAN_ITEMS, endIdx + MIN_OVERSCAN_ITEMS, total);
      }
      rangeRef.current = initial;
      setRange(initial);
      if (container && isNearBottomRef.current) {
        container.scrollTop = container.scrollHeight;
      }
      return;
    }

    // Detect prepended older events (e.g. loadOlderEvents) so mounted window follows the same items
    if (prevMeta.firstKey && curFirstKey && prevMeta.firstKey !== curFirstKey) {
      const shiftedIdx = items.findIndex((it) => it.key === prevMeta.firstKey);
      if (shiftedIdx > 0) {
        const shifted = clampRange(
          rangeRef.current.start + shiftedIdx,
          rangeRef.current.end + shiftedIdx,
          total,
        );
        rangeRef.current = shifted;
        setRange(shifted);
        return;
      }
    }

    if (isNearBottomRef.current) {
      const tail = buildTailRange(total);
      if (rangeRef.current.start !== tail.start || rangeRef.current.end !== tail.end) {
        rangeRef.current = tail;
        setRange(tail);
      }
      const container = scrollContainerRef.current;
      if (container && !isProgrammaticScrollRef.current) {
        container.scrollTop = container.scrollHeight;
      }
      return;
    }

    const clamped = clampRange(rangeRef.current.start, rangeRef.current.end, total);
    if (clamped.start !== rangeRef.current.start || clamped.end !== rangeRef.current.end) {
      rangeRef.current = clamped;
      setRange(clamped);
    }
  }, [items, isVirtualized, threshold, overscanPx, isNearBottomRef]);

  useLayoutEffect(() => {
    if (!isVirtualized || !pinBottomOnLayoutRef.current) return;
    pinBottomOnLayoutRef.current = false;
    const curContainer = scrollContainerRef.current;
    if (
      curContainer &&
      isNearBottomRef.current &&
      (!isProgrammaticScrollRef.current || pendingBottomScrollRef.current)
    ) {
      curContainer.scrollTop = curContainer.scrollHeight;
    }
  }, [isVirtualized, layoutVersion, scrollContainerRef, isNearBottomRef, isProgrammaticScrollRef]);

  // Shared ResizeObserver: caches real item heights & compensates scrollTop when above-viewport items resize
  useEffect(() => {
    if (!isVirtualized || typeof ResizeObserver === 'undefined') {
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      return;
    }

    const ro = new ResizeObserver((entries) => {
      const container = scrollContainerRef.current;
      const needAboveCompensate = Boolean(
        container && !isNearBottomRef.current && !pendingJumpRef.current,
      );
      let containerRect: DOMRect | undefined;
      const cache = heightCacheRef.current;
      const curItems = itemsRef.current;
      let anyChanged = false;
      let aboveViewportDelta = 0;

      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const key = nodeToKeyRef.current.get(el);
        if (!key) continue;

        const borderBox = Array.isArray(entry.borderBoxSize)
          ? entry.borderBoxSize[0]
          : entry.borderBoxSize;
        const measured =
          borderBox && borderBox.blockSize > 0
            ? borderBox.blockSize
            : entry.contentRect.height;
        if (!Number.isFinite(measured) || measured <= 0) continue;

        const idxStr = el.dataset.vtIndex;
        const idx = idxStr ? Number(idxStr) : -1;
        const prev = cache.get(key) ?? getFallbackItemHeight(idx >= 0 ? curItems[idx] : undefined);

        if (Math.abs(measured - prev) >= 0.5) {
          const delta = measured - prev;
          cache.set(key, measured);
          anyChanged = true;

          // Only compensate scrollTop if item sits strictly above viewport top and we are not sticking to bottom
          if (needAboveCompensate && container) {
            if (containerRect === undefined) {
              containerRect = container.getBoundingClientRect();
            }
            const rect = el.getBoundingClientRect();
            if (rect.top < containerRect.top - 1) {
              aboveViewportDelta += delta;
            }
          }
        }
      }

      if (!anyChanged) return;

      if (container && Math.abs(aboveViewportDelta) >= 0.5 && !isNearBottomRef.current) {
        container.scrollTop += aboveViewportDelta;
      }

      if (measureRafRef.current === null) {
        measureRafRef.current = window.requestAnimationFrame(() => {
          measureRafRef.current = null;
          if (
            isNearBottomRef.current &&
            (!isProgrammaticScrollRef.current || pendingBottomScrollRef.current)
          ) {
            if (autoBottomRafRef.current !== null) {
              window.cancelAnimationFrame(autoBottomRafRef.current);
              autoBottomRafRef.current = null;
            }
            pinBottomOnLayoutRef.current = true;
          }
          setLayoutVersion((v) => v + 1);
        });
      }
    });

    resizeObserverRef.current = ro;
    for (const [key, node] of keyToNodeRef.current.entries()) {
      nodeToKeyRef.current.set(node, key);
      ro.observe(node);
    }

    return () => {
      ro.disconnect();
      if (resizeObserverRef.current === ro) {
        resizeObserverRef.current = null;
      }
    };
  }, [isVirtualized, scrollContainerRef, isNearBottomRef, isProgrammaticScrollRef]);

  // Keep non-virtualized transcripts pinned to bottom when async Markdown/Mermaid/GenUI content grows
  useEffect(() => {
    if (isVirtualized || typeof ResizeObserver === 'undefined') return;
    const el = nonVirtListRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (
        isNearBottomRef.current &&
        (!isProgrammaticScrollRef.current || pendingBottomScrollRef.current)
      ) {
        scheduleAutoBottomPin();
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [isVirtualized, isNearBottomRef, isProgrammaticScrollRef, scheduleAutoBottomPin]);

  // Cancel programmatic/auto scroll on manual user scroll gestures (pointer, touch, wheel up, PageUp/ArrowUp)
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const interruptAutoScroll = () => {
      cancelActiveNavigation();
      isProgrammaticScrollRef.current = false;
    };
    const handleWheel = (ev: WheelEvent) => {
      if (ev.deltaY < 0) interruptAutoScroll();
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'PageUp' || ev.key === 'ArrowUp' || ev.key === 'Home') {
        const active = document.activeElement;
        if (active && container.contains(active) && !(active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement)) {
          interruptAutoScroll();
        }
      }
    };
    container.addEventListener('pointerdown', interruptAutoScroll, { passive: true });
    container.addEventListener('touchstart', interruptAutoScroll, { passive: true });
    container.addEventListener('wheel', handleWheel, { passive: true });
    window.addEventListener('keydown', handleKeyDown, { passive: true });
    return () => {
      container.removeEventListener('pointerdown', interruptAutoScroll);
      container.removeEventListener('touchstart', interruptAutoScroll);
      container.removeEventListener('wheel', handleWheel);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [scrollContainerRef, cancelActiveNavigation, isProgrammaticScrollRef]);

  // Listen to container scroll & resize to update virtualized window cleanly
  useEffect(() => {
    if (!isVirtualized) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const scheduleRecompute = () => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        recomputeWindowFromScroll();
      });
    };

    container.addEventListener('scroll', scheduleRecompute, { passive: true });
    let containerRo: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      containerRo = new ResizeObserver(scheduleRecompute);
      containerRo.observe(container);
    }

    // Initial measurement sync
    scheduleRecompute();

    return () => {
      container.removeEventListener('scroll', scheduleRecompute);
      containerRo?.disconnect();
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [isVirtualized, scrollContainerRef, recomputeWindowFromScroll]);

  const setItemNodeRef = useCallback((key: string, node: HTMLDivElement | null) => {
    const existing = keyToNodeRef.current.get(key);
    if (existing && existing !== node) {
      resizeObserverRef.current?.unobserve(existing);
      nodeToKeyRef.current.delete(existing);
      keyToNodeRef.current.delete(key);
    }
    if (node) {
      keyToNodeRef.current.set(key, node);
      nodeToKeyRef.current.set(node, key);
      resizeObserverRef.current?.observe(node);
    }
  }, []);

  // Imperative scrollToBottom & scrollToAnchor (seamless with both <= 32 and > 32 modes)
  useImperativeHandle(
    ref,
    () => ({
      scrollToBottom: (behavior: ScrollBehavior = 'auto') => {
        const container = scrollContainerRef.current;
        if (!container) return;
        cancelActiveNavigation();

        if (!isVirtualized) {
          if (behavior === 'smooth') {
            isProgrammaticScrollRef.current = true;
            isNearBottomRef.current = true;
            container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
            smoothTimerRef.current = window.setTimeout(() => {
              isProgrammaticScrollRef.current = false;
              smoothTimerRef.current = null;
              onScrollSettlement?.();
            }, 420);
          } else {
            container.scrollTop = container.scrollHeight;
          }
          return;
        }

        const total = itemsRef.current.length;
        const tail = buildTailRange(total);

        if (behavior === 'auto') {
          const needRangeChange =
            rangeRef.current.start !== tail.start || rangeRef.current.end !== tail.end;
          if (needRangeChange) {
            rangeRef.current = tail;
            setRange(tail);
            scheduleAutoBottomPin();
          } else if (measureRafRef.current !== null) {
            pinBottomOnLayoutRef.current = true;
          } else {
            container.scrollTop = container.scrollHeight;
          }
          return;
        }

        // Smooth scroll to bottom even when tail items are currently unmounted
        isProgrammaticScrollRef.current = true;
        isNearBottomRef.current = true;
        pendingBottomScrollRef.current = true;

        const needPreposition = rangeRef.current.end < total - 1;
        if (needPreposition) {
          rangeRef.current = tail;
          setRange(tail);
        }

        jumpRafRef.current = window.requestAnimationFrame(() => {
          jumpRafRef.current = null;
          const cur = scrollContainerRef.current;
          if (!cur) return;
          if (needPreposition) {
            // Jump close enough so smooth glide lands cleanly after bottom heights measure
            const preTop = Math.max(0, cur.scrollHeight - cur.clientHeight * 2.2);
            if (cur.scrollTop < preTop) {
              cur.scrollTop = preTop;
            }
          }
          requestAnimationFrame(() => {
            const c2 = scrollContainerRef.current;
            if (!c2) return;
            c2.scrollTo({ top: c2.scrollHeight, behavior: 'smooth' });
            smoothTimerRef.current = window.setTimeout(() => {
              pendingBottomScrollRef.current = false;
              isProgrammaticScrollRef.current = false;
              smoothTimerRef.current = null;
              const finalEl = scrollContainerRef.current;
              if (finalEl && isNearBottomRef.current) {
                finalEl.scrollTop = finalEl.scrollHeight;
              }
              onScrollSettlement?.();
            }, 460);
          });
        });
      },

      scrollToAnchor: (anchorId: string, targetItemIndex?: number): boolean => {
        const container = scrollContainerRef.current;
        if (!container) return false;
        cancelActiveNavigation();

        const curItems = itemsRef.current;
        const existingNode = document.getElementById(anchorId);
        const alreadyMounted =
          Boolean(existingNode) &&
          (!isVirtualized ||
            (targetItemIndex !== undefined &&
              targetItemIndex >= rangeRef.current.start &&
              targetItemIndex <= rangeRef.current.end));

        if (alreadyMounted && existingNode) {
          isNearBottomRef.current = false;
          isProgrammaticScrollRef.current = true;
          existingNode.scrollIntoView({ behavior: 'smooth', block: 'start' });
          smoothTimerRef.current = window.setTimeout(() => {
            isProgrammaticScrollRef.current = false;
            smoothTimerRef.current = null;
            onScrollSettlement?.();
          }, 650);
          return true;
        }

        // Resolve target index if outside mounted window
        let resolvedIdx =
          typeof targetItemIndex === 'number' && targetItemIndex >= 0 && targetItemIndex < curItems.length
            ? targetItemIndex
            : -1;
        if (resolvedIdx < 0) {
          const seq = parseSeqFromAnchorId(anchorId);
          if (seq !== null) {
            const suffix = `-${seq}`;
            resolvedIdx = curItems.findIndex((it) => it.key.endsWith(suffix));
          }
        }
        if (resolvedIdx < 0 || resolvedIdx >= curItems.length) {
          return false;
        }

        isNearBottomRef.current = false;
        isProgrammaticScrollRef.current = true;
        pendingJumpRef.current = { anchorId, itemIndex: resolvedIdx };

        // Pre-align scrollTop using cached/estimated offset and force-mount target window
        const listEl = listRef.current;
        const curOffsets = offsetsRef.current;
        const listTopInScroll = listEl
          ? listEl.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
          : 0;
        const estY = listTopInScroll + (curOffsets[resolvedIdx] ?? 0);
        container.scrollTop = Math.max(0, estY - 12);

        const jumpWindow = clampRange(resolvedIdx - 8, resolvedIdx + 12, curItems.length);
        rangeRef.current = jumpWindow;
        setRange(jumpWindow);

        let attempts = 0;
        const alignTick = () => {
          attempts++;
          const targetEl =
            document.getElementById(anchorId) ??
            (listRef.current?.querySelector(`[data-vt-index="${resolvedIdx}"]`) as HTMLElement | null);

          if (!targetEl && attempts < 6) {
            jumpRafRef.current = window.requestAnimationFrame(alignTick);
            return;
          }

          jumpRafRef.current = null;
          pendingJumpRef.current = null;

          if (targetEl) {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }

          smoothTimerRef.current = window.setTimeout(() => {
            isProgrammaticScrollRef.current = false;
            smoothTimerRef.current = null;
            recomputeWindowFromScroll();
            onScrollSettlement?.();
          }, 650);
        };

        jumpRafRef.current = window.requestAnimationFrame(alignTick);
        return true;
      },

      cancelScroll: () => {
        cancelActiveNavigation();
      },

      getMountedRange: () => {
        if (!isVirtualized) {
          return { start: 0, end: Math.max(0, itemsRef.current.length - 1), total: itemsRef.current.length };
        }
        return {
          start: rangeRef.current.start,
          end: rangeRef.current.end,
          total: itemsRef.current.length,
        };
      },
    }),
    [
      scrollContainerRef,
      isVirtualized,
      isNearBottomRef,
      isProgrammaticScrollRef,
      onScrollSettlement,
      cancelActiveNavigation,
      recomputeWindowFromScroll,
    ],
  );

  // Short conversations (<= 32 items): render directly with minimal wrapper for ResizeObserver auto-stick
  if (!isVirtualized) {
    return (
      <div
        ref={nonVirtListRef}
        className="virtual-transcript-plain"
        style={{ display: 'flex', flexDirection: 'column', width: '100%' }}
      >
        {items.map((item, idx) => renderItem(item, idx))}
      </div>
    );
  }

  const safeRange = clampRange(range.start, range.end, items.length);
  const totalHeight = offsets[items.length] ?? 0;
  const topSpacerHeight = Math.max(0, offsets[safeRange.start] ?? 0);
  const bottomSpacerHeight = Math.max(0, totalHeight - (offsets[safeRange.end + 1] ?? totalHeight));

  const visibleNodes: React.ReactNode[] = [];
  for (let idx = safeRange.start; idx <= safeRange.end; idx++) {
    const item = items[idx];
    if (!item) continue;
    const isLast = idx === items.length - 1;
    visibleNodes.push(
      <div
        key={item.key}
        data-vt-index={idx}
        data-vt-key={item.key}
        ref={(node) => setItemNodeRef(item.key, node)}
        style={{
          display: 'flex',
          flexDirection: 'column',
          paddingBottom: isLast ? 0 : itemGap,
        }}
      >
        {renderItem(item, idx)}
      </div>,
    );
  }

  return (
    <div
      ref={listRef}
      className="virtual-transcript-list"
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
      }}
    >
      {topSpacerHeight > 0 && (
        <div
          aria-hidden="true"
          data-vt-spacer="top"
          style={{ height: topSpacerHeight, flexShrink: 0 }}
        />
      )}
      {visibleNodes}
      {bottomSpacerHeight > 0 && (
        <div
          aria-hidden="true"
          data-vt-spacer="bottom"
          style={{ height: bottomSpacerHeight, flexShrink: 0 }}
        />
      )}
    </div>
  );
}

export const VirtualTranscript = React.forwardRef(VirtualTranscriptInner) as <
  T extends VirtualTranscriptItemMeta,
>(
  props: VirtualTranscriptProps<T> & { ref?: React.ForwardedRef<VirtualTranscriptHandle> },
) => React.ReactElement;
