// Root-level UI primitives: toast notifications, confirm modal, and a
// persistent error banner. Mirrors the API of public/admin/shared/ui.js so
// the porting work is mostly mechanical: notify(msg, type), confirmAction(),
// showError(msg, actions), clearError().

import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ReactNode,
} from 'react';

export type ToastType = 'success' | 'error' | 'info' | 'warn';

export interface ToastOpts { title?: string; duration?: number }
interface Toast {
  id: number;
  msg: string;
  type: ToastType;
  title?: string;
  fading?: boolean;
}

export interface ErrorAction { label: string; primary?: boolean; onClick: () => void }

export interface ConfirmOpts {
  title?: string;
  body?: string;
  confirmText?: string;
  destructive?: boolean;
}

interface UICtx {
  notify: (msg: string, type?: ToastType, opts?: ToastOpts) => void;
  showError: (msg: string, actions?: ErrorAction[]) => void;
  clearError: () => void;
  confirmAction: (opts?: ConfirmOpts) => Promise<boolean>;
}

const Ctx = createContext<UICtx | null>(null);

export function useUI(): UICtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useUI must be used within <UIProvider>');
  return v;
}

interface ConfirmState extends Required<ConfirmOpts> {
  resolve: (v: boolean) => void;
}

export function UIProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts]       = useState<Toast[]>([]);
  const [error, setError]         = useState<{ msg: string; actions: ErrorAction[] } | null>(null);
  const [confirm, setConfirm]     = useState<ConfirmState | null>(null);
  const idRef = useRef(0);

  const removeToast = useCallback((id: number) => {
    setToasts(ts => ts.filter(t => t.id !== id));
  }, []);

  const notify = useCallback((msg: string, type: ToastType = 'info', opts: ToastOpts = {}) => {
    const id = ++idRef.current;
    const title = opts.title
      ?? ({ success: 'Success', error: 'Error', warn: 'Warning', info: '' } as Record<ToastType, string>)[type];
    setToasts(ts => [...ts, { id, msg, type, title }]);
    if (type !== 'error') {
      const ms = opts.duration ?? 4000;
      window.setTimeout(() => {
        setToasts(ts => ts.map(t => t.id === id ? { ...t, fading: true } : t));
        window.setTimeout(() => removeToast(id), 250);
      }, ms);
    }
  }, [removeToast]);

  const showError = useCallback((msg: string, actions: ErrorAction[] = []) => {
    setError({ msg, actions });
  }, []);
  const clearError = useCallback(() => setError(null), []);

  const confirmAction = useCallback((opts: ConfirmOpts = {}) => {
    return new Promise<boolean>(resolve => {
      setConfirm({
        title: opts.title ?? 'Are you sure?',
        body: opts.body ?? '',
        confirmText: opts.confirmText ?? 'Confirm',
        destructive: opts.destructive ?? true,
        resolve,
      });
    });
  }, []);

  // Esc/Enter for confirm modal
  useEffect(() => {
    if (!confirm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); confirm.resolve(false); setConfirm(null); }
      else if (e.key === 'Enter') { e.preventDefault(); confirm.resolve(true); setConfirm(null); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [confirm]);

  const value = useMemo<UICtx>(() => ({ notify, showError, clearError, confirmAction }),
    [notify, showError, clearError, confirmAction]);

  return (
    <Ctx.Provider value={value}>
      {children}

      {/* Error banner — rendered into the page flow by ErrorBanner where used */}
      {error && (
        <ErrorBanner
          msg={error.msg}
          actions={error.actions}
          onDismiss={clearError}
        />
      )}

      {/* Confirm modal */}
      {confirm && (
        <div
          className="modal-bg"
          onMouseDown={e => {
            if ((e.target as HTMLElement).classList.contains('modal-bg')) {
              confirm.resolve(false);
              setConfirm(null);
            }
          }}
        >
          <div className="modal" role="dialog" aria-modal="true">
            <h2>{confirm.title}</h2>
            {confirm.body && <p className="muted">{confirm.body}</p>}
            <div className="actions">
              <button
                className="btn"
                onClick={() => { confirm.resolve(false); setConfirm(null); }}
              >Cancel</button>
              <button
                className={`btn ${confirm.destructive ? 'danger' : 'primary'}`}
                autoFocus
                onClick={() => { confirm.resolve(true); setConfirm(null); }}
              >{confirm.confirmText}</button>
            </div>
          </div>
        </div>
      )}

      {/* Toast container */}
      <div className="toast-container" aria-live="polite">
        {toasts.map(t => (
          <div key={t.id} className={`toast ${t.type}${t.fading ? ' fade' : ''}`}>
            <div className="body">
              {t.title && <div className="title">{t.title}</div>}
              <div>{t.msg}</div>
            </div>
            <button className="close" aria-label="Dismiss" onClick={() => removeToast(t.id)}>&times;</button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

function ErrorBanner({ msg, actions }: { msg: string; actions: ErrorAction[]; onDismiss: () => void }) {
  // Floats above the page near the bottom so it doesn't displace layout.
  return (
    <div className="errors" style={{
      position: 'fixed', left: 16, right: 16, bottom: 16, zIndex: 200, maxWidth: 640, margin: '0 auto',
    }}>
      <div>{msg}</div>
      {actions.length > 0 && (
        <div className="err-actions">
          {actions.map((a, i) => (
            <button key={i} className={`btn ${a.primary ? 'primary' : ''}`} onClick={a.onClick}>{a.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}
