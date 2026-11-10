import {
  createContext, useCallback, useContext, useMemo, useState,
  type ReactNode,
} from 'react';
import { ToastProvider, useToast, ConfirmDialog, Banner, Button, Inline } from '@connorhoehn/ui-components/shared';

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

interface ErrorState { msg: string; actions: ErrorAction[] }
const ErrorCtx = createContext<ErrorState | null>(null);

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
  const [error, setError] = useState<ErrorState | null>(null);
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
      <ErrorCtx.Provider value={error}>
        {children}
      </ErrorCtx.Provider>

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

/**
 * The error raised through `showError`, as a banner with its actions, or
 * null while there is none. The app shell renders it under its header so
 * it shows on every page without covering the content.
 */
export function useErrorBanner(): ReactNode {
  const error = useContext(ErrorCtx);
  const { clearError } = useUI();
  if (!error) return null;
  return (
    <Banner
      variant="error"
      onDismiss={clearError}
      action={error.actions.length > 0 ? (
        <Inline gap="sm">
          {error.actions.map((a) => (
            <Button key={a.label} size="sm" variant={a.primary ? 'primary' : 'secondary'} onClick={a.onClick}>
              {a.label}
            </Button>
          ))}
        </Inline>
      ) : undefined}
    >
      {error.msg}
    </Banner>
  );
}
