// DebugLog — persistent, time-stamped scrolling log for the WHEP viewer.
// Mirrors the #log panel from /admin/watch.html.

import { useEffect, useRef } from 'react';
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
    <div ref={ref} className="watch-log">
      {entries.length === 0
        ? <div className="watch-log-empty">no events yet</div>
        : entries.map((e, i) => (
            <div key={i} className={`watch-log-row ${e.level}`}>
              <span className="watch-log-ts">[{new Date(e.ts).toLocaleTimeString()}]</span>{' '}
              {e.msg}
            </div>
          ))}
    </div>
  );
}
