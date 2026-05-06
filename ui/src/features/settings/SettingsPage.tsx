import { useCallback, useEffect, useState } from 'react';

interface SettingsPageProps {
  authToken?: string;
}

function getAuth(prop?: string) {
  return prop || localStorage.getItem('admin-bearer') || '';
}

type Tab = 'profile' | 'notifications' | 'privacy' | 'sessions';

interface Profile {
  displayName: string;
  email: string;
  bio: string;
}

interface Preferences {
  emailNotifications: boolean;
  pushNotifications: boolean;
}

interface BlockedUser {
  userId: string;
  username?: string;
  blockedAt?: string;
}

function useAuth(prop?: string) {
  return getAuth(prop);
}

function Toast({ message, kind }: { message: string; kind: 'success' | 'error' }) {
  return <div className={`settings-toast settings-toast-${kind}`}>{message}</div>;
}

function ProfileTab({ auth }: { auth: string }) {
  const headers = { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' };
  const [form, setForm] = useState<Profile>({ displayName: '', email: '', bio: '' });
  const [toast, setToast] = useState<{ message: string; kind: 'success' | 'error' } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch('/api/me/profile', { headers })
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((data: Profile) => setForm(data))
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth]);

  function showToast(message: string, kind: 'success' | 'error') {
    setToast({ message, kind });
    setTimeout(() => setToast(null), 3000);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const r = await fetch('/api/me/profile', {
        method: 'PUT',
        headers,
        body: JSON.stringify(form),
      });
      if (!r.ok) throw new Error(await r.text());
      showToast('Profile saved.', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Save failed.', 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="settings-section">
      <form className="settings-form" onSubmit={save}>
        <div className="settings-field">
          <label className="settings-label" htmlFor="displayName">Display name</label>
          <input
            id="displayName"
            className="settings-input"
            type="text"
            value={form.displayName}
            onChange={e => setForm(f => ({ ...f, displayName: e.target.value }))}
          />
        </div>
        <div className="settings-field">
          <label className="settings-label" htmlFor="email">Email</label>
          <input
            id="email"
            className="settings-input"
            type="text"
            value={form.email}
            onChange={e => setForm(f => ({ ...f, email: e.target.value }))}
          />
        </div>
        <div className="settings-field">
          <label className="settings-label" htmlFor="bio">Bio</label>
          <textarea
            id="bio"
            className="settings-textarea"
            rows={4}
            value={form.bio}
            onChange={e => setForm(f => ({ ...f, bio: e.target.value }))}
          />
        </div>
        <button className="settings-save-btn" type="submit" disabled={saving}>
          {saving ? 'Saving…' : 'Save profile'}
        </button>
        {toast && <Toast message={toast.message} kind={toast.kind} />}
      </form>
    </section>
  );
}

