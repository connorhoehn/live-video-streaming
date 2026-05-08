import { useState } from 'react';
import { cn } from '../../lib/cn';
import type { StatsSnapshot } from '../../hooks/useStudioPublisher';

interface Props {
  stats: StatsSnapshot | null;
  paused: boolean;
}

const barBase = 'w-[3px] rounded-[1px]';
const barColors: Record<string, string> = {
  good: 'bg-[var(--green)]',
  medium: 'bg-[var(--yellow)]',
  poor: 'bg-[var(--red)]',
  dead: 'bg-[var(--red)]',
};
const barCounts: Record<string, number> = { good: 4, medium: 3, poor: 2, dead: 1 };

export function PreviewOverlays({ stats, paused }: Props) {
  const [expanded, setExpanded] = useState(false);
  if (!stats) return null;

  const fpsLabel  = stats.fps != null ? ` · ${Math.round(stats.fps)} fps` : '';
  const lossLabel = ` · loss ${stats.lossPct.toFixed(1)}%`;
  const netqLabelMap: Record<NonNullable<StatsSnapshot['netq']>, string> = {
    good: 'good', medium: 'fair', poor: 'poor', dead: 'no data',
  };

  return (
    <>
      <div
        className={cn(
          'absolute left-2 bottom-3 bg-black/65 text-white px-2 py-1 rounded font-mono text-xs backdrop-blur-sm cursor-pointer transition-[padding]',
          expanded && 'px-3 py-2 leading-relaxed',
        )}
        title="Tap to expand"
        onClick={() => setExpanded(v => !v)}
      >
        <span>{stats.bitrateLabel}{fpsLabel}{lossLabel}</span>
        {paused && <span className="text-[var(--yellow)] ml-1.5">PAUSED</span>}
        <div className={cn('mt-1 text-[11px] text-[#c0c8d0]', expanded ? 'block' : 'hidden')}>
          bytes: {stats.bytes.toLocaleString()} · packets: {stats.packets.toLocaleString()} · lost: {stats.lost}
        </div>
      </div>
      {stats.netq && (
        <div className="absolute right-2 top-2 bg-black/65 text-white px-2 py-1 rounded text-[11px] inline-flex items-center gap-1.5">
          <span className="inline-flex gap-0.5 items-end h-3">
            {[4, 7, 10, 12].map((h, i) => (
              <span key={i} className={cn(barBase, i < barCounts[stats.netq!] ? barColors[stats.netq!] : 'bg-[#4a5260]')} style={{ height: `${h}px` }} />
            ))}
          </span>
          <span>{netqLabelMap[stats.netq]}</span>
        </div>
      )}
    </>
  );
}
