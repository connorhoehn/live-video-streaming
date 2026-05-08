// SPA root: nav, theme toggle, and the route-tree wrapped in <UIProvider>
// so toast/error/confirm primitives are available everywhere.

import { Routes, Route, Navigate, NavLink } from 'react-router-dom';
import { Dashboard } from './routes/Dashboard';
import { Studio } from './routes/Studio';
import { TestClient } from './routes/TestClient';
import { Watch } from './routes/Watch';
import { HlsWatch } from './routes/HlsWatch';
import { UIProvider } from './components/UIProvider';
import { ThemeToggle } from './components/ThemeToggle';

export function App() {
  return (
    <UIProvider>
      <div className="app">
        <header className="topnav">
          <h1>Ops Dashboard</h1>
          <div className="nav-links">
            <NavLink to="/dashboard" className={({ isActive }) => (isActive ? 'active' : '')}>Dashboard</NavLink>
            <NavLink to="/studio"    className={({ isActive }) => (isActive ? 'active' : '')}>Studio</NavLink>
            <NavLink to="/watch"     className={({ isActive }) => (isActive ? 'active' : '')}>Watch (WebRTC)</NavLink>
            <NavLink to="/hls"       className={({ isActive }) => (isActive ? 'active' : '')}>Watch (HLS)</NavLink>
            <NavLink to="/test"      className={({ isActive }) => (isActive ? 'active' : '')}>Test client</NavLink>
          </div>
          <div className="spacer" />
          <ThemeToggle />
        </header>
        <main>
          <Routes>
            <Route path="/"          element={<Navigate to="/dashboard" replace />} />
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/studio"    element={<Studio />} />
            <Route path="/watch"     element={<Watch />} />
            <Route path="/hls"       element={<HlsWatch />} />
            <Route path="/test"      element={<TestClient />} />
            <Route path="*"          element={<div className="empty">Not found</div>} />
          </Routes>
        </main>
      </div>
    </UIProvider>
  );
}
