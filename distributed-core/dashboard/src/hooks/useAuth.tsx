import { createContext, useContext, useState, useCallback, useEffect, type ReactNode } from 'react';

// ---------------------------------------------------------------------------
// Token resolution order (K8s-native, per docs/dashboard/architecture.md):
//   1. Injected SA token  — server injects window.__DCORE_SA_TOKEN__ at boot
//   2. sessionStorage     — OIDC exchange result stored here (tab-scoped)
//   3. Manual paste       — user pastes kubeconfig token into login form
//
// The legacy 'dcore-token' localStorage key is no longer written. Existing
// values are migrated to sessionStorage on first load, then cleared.
// ---------------------------------------------------------------------------

const SESSION_KEY = 'dcore-k8s-token';

/** Bootstrap injection point — set by server when mounting the index.html. */
declare global {
  interface Window {
    __DCORE_SA_TOKEN__?: string;
  }
}

function resolveInitialToken(): string | null {
  // 1. Injected SA token (preferred — zero user interaction).
  if (window.__DCORE_SA_TOKEN__) {
    sessionStorage.setItem(SESSION_KEY, window.__DCORE_SA_TOKEN__);
    return window.__DCORE_SA_TOKEN__;
  }

  // 2. OIDC callback — ?token=<jwt> query param (set by OIDC redirect handler).
  const params = new URLSearchParams(window.location.search);
  const oidcToken = params.get('token');
  if (oidcToken) {
    sessionStorage.setItem(SESSION_KEY, oidcToken);
    window.history.replaceState({}, '', window.location.pathname);
    return oidcToken;
  }

  // 3. Existing sessionStorage entry (persists across same-tab navigations).
  const session = sessionStorage.getItem(SESSION_KEY);
  if (session) return session;

  // Migration: one-time lift of legacy localStorage key into sessionStorage.
  const legacy = localStorage.getItem('dcore-token');
  if (legacy) {
    sessionStorage.setItem(SESSION_KEY, legacy);
    localStorage.removeItem('dcore-token');
    return legacy;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Auth modes
// ---------------------------------------------------------------------------

export type AuthMode = 'sa-token' | 'oidc' | 'manual';

interface AuthContext {
  token: string | null;
  mode: AuthMode | null;
  isAuthenticated: boolean;
  /** Set a token manually (manual-paste flow). */
  setToken: (t: string) => void;
  /** Redirect to the OIDC provider for the token-exchange flow. */
  loginWithOidc: (issuerUrl: string) => void;
  /** Clear the session. */
  logout: () => void;
}

const AuthCtx = createContext<AuthContext | null>(null);

function inferMode(token: string | null): AuthMode | null {
  if (!token) return null;
  // SA tokens are projected volume JWTs — issuer is typically kubernetes/serviceaccount.
  if (window.__DCORE_SA_TOKEN__ && token === window.__DCORE_SA_TOKEN__) return 'sa-token';
  // Heuristic: OIDC tokens have 3 JWT segments; SA tokens also do, so we rely
  // on whether the token was set via OIDC query param vs. manual entry.
  const fromQuery = new URLSearchParams(window.location.search).get('token');
  if (fromQuery === token) return 'oidc';
  return 'manual';
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setTokenState] = useState<string | null>(resolveInitialToken);
  const [mode, setMode] = useState<AuthMode | null>(() => inferMode(resolveInitialToken()));

  // Re-read SA token on mount in case server injected it after initial render.
  useEffect(() => {
    if (window.__DCORE_SA_TOKEN__ && !token) {
      sessionStorage.setItem(SESSION_KEY, window.__DCORE_SA_TOKEN__);
      setTokenState(window.__DCORE_SA_TOKEN__);
      setMode('sa-token');
    }
  }, [token]);

  const setToken = useCallback((t: string) => {
    sessionStorage.setItem(SESSION_KEY, t);
    setTokenState(t);
    setMode('manual');
  }, []);

  const loginWithOidc = useCallback((issuerUrl: string) => {
    const returnUrl = encodeURIComponent(window.location.href);
    window.location.href = `${issuerUrl}?redirect_uri=${returnUrl}`;
  }, []);

  const logout = useCallback(() => {
    sessionStorage.removeItem(SESSION_KEY);
    localStorage.removeItem('dcore-token'); // belt-and-suspenders legacy removal
    setTokenState(null);
    setMode(null);
  }, []);

  return (
    <AuthCtx.Provider value={{ token, mode, isAuthenticated: !!token, setToken, loginWithOidc, logout }}>
      {children}
    </AuthCtx.Provider>
  );
}

export function useAuth(): AuthContext {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
