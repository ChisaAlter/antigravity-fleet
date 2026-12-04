import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { IconClose } from './Icons';

export type ToastTone = 'success' | 'info' | 'warning' | 'error';

export interface ToastAction {
  label: string;
  onClick: () => void;
  variant?: 'primary' | 'default';
}

export interface ToastInput {
  id?: string;
  title?: string;
  message: string;
  tone?: ToastTone;
  /** Auto-dismiss delay in milliseconds. Pass 0 to keep persistent until dismissed. */
  durationMs?: number;
  action?: ToastAction;
}

export interface ToastRecord {
  id: string;
  title?: string;
  message: string;
  tone: ToastTone;
  durationMs: number;
  action?: ToastAction;
  createdAt: number;
}

export interface ToastContextValue {
  showToast: (input: ToastInput | string, tone?: ToastTone) => string;
  success: (message: string, opts?: Omit<ToastInput, 'message' | 'tone'>) => string;
  info: (message: string, opts?: Omit<ToastInput, 'message' | 'tone'>) => string;
  warning: (message: string, opts?: Omit<ToastInput, 'message' | 'tone'>) => string;
  error: (message: string, opts?: Omit<ToastInput, 'message' | 'tone'>) => string;
  dismissToast: (id: string) => void;
  clearToasts: () => void;
}

export const CAPTAIN_TOAST_EVENT = 'captain-toast';
const MAX_VISIBLE_TOASTS = 5;

function normalizeTone(raw?: unknown): ToastTone {
  if (raw === 'success' || raw === 'ok') return 'success';
  if (raw === 'warning' || raw === 'warn') return 'warning';
  if (raw === 'error' || raw === 'danger') return 'error';
  return 'info';
}

function defaultDurationForTone(tone: ToastTone): number {
  if (tone === 'error') return 6000;
  if (tone === 'warning') return 5000;
  return 3800;
}

/** Dispatch a global toast event for components outside or decoupled from ToastProvider. */
export function emitCaptainToast(input: ToastInput | string, tone: ToastTone = 'info'): void {
  if (typeof window === 'undefined') return;
  const detail: ToastInput =
    typeof input === 'string'
      ? { message: input, tone }
      : { ...input, tone: input.tone ?? tone };
  window.dispatchEvent(new CustomEvent(CAPTAIN_TOAST_EVENT, { detail }));
}

const fallbackContextValue: ToastContextValue = {
  showToast: (input, tone = 'info') => {
    emitCaptainToast(input, tone);
    return '';
  },
  success: (message, opts) => {
    emitCaptainToast({ ...opts, message, tone: 'success' });
    return '';
  },
  info: (message, opts) => {
    emitCaptainToast({ ...opts, message, tone: 'info' });
    return '';
  },
  warning: (message, opts) => {
    emitCaptainToast({ ...opts, message, tone: 'warning' });
    return '';
  },
  error: (message, opts) => {
    emitCaptainToast({ ...opts, message, tone: 'error' });
    return '';
  },
  dismissToast: () => undefined,
  clearToasts: () => undefined,
};

const ToastContext = createContext<ToastContextValue>(fallbackContextValue);

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

