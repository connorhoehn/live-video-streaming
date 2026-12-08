import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { EmptyState, Input, Button, Inline, LockIcon } from '@connorhoehn/ui-components/shared';
import { hasToken, setToken, TOKEN_EVENT } from '../lib/storage';

/**
 * The dashboard's sign-in state. With no admin token stored the dashboard
 * sends no bearer at all (there is no default token), so instead of pages
 * that fail one request at a time it asks for the token here. A stored token
 * the server refuses is cleared by the API client, which brings this back.
 */
export function TokenGate({ children }: { children: ReactNode }) {
  const [signedIn, setSignedIn] = useState(hasToken);
  const [draft, setDraft] = useState('');

  useEffect(() => {
    const sync = () => setSignedIn(hasToken());
    window.addEventListener(TOKEN_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(TOKEN_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  if (signedIn) return <>{children}</>;

  function submit(e: FormEvent) {
    e.preventDefault();
    const t = draft.trim();
    if (t) setToken(t);
  }

  return (
    <EmptyState
      icon={<LockIcon />}
      title="Admin token needed"
      description="Paste the server's ADMIN_TOKEN to use the dashboard. It is kept in this browser only."
      testId="token-gate"
      action={
        <form onSubmit={submit}>
          <Inline>
            <Input
              type="password"
              mono
              aria-label="Admin token"
              placeholder="Admin token"
              autoComplete="off"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              data-testid="token-gate-input"
            />
            <Button type="submit" disabled={!draft.trim()}>Sign in</Button>
          </Inline>
        </form>
      }
    />
  );
}
