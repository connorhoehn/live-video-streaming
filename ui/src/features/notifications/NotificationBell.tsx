import { useCallback, useEffect, useRef, useState } from 'react';

interface Notification {
  id: string;
  type: 'invite' | 'creator_live' | 'raid' | 'lobby_approved' | 'recording_ready' | 'transcript_ready' | string;
  payload: Record<string, unknown>;
  createdAt: string;
  unread?: boolean;
}

interface ListResponse {
  notifications: Notification[];
  nextCursor: string | null;
  unreadCount: number;
}

interface NotificationBellProps {
  userId: string;
  authToken?: string;
  onNavigate?: (path: string) => void;
}

function getAuth(prop?: string) {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

function notifLabel(n: Notification): string {
  switch (n.type) {
    case 'invite': return `You were invited to "${(n.payload.sessionTitle as string) || 'a session'}"`;
    case 'creator_live': return `${(n.payload.creatorName as string) || 'A creator'} is live`;
    case 'raid': return `Raid from ${(n.payload.fromName as string) || 'someone'}`;
    case 'lobby_approved': return 'Your lobby request was approved';
    case 'recording_ready': return 'Recording is ready';
    case 'transcript_ready': return 'Transcript is ready';
    default: return n.type.replace(/_/g, ' ');
  }
}

function notifPath(n: Notification): string | null {
  switch (n.type) {
    case 'invite':
    case 'creator_live':
    case 'raid':
    case 'lobby_approved':
      return n.payload.sessionId ? `/sessions/${n.payload.sessionId as string}` : null;
    case 'recording_ready':
    case 'transcript_ready':
      return n.payload.sessionId ? `/sessions/${n.payload.sessionId as string}/replay` : null;
    default: return null;
  }
}

function fmtAge(iso: string): string {
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

export function NotificationBell({ userId, authToken: authProp, onNavigate }: NotificationBellProps) {
  const auth = getAuth(authProp);
  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const headers = { Authorization: `Bearer ${auth}` };

  const fetchNotifications = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/me/notifications?limit=20', { headers });
      if (res.ok) {
        const data = await res.json() as ListResponse;
        setNotifications(data.notifications);
        setUnreadCount(data.unreadCount);
      }
    } finally {
      setLoading(false);
    }
  }, [auth]);

  // Initial load and periodic refresh when closed
  useEffect(() => {
    void fetchNotifications();
    const iv = setInterval(() => { if (!open) void fetchNotifications(); }, 30_000);
    return () => clearInterval(iv);
  }, [fetchNotifications, open]);

  // Real-time WS push
  useEffect(() => {
    if (!userId) return;
    const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/me/notifications/ws?token=${encodeURIComponent(auth)}`;
    let ws: WebSocket;
    let retryTimeout: ReturnType<typeof setTimeout>;
    function connect() {
      ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      ws.onmessage = (e) => {
        try {
          const notif = JSON.parse(e.data as string) as Notification;
          setNotifications(prev => [{ ...notif, unread: true }, ...prev].slice(0, 50));
          setUnreadCount(c => c + 1);
        } catch { /* ignore */ }
      };
      ws.onclose = () => {
        retryTimeout = setTimeout(connect, 5000);
      };
    }
    connect();
    return () => {
      clearTimeout(retryTimeout);
      ws.onclose = null;
      ws.close();
      wsRef.current = null;
    };
  }, [userId, auth]);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    function onClick(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [open]);

  async function markAllRead() {
    await fetch('/api/me/notifications/read', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: 'all' }),
    });
    setNotifications(prev => prev.map(n => ({ ...n, unread: false })));
    setUnreadCount(0);
  }

  async function markOneRead(id: string) {
    await fetch('/api/me/notifications/read', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [id] }),
    });
    setNotifications(prev => prev.map(n => n.id === id ? { ...n, unread: false } : n));
    setUnreadCount(c => Math.max(0, c - 1));
  }

  function handleNotifClick(n: Notification) {
    if (n.unread) void markOneRead(n.id);
    const path = notifPath(n);
    if (path && onNavigate) onNavigate(path);
    setOpen(false);
  }

  return (
    <div className="notif-bell" ref={dropdownRef}>
      <button
        className={`notif-bell-btn${unreadCount > 0 ? ' has-unread' : ''}`}
        aria-label={`Notifications${unreadCount > 0 ? `, ${unreadCount} unread` : ''}`}
        onClick={() => { setOpen(o => !o); if (!open) void fetchNotifications(); }}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 01-3.46 0" />
        </svg>
        {unreadCount > 0 && (
          <span className="notif-badge" aria-hidden="true">{unreadCount > 99 ? '99+' : unreadCount}</span>
        )}
      </button>

      {open && (
        <div className="notif-dropdown" role="dialog" aria-label="Notifications">
          <div className="notif-header">
            <span className="notif-title">Notifications</span>
            {unreadCount > 0 && (
              <button className="notif-mark-all" onClick={markAllRead}>Mark all read</button>
            )}
          </div>
          <div className="notif-list">
            {loading && notifications.length === 0 && (
              <p className="notif-empty muted">Loading…</p>
            )}
            {!loading && notifications.length === 0 && (
              <p className="notif-empty muted">No notifications yet.</p>
            )}
            {notifications.map(n => (
              <button
                key={n.id}
                className={`notif-item${n.unread ? ' unread' : ''}`}
                onClick={() => handleNotifClick(n)}
              >
                <span className="notif-dot" aria-hidden={!n.unread} />
                <span className="notif-body">
                  <span className="notif-msg">{notifLabel(n)}</span>
                  <span className="notif-age muted">{fmtAge(n.createdAt)}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
