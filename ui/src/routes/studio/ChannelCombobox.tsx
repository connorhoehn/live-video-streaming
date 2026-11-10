import { useMemo } from 'react';
import { Combobox, type ComboboxOption } from '@connorhoehn/ui-components/shared';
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
  className?: string;
}

/**
 * Searchable channel picker. Recently used channels come first, marked
 * "Recent"; every option carries the ARN tail as its second line so two
 * channels with the same name stay distinguishable.
 */
export function ChannelCombobox({ channels, selectedArn, onSelect, placeholder, disabled, className }: Props) {
  const options = useMemo<ComboboxOption[]>(() => {
    const recentArns = loadRecent();
    const recents = recentArns
      .map(arn => channels.find(c => c.arn === arn))
      .filter((c): c is ChannelOption => !!c);
    const rest = channels.filter(c => !recents.some(r => r.arn === c.arn));
    return [
      ...recents.map(c => ({ value: c.arn, label: c.name, description: arnTail(c.arn), meta: 'Recent' })),
      ...rest.map(c => ({ value: c.arn, label: c.name, description: arnTail(c.arn) })),
    ];
  }, [channels]);

  return (
    <Combobox
      aria-label="Channel"
      options={options}
      value={selectedArn}
      onChange={onSelect}
      placeholder={placeholder ?? 'Search channels…'}
      emptyMessage="No matches."
      filter={(o, q) => {
        const needle = q.trim().toLowerCase();
        return !needle || o.label.toLowerCase().includes(needle) || o.value.toLowerCase().includes(needle);
      }}
      disabled={disabled}
      className={className}
    />
  );
}
