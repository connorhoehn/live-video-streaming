import { useAuth } from '../hooks/useAuth';
import { LogOut } from 'lucide-react';

export function Header() {
  const { logout } = useAuth();
  return (
    <header className="flex h-14 items-center justify-between border-b border-gray-800 bg-surface-1 px-6" data-testid="header">
      <h1 className="text-sm font-medium text-gray-300">Control Plane</h1>
      <div className="flex items-center gap-4">
        <button onClick={logout} data-testid="logout-btn" className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-gray-400 hover:bg-surface-2 hover:text-gray-200">
          <LogOut className="h-3.5 w-3.5" />Logout
        </button>
      </div>
    </header>
  );
}
