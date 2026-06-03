import { Outlet, NavLink } from 'react-router';
import { cn } from '../lib/cn';
import { ThemeToggle } from '../components/ThemeToggle';
import { Breadcrumbs } from '../components/Breadcrumbs';

/**
 * Local-dev only: derive which SFU pod this tab is bound to from the
 * host port. The Tiltfile fans out staggered port-forwards
 * (sfu-0 → :3901, sfu-1 → :3911, sfu-2 → :3921), so the port we
 * connected on uniquely identifies the pod handling our requests.
 * Returns null in production / cloud where ports aren't staggered.
 */
function currentSfuLabel(): string | null {
  if (typeof window === 'undefined') return null;
  const h = window.location.hostname;
  if (h !== 'localhost' && h !== '127.0.0.1') return null;
  const port = parseInt(window.location.port || '0', 10);
  if (!port || port < 3901 || port > 3990) return null;
  const ordinal = Math.floor((port - 3901) / 10);
  return `sfu-${ordinal}`;
}

const sidebarLink = ({ isActive }: { isActive: boolean }) =>
  cn(
    'block px-3 py-2 rounded-md text-sm no-underline transition-colors',
    isActive
      ? 'bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] font-medium'
      : 'border border-transparent text-[var(--muted)] hover:text-[var(--text)] hover:bg-[var(--panel2)]',
  );

export function DashboardLayout() {
  const sfu = currentSfuLabel();
  return (
    <div className="min-h-screen flex bg-[var(--bg)] text-[var(--text)]">
      <aside className="hidden md:flex flex-col w-[200px] shrink-0 border-r border-[var(--border)] bg-[var(--panel)] p-3 gap-1 sticky top-0 h-screen overflow-y-auto">
        <h1 className="text-sm font-semibold px-3 py-2 mb-2">SFU Ops</h1>
        {sfu ? (
          <div className="px-3 py-1.5 mb-1 text-[11px] text-[var(--muted)] border border-[var(--border)] rounded-md bg-[var(--panel2)]">
            Bound to <span className="font-mono text-[var(--accent)]">{sfu}</span>
          </div>
        ) : null}
        <NavLink to="/channels" className={sidebarLink}>Channels</NavLink>
        <NavLink to="/hangout" className={sidebarLink}>Hangouts</NavLink>
        <NavLink to="/nodes" className={sidebarLink}>Nodes</NavLink>
        <NavLink to="/cluster" className={sidebarLink}>Cluster</NavLink>
        <NavLink to="/recordings" className={sidebarLink}>Recordings</NavLink>
        <NavLink to="/metrics" className={sidebarLink}>Metrics</NavLink>
        <div className="flex-1" />
        <div className="px-3 py-2">
          <ThemeToggle />
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        <header className="sticky top-0 z-50 bg-[var(--panel)] border-b border-[var(--border)] px-5 py-2 flex items-center gap-4 md:hidden">
          <MobileNav />
          <h1 className="text-sm font-semibold">SFU Ops</h1>
          <div className="flex-1" />
          <ThemeToggle />
        </header>
        <div className="px-5 pt-3">
          <Breadcrumbs />
        </div>
        <main className="flex-1 max-w-[1280px] w-full px-5 py-4">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

function MobileNav() {
  return (
    <nav className="flex gap-1 overflow-x-auto">
      <NavLink to="/channels" className={({ isActive }) => cn('text-xs px-2 py-1 rounded no-underline', isActive ? 'text-[var(--text)] bg-[var(--panel2)]' : 'text-[var(--muted)]')}>Ch</NavLink>
      <NavLink to="/hangout" className={({ isActive }) => cn('text-xs px-2 py-1 rounded no-underline', isActive ? 'text-[var(--text)] bg-[var(--panel2)]' : 'text-[var(--muted)]')}>Hangouts</NavLink>
      <NavLink to="/nodes" className={({ isActive }) => cn('text-xs px-2 py-1 rounded no-underline', isActive ? 'text-[var(--text)] bg-[var(--panel2)]' : 'text-[var(--muted)]')}>Nodes</NavLink>
      <NavLink to="/cluster" className={({ isActive }) => cn('text-xs px-2 py-1 rounded no-underline', isActive ? 'text-[var(--text)] bg-[var(--panel2)]' : 'text-[var(--muted)]')}>Cluster</NavLink>
      <NavLink to="/recordings" className={({ isActive }) => cn('text-xs px-2 py-1 rounded no-underline', isActive ? 'text-[var(--text)] bg-[var(--panel2)]' : 'text-[var(--muted)]')}>Rec</NavLink>
      <NavLink to="/metrics" className={({ isActive }) => cn('text-xs px-2 py-1 rounded no-underline', isActive ? 'text-[var(--text)] bg-[var(--panel2)]' : 'text-[var(--muted)]')}>Metrics</NavLink>
    </nav>
  );
}
