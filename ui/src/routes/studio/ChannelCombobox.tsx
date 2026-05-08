import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../../lib/cn';
import type { Channel } from '../../lib/api';
import { arnTail } from '../../lib/media';
import { loadRecent } from '../../lib/storage';

export interface ChannelOption extends Channel {
  recEnabled: boolean;
}

interface Props {
  channels: ChannelOption[];
  selectedArn: string;
  onSelect: (arn: string) => void;
  placeholder?: string;
  disabled?: boolean;
}

interface Group { label: string; items: ChannelOption[] }

export function ChannelCombobox({ channels, selectedArn, onSelect, placeholder, disabled }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [open, setOpen]         = useState(false);
  const [filter, setFilter]     = useState('');
  const [activeIdx, setActive]  = useState(-1);

  // Sync the input value with the selected channel name (when not actively
  // filtering).
  const selectedName = useMemo(() => {
    const c = channels.find(c => c.arn === selectedArn);
    return c ? c.name : '';
  }, [channels, selectedArn]);

  useEffect(() => {
    if (!open && inputRef.current) inputRef.current.value = selectedName;
  }, [selectedName, open]);

  // Outside-click closes the menu.
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (!containerRef.current) return;
      if (!containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  const groups: Group[] = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const recentArns = loadRecent();
    const recents = !q
      ? recentArns.map(arn => channels.find(c => c.arn === arn)).filter((c): c is ChannelOption => !!c)
      : [];
    const matches = channels.filter(c => {
      if (!q) return !recents.some(r => r.arn === c.arn);
      return c.name.toLowerCase().includes(q) || c.arn.toLowerCase().includes(q);
    });
    const out: Group[] = [];
    if (recents.length) out.push({ label: 'Recent', items: recents });
    if (matches.length) out.push({ label: recents.length ? 'All channels' : '', items: matches });
    return out;
  }, [filter, channels]);

  const flat: ChannelOption[] = useMemo(() => groups.flatMap(g => g.items), [groups]);

  function select(arn: string) {
    onSelect(arn);
    setOpen(false);
    setFilter('');
    setActive(-1);
    if (inputRef.current) inputRef.current.value = channels.find(c => c.arn === arn)?.name ?? '';
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive(i => Math.min(flat.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(i => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      if (activeIdx >= 0 && flat[activeIdx]) {
        e.preventDefault();
        select(flat[activeIdx].arn);
      }
    } else if (e.key === 'Escape') {
      setOpen(false);
      inputRef.current?.blur();
    }
  }

  return (
    <div className="relative" ref={containerRef}>
      <input
        ref={inputRef}
        type="text"
        autoComplete="off"
        spellCheck={false}
        className="w-full bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] px-3 pr-8 py-2.5 rounded-md text-sm focus:outline-none focus:border-[var(--accent)]"
        placeholder={placeholder ?? 'Search channels…'}
        defaultValue={selectedName}
        disabled={disabled}
        onFocus={() => setOpen(true)}
        onChange={e => { setFilter(e.target.value); setOpen(true); setActive(-1); }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          if (inputRef.current && inputRef.current.value !== selectedName) {
            inputRef.current.value = selectedName;
          }
        }}
      />
      <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--muted)] pointer-events-none text-[10px]">&#9662;</span>
      {open && (
        <div className="absolute top-[calc(100%+4px)] left-0 right-0 bg-[var(--panel)] border border-[var(--border)] rounded-md max-h-80 overflow-y-auto z-50 shadow-[0_8px_24px_rgba(0,0,0,0.35)]" role="listbox">
          {groups.length === 0 && <div className="px-3 py-2.5 text-[var(--muted)] text-xs text-center">No matches.</div>}
          {(() => {
            let i = 0;
            return groups.map((g, gi) => (
              <div key={gi}>
                {g.label && <div className="px-3 py-1.5 text-[11px] uppercase tracking-wide text-[var(--muted)] bg-[var(--panel2)] border-b border-[var(--border)] sticky top-0">{g.label}</div>}
                {g.items.map(c => {
                  const idx = i++;
                  return (
                    <div
                      key={c.arn}
                      className={cn(
                        'px-3 py-2 cursor-pointer border-b border-[var(--border)] last:border-b-0',
                        idx === activeIdx ? 'bg-[var(--row-hover)]' : 'hover:bg-[var(--row-hover)]',
                      )}
                      role="option"
                      aria-selected={idx === activeIdx}
                      onMouseEnter={() => setActive(idx)}
                      onMouseDown={e => { e.preventDefault(); select(c.arn); }}
                    >
                      <div className="text-[var(--text)] text-[13px]">{c.name}</div>
                      <div className="text-[var(--muted)] text-[11px] font-mono mt-0.5">{arnTail(c.arn)}</div>
                    </div>
                  );
                })}
              </div>
            ));
          })()}
        </div>
      )}
    </div>
  );
}
