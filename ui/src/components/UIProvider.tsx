import {
  createContext, useCallback, useContext, useMemo, useState,
  type ReactNode,
} from 'react';
import { ToastProvider, useToast, ConfirmDialog, Banner } from '@connorhoehn/ui-components/shared';

export type ToastType = 'success' | 'error' | 'info' | 'warn';
export interface ToastOpts { title?: string; duration?: number }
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

interface ConfirmState {
  title: string;
  body: string;
  confirmText: string;
  destructive: boolean;
  resolve: (v: boolean) => void;
}

export function UIProvider({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <UIProviderInner>{children}</UIProviderInner>
    </ToastProvider>
  );
}

function UIProviderInner({ children }: { children: ReactNode }) {
  const { toast } = useToast();
  const [error, setError] = useState<{ msg: string; actions: ErrorAction[] } | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);

  const TYPE_MAP: Record<ToastType, 'info' | 'success' | 'warning' | 'error'> = {
    success: 'success',
    error: 'error',
    info: 'info',
    warn: 'warning',
  };

  const notify = useCallback((msg: string, type: ToastType = 'info', opts: ToastOpts = {}) => {
    toast(opts.title ? `${opts.title}: ${msg}` : msg, {
      type: TYPE_MAP[type],
      durationMs: opts.duration,
    });
  }, [toast]);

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

  const value = useMemo<UICtx>(() => ({ notify, showError, clearError, confirmAction }),
    [notify, showError, clearError, confirmAction]);

  return (
    <Ctx.Provider value={value}>
      {children}

      {error && (
        <div className="fixed left-4 right-4 bottom-4 z-[200] max-w-[640px] mx-auto">
          <Banner variant="error" onDismiss={clearError}>
            <div>{error.msg}</div>
            {error.actions.length > 0 && (
              <div className="flex gap-2 mt-2">
                {error.actions.map((a, i) => (
                  <button
                    key={i}
                    className={`px-3 py-1 text-xs rounded border ${a.primary ? 'bg-blue-600 text-white border-blue-600' : 'bg-transparent text-current border-current'}`}
                    onClick={a.onClick}
                  >{a.label}</button>
                ))}
              </div>
            )}
          </Banner>
        </div>
      )}

      {confirm && (
        <ConfirmDialog
          open={true}
          title={confirm.title}
          body={confirm.body}
          confirmLabel={confirm.confirmText}
          tone={confirm.destructive ? 'destructive' : 'info'}
          onConfirm={() => { confirm.resolve(true); setConfirm(null); }}
          onCancel={() => { confirm.resolve(false); setConfirm(null); }}
        />
      )}
    </Ctx.Provider>
  );
}
