import { useCallback, useEffect, useState } from 'react';

interface ApiKey {
  keyId: string;
  name: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt?: string | null;
}

interface CreateResult {
  keyId: string;
  key: string;
  name: string;
  scopes: string[];
  createdAt: string;
}

const AVAILABLE_SCOPES = ['read', 'write', 'admin', 'streams:read', 'streams:write', 'sessions:read', 'sessions:write'];

interface ApiKeysProps {
  authToken?: string;
}

function getAuth(prop?: string) {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

export function ApiKeys({ authToken: authProp }: ApiKeysProps) {
  const auth = getAuth(authProp);
  const headers = { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' };

  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Create dialog state
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newScopes, setNewScopes] = useState<string[]>(['read']);
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<CreateResult | null>(null);

  // Revoke state
  const [revoking, setRevoking] = useState<string | null>(null);

  const fetchKeys = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/api-keys', { headers });
      if (!res.ok) throw new Error(await res.text());
      setKeys(await res.json() as ApiKey[]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [auth]);

  useEffect(() => { void fetchKeys(); }, [fetchKeys]);

  async function createKey() {
    if (!newName.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/api-keys', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: newName.trim(), scopes: newScopes }),
      });
      if (!res.ok) throw new Error((await res.json() as { error?: string }).error || res.statusText);
      const result = await res.json() as CreateResult;
      setRevealed(result);
      setShowCreate(false);
      setNewName('');
      setNewScopes(['read']);
      void fetchKeys();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCreating(false);
    }
  }

  async function revokeKey(keyId: string) {
    setRevoking(keyId);
    setError(null);
    try {
      const res = await fetch(`/api/admin/api-keys/${keyId}`, { method: 'DELETE', headers });
      if (!res.ok && res.status !== 404) throw new Error(res.statusText);
      setKeys(prev => prev.filter(k => k.keyId !== keyId));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRevoking(null);
    }
  }

  function toggleScope(scope: string) {
    setNewScopes(prev =>
      prev.includes(scope) ? prev.filter(s => s !== scope) : [...prev, scope]
    );
  }

  function fmtDate(iso: string) {
    return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  return (
    <div className="apikeys-page">
      <div className="apikeys-header">
        <h2 className="apikeys-title">API Keys</h2>
        <button className="apikeys-create-btn" onClick={() => setShowCreate(true)}>+ New Key</button>
      </div>

      {error && <p className="apikeys-error" role="alert">{error}</p>}

      {/* Secret reveal (one-time) */}
      {revealed && (
        <div className="apikeys-reveal" role="alert">
          <p><strong>Copy this key — it won't be shown again:</strong></p>
          <code className="apikeys-secret">{revealed.key}</code>
          <div className="apikeys-reveal-actions">
            <button className="apikeys-copy-btn" onClick={() => navigator.clipboard.writeText(revealed.key)}>
              Copy
            </button>
            <button className="apikeys-dismiss-btn" onClick={() => setRevealed(null)}>Dismiss</button>
          </div>
        </div>
      )}

      {/* Create dialog */}
      {showCreate && (
        <div className="apikeys-dialog" role="dialog" aria-label="Create API key">
          <div className="apikeys-dialog-card">
            <h3 className="apikeys-dialog-title">Create API Key</h3>
            <label className="apikeys-label">
              Name
              <input
                className="apikeys-input"
                value={newName}
                onChange={e => setNewName(e.target.value)}
                placeholder="e.g. CI integration"
                autoFocus
              />
            </label>
            <fieldset className="apikeys-scopes-fieldset">
              <legend className="apikeys-scopes-legend">Scopes</legend>
              {AVAILABLE_SCOPES.map(scope => (
                <label key={scope} className="apikeys-scope-check">
                  <input
                    type="checkbox"
                    checked={newScopes.includes(scope)}
                    onChange={() => toggleScope(scope)}
                  />
                  {scope}
                </label>
              ))}
            </fieldset>
            <div className="apikeys-dialog-actions">
              <button
                className="apikeys-create-submit"
                onClick={createKey}
                disabled={creating || !newName.trim()}
              >
                {creating ? 'Creating…' : 'Create'}
              </button>
              <button className="apikeys-cancel-btn" onClick={() => setShowCreate(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Keys table */}
      {loading && <p className="muted">Loading…</p>}
      {!loading && keys.length === 0 && !error && <p className="muted">No API keys yet.</p>}
      {keys.length > 0 && (
        <table className="apikeys-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Scopes</th>
              <th>Created</th>
              <th>Last used</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {keys.map(k => (
              <tr key={k.keyId}>
                <td>{k.name}</td>
                <td>
                  <span className="apikeys-scope-tags">
                    {k.scopes.map(s => <span key={s} className="apikeys-scope-tag">{s}</span>)}
                  </span>
                </td>
                <td className="muted">{fmtDate(k.createdAt)}</td>
                <td className="muted">{k.lastUsedAt ? fmtDate(k.lastUsedAt) : '—'}</td>
                <td>
                  <button
                    className="apikeys-revoke-btn"
                    onClick={() => revokeKey(k.keyId)}
                    disabled={revoking === k.keyId}
                  >
                    {revoking === k.keyId ? 'Revoking…' : 'Revoke'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
