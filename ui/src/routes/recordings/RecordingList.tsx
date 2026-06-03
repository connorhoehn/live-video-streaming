import { useChannels } from '../../hooks/useChannels';
import { usePolling } from '../../hooks/usePolling';
import { Recordings } from '../dashboard/Recordings';

// Tighter poll (10s) than the channels list elsewhere uses — recordings
// finalize within a few seconds of a call ending, so 30s caused a "where's
// my recording" gap that confused operators. The /api/channels/:arn/recordings
// fetches inside Recordings are cheap (under 100ms typical), so the per-tab
// overhead is negligible.
export function RecordingList() {
  const channels = useChannels();
  usePolling(channels.refresh, 10000, []);
  return <Recordings channels={channels} />;
}
