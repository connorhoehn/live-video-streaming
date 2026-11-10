import { useCallback, useEffect, useState } from 'react';
import type { ThemeMode } from '@connorhoehn/ui-components/shared';
import { getTheme, setTheme } from '../lib/storage';

/**
 * The admin UI's light/dark mode. The component library reads
 * `data-theme` on <html>, so applying the mode is one attribute write;
 * the choice persists under the same localStorage key the legacy admin
 * pages used.
 */
export function useThemeMode(): [ThemeMode, (mode: ThemeMode) => void] {
  const [mode, setMode] = useState<ThemeMode>(() => getTheme());
  useEffect(() => {
    document.documentElement.dataset.theme = mode;
  }, [mode]);
  const change = useCallback((next: ThemeMode) => {
    setTheme(next);
    setMode(next);
  }, []);
  return [mode, change];
}
