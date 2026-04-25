// Dark/light theme toggle. Reads + writes the same localStorage key as the
// vanilla admin pages so the user's choice persists across both UIs.

import { useEffect, useState } from 'react';
import { getTheme, setTheme, type Theme } from '../lib/storage';

function applyTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
}

export function ThemeToggle() {
  const [theme, setLocal] = useState<Theme>(() => getTheme());
  useEffect(() => { applyTheme(theme); }, [theme]);
  const toggle = () => {
    const next: Theme = theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    setLocal(next);
  };
  return (
    <button className="icon-btn" title="Toggle theme" onClick={toggle}>
      {theme === 'light' ? '☾' : '☀'}
    </button>
  );
}
