// DebugLog — persistent, time-stamped scrolling log for the WHEP viewer.
// Mirrors the #log panel from /admin/watch.html.

import { useEffect, useRef } from 'react';
import { cn } from '../../lib/cn';
import type { LogEntry } from '../../hooks/useWhep';

interface Props {
  entries: LogEntry[];
}

export function DebugLog({ entries }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries.length]);

  return (
    <div ref={ref} className="max-h-[200px] overflow-auto bg-[var(--panel)] border border-[var(--border)] rounded-md p-2.5 font-mono text-xs leading-relaxed">
      {entries.length === 0
        ? <div className="text-[var(--muted)]">no events yet</div>
        : entries.map((e, i) => (
            <div key={i} className={cn(
              'py-px',
              e.level === 'err' && 'text-[var(--red)]',
              e.level === 'warn' && 'text-[var(--yellow)]',
              e.level === 'info' && 'text-[var(--muted)]',
              e.level === 'ok' && 'text-[var(--green)]',
            )}>
              <span className="text-[var(--muted)]">[{new Date(e.ts).toLocaleTimeString()}]</span>{' '}
              {e.msg}
            </div>
          ))}
    </div>
  );
}
