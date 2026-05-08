// Ops Dashboard — ported from public/admin/index.html.
// Tab switcher (Channels / Recordings / Nodes / Metrics) + keyboard
// shortcuts (`c`/`r`/`n`/`m`/`t`/`?`). Channel state lives in useChannels
// so the Recordings dropdown can reuse it.

import { useEffect, useState } from 'react';
import { Modal } from '@connorhoehn/ui-components/shared';
import { cn } from '../lib/cn';
import { useChannels } from '../hooks/useChannels';
import { usePolling } from '../hooks/usePolling';
import { Channels } from './dashboard/Channels';
import { Recordings } from './dashboard/Recordings';
import { Nodes } from './dashboard/Nodes';
import { Metrics } from './dashboard/Metrics';
import { Cluster } from './dashboard/Cluster';
import { getTheme, setTheme } from '../lib/storage';

type Tab = 'channels' | 'recordings' | 'nodes' | 'metrics' | 'cluster';

const TAB_KEYS: Record<string, Tab> = {
  c: 'channels',
  r: 'recordings',
  n: 'nodes',
  m: 'metrics',
  l: 'cluster',
};

export function Dashboard() {
  const [tab, setTab] = useState<Tab>('channels');
  const [search, setSearch] = useState('');
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [theme, setThemeState] = useState(getTheme());
  const channels = useChannels();

  // Apply theme to <html>.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    setTheme(theme);
  }, [theme]);

  // Channels: poll every 5s while channels tab is visible.
  // Always refresh once on mount (so Recordings dropdown is populated).
  usePolling(channels.refresh, tab === 'channels' ? 5000 : 30000, [tab]);

  // Keyboard shortcuts.
  useEffect(() => {
    const isTyping = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName.toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (shortcutsOpen) { setShortcutsOpen(false); return; }
      }
      if (isTyping(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '?') { setShortcutsOpen(true); return; }
      if (e.key === '/') {
        e.preventDefault();
        const el = document.getElementById('search-box') as HTMLInputElement | null;
        el?.focus(); el?.select();
        return;
      }
      if (e.key === 't') { setThemeState(t => t === 'light' ? 'dark' : 'light'); return; }
      const next = TAB_KEYS[e.key];
      if (next) { setTab(next); return; }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shortcutsOpen]);

  const lastPolled = channels.lastPolledAt
    ? `last poll ${new Date(channels.lastPolledAt).toLocaleTimeString()}`
    : 'connecting…';

  return (
    <div className="dash">
      <div className="topnav" style={{ marginBottom: 16 }}>
        <h1 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Ops Dashboard</h1>
        <div className="flex gap-1">
          <button className={cn('bg-transparent border border-transparent text-[var(--muted)] px-3 py-1.5 rounded-md cursor-pointer font-[inherit] hover:text-[var(--text)]', tab === 'channels' && 'text-[var(--text)] bg-[var(--panel2)] border-[var(--border)]')} onClick={() => setTab('channels')}>Channels</button>
          <button className={cn('bg-transparent border border-transparent text-[var(--muted)] px-3 py-1.5 rounded-md cursor-pointer font-[inherit] hover:text-[var(--text)]', tab === 'recordings' && 'text-[var(--text)] bg-[var(--panel2)] border-[var(--border)]')} onClick={() => setTab('recordings')}>Recordings</button>
          <button className={cn('bg-transparent border border-transparent text-[var(--muted)] px-3 py-1.5 rounded-md cursor-pointer font-[inherit] hover:text-[var(--text)]', tab === 'nodes' && 'text-[var(--text)] bg-[var(--panel2)] border-[var(--border)]')} onClick={() => setTab('nodes')}>Nodes</button>
          <button className={cn('bg-transparent border border-transparent text-[var(--muted)] px-3 py-1.5 rounded-md cursor-pointer font-[inherit] hover:text-[var(--text)]', tab === 'metrics' && 'text-[var(--text)] bg-[var(--panel2)] border-[var(--border)]')} onClick={() => setTab('metrics')}>Metrics</button>
          <button className={cn('bg-transparent border border-transparent text-[var(--muted)] px-3 py-1.5 rounded-md cursor-pointer font-[inherit] hover:text-[var(--text)]', tab === 'cluster' && 'text-[var(--text)] bg-[var(--panel2)] border-[var(--border)]')} onClick={() => setTab('cluster')}>Cluster</button>
        </div>
        <span className="ml-auto text-[var(--muted)] text-xs">
          {channels.error ? `error: ${channels.error}` : `${channels.channels.length} channel(s) — ${lastPolled}`}
        </span>
        <button className="bg-transparent border-none text-[var(--muted)] cursor-pointer text-base p-1 hover:text-[var(--text)]" title="Toggle theme (t)" onClick={() => setThemeState(t => t === 'light' ? 'dark' : 'light')}>
          {theme === 'light' ? '☽' : '☀'}
        </button>
        <button className="bg-transparent border-none text-[var(--muted)] cursor-pointer text-base p-1 hover:text-[var(--text)]" title="Keyboard shortcuts (?)" onClick={() => setShortcutsOpen(true)}>?</button>
      </div>

      {tab === 'channels'   ? <Channels channels={channels} search={search} onSearch={setSearch} /> : null}
      {tab === 'recordings' ? <Recordings channels={channels} /> : null}
      {tab === 'nodes'      ? <Nodes /> : null}
      {tab === 'metrics'    ? <Metrics /> : null}
      {tab === 'cluster'    ? <Cluster /> : null}

      <Modal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} title="Keyboard Shortcuts" maxWidth={440}>
        <table className="w-full">
          <tbody>
            {[['?', 'Show this overlay'], ['/', 'Focus search'], ['t', 'Toggle theme'], ['Esc', 'Close modal'], ['c', 'Channels tab'], ['r', 'Recordings tab'], ['n', 'Nodes tab'], ['m', 'Metrics tab'], ['l', 'Cluster tab']].map(([key, desc]) => (
              <tr key={key}><td className="py-1.5 px-1 border-b border-[var(--border)] w-[110px]"><span className="inline-block px-1.5 py-px bg-[var(--kbd-bg)] border border-[var(--border)] border-b-2 rounded font-mono text-[11px] text-[var(--muted)]">{key}</span></td><td className="py-1.5 px-1 border-b border-[var(--border)]">{desc}</td></tr>
            ))}
          </tbody>
        </table>
      </Modal>
    </div>
  );
}
