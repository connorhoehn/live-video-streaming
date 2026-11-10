import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  Button,
  CollectionPage,
  Inline,
  Input,
  Text,
} from '@connorhoehn/ui-components/shared';
import { api, type Channel } from '../../lib/api';
import { useUI } from '../../components/UIProvider';

export function HangoutLobby() {
  const navigate = useNavigate();
  const { notify } = useUI();

  const [channels, setChannels] = useState<Channel[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const list = await api.listChannels();
      setChannels(list);
    } catch (e: unknown) {
      setLoadError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const createRoom = useCallback(async () => {
    const name = newName.trim() || `Room ${new Date().toLocaleTimeString()}`;
    setCreating(true);
    try {
      // Recording on by default for hangouts. composePerPeer=true switches
      // RecordingManager into multi-leg mode: one ffmpeg per participant,
      // composed into a Google-Meet-style grid at finalize via xstack,
      // plus per-peer audio tracks preserved in record.tracks[] for
      // future transcription pipelines (Whisper / Deepgram diarization).
      const ch = await api.createChannel(name, {
        recordingConfiguration: {
          enabled: true,
          destination: 'local',
          composePerPeer: true,
        } as never, // server schema accepts extra fields; type bump pending
        thumbnailConfig:        { enabled: true, intervalSeconds: 10 },
      });
      notify(`Created “${ch.name}”`, 'success');
      navigate(`/hangout/${encodeURIComponent(ch.arn)}`);
    } catch (e: unknown) {
      notify(`Failed to create room: ${(e as Error).message}`, 'error');
    } finally {
      setCreating(false);
    }
  }, [newName, notify, navigate]);

  const joinRoom = useCallback((arn: string) => {
    navigate(`/hangout/${encodeURIComponent(arn)}`);
  }, [navigate]);

  return (
    <CollectionPage<Channel>
      title="Hangouts"
      description="Real-time video rooms backed by the LVS SFU. Create one and share the link, or join an existing room below."
      gutter="page"
      headerActions={
        <Inline gap="sm">
          <Input
            size="sm"
            aria-label="Room name"
            value={newName}
            onChange={e => setNewName(e.target.value)}
            placeholder="Room name (optional)"
            onKeyDown={e => { if (e.key === 'Enter' && !creating) void createRoom(); }}
          />
          <Button
            variant="primary"
            size="sm"
            onClick={() => { void createRoom(); }}
            disabled={creating}
          >
            {creating ? 'Creating…' : 'Create + Join'}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void refresh()} disabled={loading}>
            Refresh
          </Button>
        </Inline>
      }
      loading={loading}
      error={loadError}
      onRetry={() => void refresh()}
      empty={{ title: 'No channels yet', description: 'Create a room above to get started.' }}
      table={{
        'aria-label': 'Open rooms',
        data: channels,
        keyField: ch => ch.arn,
        onRowClick: ch => joinRoom(ch.arn),
        columns: [
          {
            key: 'name',
            header: 'Room',
            truncate: true,
            render: ch => ch.name || ch.arn.split('/').pop(),
          },
          {
            key: 'arn',
            header: 'ARN',
            truncate: true,
            render: ch => <Text size="xs" tone="secondary" className="font-mono" truncate>{ch.arn}</Text>,
          },
        ],
        rowActions: ch => (
          <Button variant="link" size="sm" onClick={e => { e.stopPropagation(); joinRoom(ch.arn); }}>Join →</Button>
        ),
      }}
    />
  );
}