const ToastCard: React.FC<{
  toast: ToastRecord;
  onDismiss: (id: string) => void;
}> = React.memo(({ toast, onDismiss }) => {
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef<number>(toast.durationMs);
  const startedAtRef = useRef<number>(Date.now());
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const scheduleDismiss = useCallback(
    (delay: number) => {
      clearTimer();
      if (toast.durationMs <= 0) return;
      startedAtRef.current = Date.now();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        onDismiss(toast.id);
      }, Math.max(300, delay));
    },
    [clearTimer, onDismiss, toast.durationMs, toast.id],
  );

  useEffect(() => {
    remainingRef.current = toast.durationMs;
    if (toast.durationMs > 0 && !paused) {
      scheduleDismiss(remainingRef.current);
    }
    return clearTimer;
  }, [toast.id, toast.createdAt, toast.durationMs, paused, scheduleDismiss, clearTimer]);

  const handlePause = () => {
    if (toast.durationMs <= 0 || paused) return;
    const elapsed = Date.now() - startedAtRef.current;
    remainingRef.current = Math.max(600, remainingRef.current - elapsed);
    clearTimer();
    setPaused(true);
  };

  const handleResume = () => {
    if (toast.durationMs <= 0 || !paused) return;
    setPaused(false);
  };

  return (
    <div
      className={`toast-card is-${toast.tone} ${toast.title ? 'has-title' : 'is-single-line'} ${paused ? 'is-paused' : ''}`}
      role={toast.tone === 'error' || toast.tone === 'warning' ? 'alert' : 'status'}
      onMouseEnter={handlePause}
      onMouseLeave={handleResume}
      onFocus={handlePause}
      onBlur={handleResume}
    >
      <div className="toast-body">
        {toast.title && <div className="toast-title">{toast.title}</div>}
        <div className="toast-message">{toast.message}</div>
      </div>
      {toast.action && (
        <button
          type="button"
          className={`btn sm ${toast.action.variant === 'primary' ? 'primary' : ''}`}
          onClick={() => {
            try {
              toast.action?.onClick();
            } finally {
              onDismiss(toast.id);
            }
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button
        type="button"
        className="toast-close-btn"
        aria-label="关闭通知"
        title="关闭"
        onClick={() => onDismiss(toast.id)}
      >
        <IconClose size={12} />
      </button>
    </div>
  );
});

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<ToastRecord[]>([]);
  const seqRef = useRef(0);
  const viewportRef = useRef<HTMLElement | null>(null);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clearToasts = useCallback(() => {
    setToasts([]);
  }, []);

  const showToast = useCallback((input: ToastInput | string, toneArg?: ToastTone): string => {
    const normalized: ToastInput =
      typeof input === 'string' ? { message: input, tone: toneArg } : input;
    const message = (normalized.message ?? '').trim();
    if (!message) return '';

    const tone = normalizeTone(normalized.tone ?? toneArg);
    const durationMs =
      typeof normalized.durationMs === 'number' && Number.isFinite(normalized.durationMs)
        ? Math.max(0, normalized.durationMs)
        : defaultDurationForTone(tone);
    const now = Date.now();
    const explicitId = normalized.id?.trim();
    const nextId = explicitId || `toast-${now}-${++seqRef.current}`;

    setToasts((prev) => {
      // Collapse identical recent toast or replace by explicit id to avoid spam
      const matchIdx = prev.findIndex((item) =>
        explicitId
          ? item.id === explicitId
          : item.message === message && item.tone === tone && now - item.createdAt < 1800,
      );
      const record: ToastRecord = {
        id: matchIdx >= 0 ? prev[matchIdx].id : nextId,
        title: normalized.title?.trim() || undefined,
        message,
        tone,
        durationMs,
        action: normalized.action,
        createdAt: now,
      };
      if (matchIdx >= 0) {
        const next = [...prev];
        next[matchIdx] = record;
        return next;
      }
      const next = [...prev, record];
      return next.length > MAX_VISIBLE_TOASTS
        ? next.slice(next.length - MAX_VISIBLE_TOASTS)
        : next;
    });

    return nextId;
  }, []);

  useEffect(() => {
    const handleToastEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<unknown>).detail;
      if (!detail) return;
      if (typeof detail === 'string') {
        showToast(detail, 'info');
        return;
      }
      if (typeof detail === 'object') {
        const rec = detail as Partial<ToastInput> & { text?: string };
        const msg = (rec.message ?? rec.text ?? '').trim();
        if (!msg) return;
        showToast({
          id: rec.id,
          title: rec.title,
          message: msg,
          tone: normalizeTone(rec.tone),
          durationMs: rec.durationMs,
          action: rec.action,
        });
      }
    };
    window.addEventListener(CAPTAIN_TOAST_EVENT, handleToastEvent);
    return () => window.removeEventListener(CAPTAIN_TOAST_EVENT, handleToastEvent);
  }, [showToast]);

  useEffect(() => {
    const handleToastShortcut = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 't') {
        const viewport = viewportRef.current;
        if (!viewport) return;
        e.preventDefault();
        const firstInteractive = viewport.querySelector<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        );
        (firstInteractive ?? viewport).focus();
      }
    };
    window.addEventListener('keydown', handleToastShortcut);
    return () => window.removeEventListener('keydown', handleToastShortcut);
  }, []);

  const contextValue = useMemo<ToastContextValue>(
    () => ({
      showToast,
      success: (message, opts) => showToast({ ...opts, message, tone: 'success' }),
      info: (message, opts) => showToast({ ...opts, message, tone: 'info' }),
      warning: (message, opts) => showToast({ ...opts, message, tone: 'warning' }),
      error: (message, opts) => showToast({ ...opts, message, tone: 'error' }),
      dismissToast,
      clearToasts,
    }),
    [showToast, dismissToast, clearToasts],
  );

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      {typeof document !== 'undefined' &&
        createPortal(
          <section
            ref={viewportRef}
            aria-label="通知 alt+T"
            className="toast-viewport-bottom"
            tabIndex={-1}
            aria-live="polite"
            aria-relevant="additions text"
          >
            {toasts.map((item) => (
              <ToastCard key={item.id} toast={item} onDismiss={dismissToast} />
            ))}
          </section>,
          document.body,
        )}
    </ToastContext.Provider>
  );
};