function NotificationsTab({ auth }: { auth: string }) {
  const headers = { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' };
  const [prefs, setPrefs] = useState<Preferences>({ emailNotifications: false, pushNotifications: false });
  const [toast, setToast] = useState<{ message: string; kind: 'success' | 'error' } | null>(null);
  const [saving, setSaving] = useState(false);
  const [subscribing, setSubscribing] = useState(false);

  useEffect(() => {
    fetch('/api/me/preferences', { headers })
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((data: Preferences) => setPrefs(data))
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth]);

  function showToast(message: string, kind: 'success' | 'error') {
    setToast({ message, kind });
    setTimeout(() => setToast(null), 3500);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const r = await fetch('/api/me/preferences', {
        method: 'PUT',
        headers,
        body: JSON.stringify(prefs),
      });
      if (!r.ok) throw new Error(await r.text());
      showToast('Preferences saved.', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Save failed.', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function subscribePush() {
    setSubscribing(true);
    try {
      const kr = await fetch('/api/me/push-subscriptions/vapid-public-key', { headers });
      if (!kr.ok) throw new Error('Failed to fetch VAPID key.');
      const { publicKey } = await kr.json() as { publicKey: string };

      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicKey,
      });

      const r = await fetch('/api/me/push-subscriptions', {
        method: 'POST',
        headers,
        body: JSON.stringify(sub.toJSON()),
      });
      if (!r.ok) throw new Error(await r.text());
      showToast('Push notifications enabled.', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Subscription failed.', 'error');
    } finally {
      setSubscribing(false);
    }
  }

  return (
    <section className="settings-section">
      <form className="settings-form" onSubmit={save}>
        <div className="settings-field">
          <label className="settings-label">
            <input
              type="checkbox"
              checked={prefs.emailNotifications}
              onChange={e => setPrefs(p => ({ ...p, emailNotifications: e.target.checked }))}
            />
            {' '}Email notifications
          </label>
        </div>
        <div className="settings-field">
          <label className="settings-label">
            <input
              type="checkbox"
              checked={prefs.pushNotifications}
              onChange={e => setPrefs(p => ({ ...p, pushNotifications: e.target.checked }))}
            />
            {' '}Push notifications
          </label>
        </div>
        <button className="settings-save-btn" type="submit" disabled={saving}>
          {saving ? 'Saving…' : 'Save preferences'}
        </button>
      </form>
      <div className="settings-field" style={{ marginTop: 20 }}>
        <button className="settings-save-btn" type="button" onClick={subscribePush} disabled={subscribing}>
          {subscribing ? 'Subscribing…' : 'Enable browser push'}
        </button>
        <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>
          Subscribes this browser to Web Push via VAPID.
        </p>
      </div>
      {toast && <Toast message={toast.message} kind={toast.kind} />}
    </section>
  );
}

function PrivacyTab({ auth }: { auth: string }) {
  const headers = { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' };
  const [blocks, setBlocks] = useState<BlockedUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<{ message: string; kind: 'success' | 'error' } | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    fetch('/api/me/blocks', { headers })
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((data: BlockedUser[]) => setBlocks(data))
      .catch(() => {})
      .finally(() => setLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth]);

  useEffect(() => { load(); }, [load]);

  function showToast(message: string, kind: 'success' | 'error') {
    setToast({ message, kind });
    setTimeout(() => setToast(null), 3000);
  }

  async function unblock(userId: string) {
    try {
      const r = await fetch(`/api/me/blocks/${userId}`, { method: 'DELETE', headers });
      if (!r.ok) throw new Error(await r.text());
      setBlocks(b => b.filter(u => u.userId !== userId));
      showToast('User unblocked.', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unblock failed.', 'error');
    }
  }

  return (
    <section className="settings-section">
      <h3 style={{ marginTop: 0 }}>Blocked users</h3>
      {loading && <p className="muted">Loading…</p>}
      {!loading && blocks.length === 0 && <p className="muted">No blocked users.</p>}
      {!loading && blocks.length > 0 && (
        <ul className="settings-block-list">
          {blocks.map(u => (
            <li key={u.userId} className="settings-block-item">
              <span>{u.username || u.userId}</span>
              <button className="btn danger" onClick={() => unblock(u.userId)}>Unblock</button>
            </li>
          ))}
        </ul>
      )}
      {toast && <Toast message={toast.message} kind={toast.kind} />}
    </section>
  );
}

function SessionsTab() {
  return (
    <section className="settings-section">
      <p className="muted">Session management coming soon.</p>
    </section>
  );
}

export function SettingsPage({ authToken: authProp }: SettingsPageProps) {
  const auth = useAuth(authProp);
  const [tab, setTab] = useState<Tab>('profile');

  const tabs: { id: Tab; label: string }[] = [
    { id: 'profile', label: 'Profile' },
    { id: 'notifications', label: 'Notifications' },
    { id: 'privacy', label: 'Privacy' },
    { id: 'sessions', label: 'Sessions' },
  ];

  return (
    <div className="settings-page">
      <h1>Account settings</h1>
      <div className="settings-tabs">
        {tabs.map(t => (
          <button
            key={t.id}
            className={`settings-tab${tab === t.id ? ' active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'profile' && <ProfileTab auth={auth} />}
      {tab === 'notifications' && <NotificationsTab auth={auth} />}
      {tab === 'privacy' && <PrivacyTab auth={auth} />}
      {tab === 'sessions' && <SessionsTab />}
    </div>
  );
}
