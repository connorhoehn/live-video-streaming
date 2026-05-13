import { NavLink } from 'react-router-dom';
import { LayoutDashboard, Network, Server, BarChart3, Bell, Users, Box, TrendingUp, Shield, BookOpen, Layers, AppWindow } from 'lucide-react';

const navItems = [
  { to: '/', icon: LayoutDashboard, label: 'Overview' },
  { to: '/resources', icon: Layers, label: 'Resources' },
  { to: '/applications', icon: AppWindow, label: 'Applications' },
  { to: '/topology', icon: Network, label: 'Topology' },
  { to: '/nodes', icon: Server, label: 'Nodes' },
  { to: '/metrics', icon: BarChart3, label: 'Metrics' },
  { to: '/alerts', icon: Bell, label: 'Alerts' },
  { to: '/consumers', icon: Users, label: 'Consumers' },
  { to: '/services', icon: Box, label: 'Services' },
  { to: '/scaling', icon: TrendingUp, label: 'Scaling' },
  { to: '/policies', icon: Shield, label: 'Policies' },
  { to: '/runbooks', icon: BookOpen, label: 'Runbooks' },
];

export function Sidebar() {
  return (
    <aside className="flex w-60 flex-col border-r border-gray-800 bg-surface-1" data-testid="sidebar">
      <div className="flex h-14 items-center gap-2 border-b border-gray-800 px-4">
        <div className="h-7 w-7 rounded-md bg-brand-600 flex items-center justify-center"><Network className="h-4 w-4 text-white" /></div>
        <span className="text-sm font-semibold tracking-tight text-gray-100">distributed-core</span>
      </div>
      <nav className="flex-1 space-y-0.5 overflow-y-auto px-2 py-3" data-testid="nav">
        {navItems.map(({ to, icon: Icon, label }) => (
          <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => `flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors ${isActive ? 'bg-brand-600/15 text-brand-400 font-medium' : 'text-gray-400 hover:bg-surface-2 hover:text-gray-200'}`}>
            <Icon className="h-4 w-4 shrink-0" />{label}
          </NavLink>
        ))}
      </nav>
      <div className="border-t border-gray-800 px-4 py-3"><p className="text-xs text-gray-500">v0.14.1</p></div>
    </aside>
  );
}
