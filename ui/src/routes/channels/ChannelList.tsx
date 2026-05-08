import { useState } from 'react';
import { useChannels } from '../../hooks/useChannels';
import { usePolling } from '../../hooks/usePolling';
import { Channels } from '../dashboard/Channels';

export function ChannelList() {
  const channels = useChannels();
  const [search, setSearch] = useState('');

  usePolling(channels.refresh, 5000, []);

  return <Channels channels={channels} search={search} onSearch={setSearch} />;
}
