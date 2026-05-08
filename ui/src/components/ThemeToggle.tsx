import { useEffect, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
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
    <Button variant="ghost" size="sm" title="Toggle theme" onClick={toggle}>
      {theme === 'light' ? '☾' : '☀'}
    </Button>
  );
}
