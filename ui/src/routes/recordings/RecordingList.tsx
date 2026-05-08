import { useChannels } from '../../hooks/useChannels';
import { usePolling } from '../../hooks/usePolling';
import { Recordings } from '../dashboard/Recordings';

export function RecordingList() {
  const channels = useChannels();
  usePolling(channels.refresh, 30000, []);

  return <Recordings channels={channels} />;
}
