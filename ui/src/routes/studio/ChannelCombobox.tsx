// Channel picker — searchable combobox with keyboard navigation. Sorts most
// recent at the top (a la public/admin/studio/channels.js).

import { useEffect, useMemo, useRef, useState } from 'react';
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
    <div className="combobox" ref={containerRef}>
      <input
        ref={inputRef}
        type="text"
        autoComplete="off"
        spellCheck={false}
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
      <span className="caret">&#9662;</span>
      {open && (
        <div className="combobox-menu" role="listbox">
          {groups.length === 0 && <div className="combobox-empty">No matches.</div>}
          {(() => {
            let i = 0;
            return groups.map((g, gi) => (
              <div key={gi}>
                {g.label && <div className="group-label">{g.label}</div>}
                {g.items.map(c => {
                  const idx = i++;
                  return (
                    <div
                      key={c.arn}
                      className={`combobox-item${idx === activeIdx ? ' active' : ''}`}
                      role="option"
                      aria-selected={idx === activeIdx}
                      onMouseEnter={() => setActive(idx)}
                      onMouseDown={e => { e.preventDefault(); select(c.arn); }}
                    >
                      <div className="name">{c.name}</div>
                      <div className="arn">{arnTail(c.arn)}</div>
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
