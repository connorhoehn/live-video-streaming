// DebugLog — persistent, time-stamped log for the WHEP viewer.
// Mirrors the #log panel from /admin/watch.html.

import { useMemo } from 'react';
import { LogStream, type LogLevel, type LogLine } from '@connorhoehn/ui-components/shared';
import type { LogEntry } from '../../hooks/useWhep';

const LEVEL: Record<LogEntry['level'], LogLevel> = {
  err: 'error',
  warn: 'warn',
  info: 'info',
  ok: 'info',
};

interface Props {
  entries: LogEntry[];
}

export function DebugLog({ entries }: Props) {
  const lines = useMemo<LogLine[]>(
    () => entries.map((e, i) => ({
      id: `${e.ts}-${i}`,
      timestamp: new Date(e.ts).toLocaleTimeString(),
      level: LEVEL[e.level],
      message: e.msg,
    })),
    [entries],
  );
  return (
    <LogStream
      title="Debug log"
      lines={lines}
      follow
      showLevel
      maxHeight="200px"
      emptyMessage="no events yet"
    />
  );
}
