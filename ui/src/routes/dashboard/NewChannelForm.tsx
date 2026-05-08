// "+ New Channel" toolbar form.
// Optimistic insert: caller adds a placeholder channel immediately, then
// reconciles after the POST resolves.

import { useState, type KeyboardEvent } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import { api } from '../../lib/api';
import { saveKey } from '../../lib/storage';
import type { UseChannelsResult } from '../../hooks/useChannels';

interface Props {
  channels: UseChannelsResult;
  onCreated?: () => void;
  onError?: (prefix: string, msg: string) => void;
}

export function NewChannelForm({ channels, onCreated, onError }: Props) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  async function create() {
    const trimmed = name.trim();
    const tempArn = `__pending__/${Date.now()}`;
    channels.setOptimistic({ arn: tempArn, name: trimmed || 'new channel…' });
    setBusy(true);
    try {
      const ch = await api.createChannel(trimmed || undefined);
      channels.removeChannel(tempArn);
      if (ch.streamKey) saveKey(ch.arn, ch.streamKey);
      channels.upsertChannel(ch);
      setName('');
      onCreated?.();
      // Reconcile producer counts in the background.
      void channels.refresh();
    } catch (e) {
      channels.removeChannel(tempArn);
      onError?.('Create channel failed', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') void create();
  }

  return (
    <>
      <Button
        variant="primary"
        size="sm"
        id="new-channel-btn"
        title="Create channel"
        disabled={busy}
        onClick={() => void create()}
      >
        {busy ? <span className="inline-block w-3 h-3 border-2 border-current border-r-transparent rounded-full animate-spin" /> : null}+ New Channel
      </Button>
      <input
        id="new-channel-name"
        placeholder="channel name"
        maxLength={80}
        value={name}
        onChange={e => setName(e.target.value)}
        onKeyDown={onKey}
      />
    </>
  );
}
