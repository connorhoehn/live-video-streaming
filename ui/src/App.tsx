import { Routes, Route, Navigate, NavLink } from 'react-router';
import { Dashboard } from './routes/Dashboard';
import { Studio } from './routes/Studio';
import { TestClient } from './routes/TestClient';
import { Watch } from './routes/Watch';
import { HlsWatch } from './routes/HlsWatch';
import { UIProvider } from './components/UIProvider';
import { ThemeToggle } from './components/ThemeToggle';
import { cn } from './lib/cn';

const navLinkClass = ({ isActive }: { isActive: boolean }) =>
  cn(
    'px-3 py-1.5 rounded-md text-sm no-underline transition-colors',
    isActive
      ? 'bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)]'
      : 'border border-transparent text-[var(--muted)] hover:text-[var(--text)]',
  );

export function App() {
  return (
    <UIProvider>
      <div className="min-h-screen flex flex-col bg-[var(--bg)] text-[var(--text)]">
        <header className="sticky top-0 z-50 bg-[var(--panel)] border-b border-[var(--border)] px-5 py-2.5 flex items-center gap-4">
          <h1 className="m-0 text-base font-semibold whitespace-nowrap">Ops Dashboard</h1>
          <nav className="flex gap-1">
            <NavLink to="/dashboard" className={navLinkClass}>Dashboard</NavLink>
            <NavLink to="/studio"    className={navLinkClass}>Studio</NavLink>
            <NavLink to="/watch"     className={navLinkClass}>Watch (WebRTC)</NavLink>
            <NavLink to="/hls"       className={navLinkClass}>Watch (HLS)</NavLink>
            <NavLink to="/test"      className={navLinkClass}>Test client</NavLink>
          </nav>
          <div className="flex-1" />
          <ThemeToggle />
        </header>
        <main className="flex-1 max-w-[1280px] mx-auto w-full px-5 py-4">
          <Routes>
            <Route path="/"          element={<Navigate to="/dashboard" replace />} />
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/studio"    element={<Studio />} />
            <Route path="/watch"     element={<Watch />} />
            <Route path="/hls"       element={<HlsWatch />} />
            <Route path="/test"      element={<TestClient />} />
            <Route path="*"          element={<div className="text-center text-[var(--muted)] py-12">Not found</div>} />
          </Routes>
        </main>
      </div>
    </UIProvider>
  );
}
