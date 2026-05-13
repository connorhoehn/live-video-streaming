import { useState, type ReactNode, type FormEvent } from 'react';
import { useAuth } from '../hooks/useAuth';
import { Network } from 'lucide-react';

export function AuthGate({ children }: { children: ReactNode }) {
  const { isAuthenticated, setToken } = useAuth();
  const [input, setInput] = useState('');
  if (isAuthenticated) return <>{children}</>;
  const handleSubmit = (e: FormEvent) => { e.preventDefault(); if (input.trim()) setToken(input.trim()); };
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0" data-testid="auth-gate">
      <div className="w-full max-w-sm space-y-6 rounded-xl border border-gray-800 bg-surface-1 p-8">
        <div className="flex flex-col items-center gap-3">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-brand-600"><Network className="h-6 w-6 text-white" /></div>
          <h2 className="text-lg font-semibold text-gray-100">Control Plane</h2>
          <p className="text-sm text-gray-400">Enter your API token to continue</p>
        </div>
        <form onSubmit={handleSubmit} data-testid="auth-form" className="space-y-4">
          <input type="password" value={input} onChange={(e) => setInput(e.target.value)} placeholder="Bearer token" autoFocus data-testid="token-input" className="w-full rounded-lg border border-gray-700 bg-surface-2 px-4 py-2.5 text-sm text-gray-100 placeholder-gray-500 outline-none focus:border-brand-500 focus:ring-1 focus:ring-brand-500" />
          <button type="submit" disabled={!input.trim()} data-testid="auth-submit" className="w-full rounded-lg bg-brand-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50 disabled:cursor-not-allowed">Authenticate</button>
        </form>
      </div>
    </div>
  );
}
