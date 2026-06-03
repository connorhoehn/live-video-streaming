import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { Button } from '@connorhoehn/ui-components/shared';
import { api, type Channel } from '../../lib/api';
import { cn } from '../../lib/cn';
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
    <div className="flex flex-col gap-6 p-6 max-w-3xl mx-auto w-full">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Hangouts</h1>
        <p className="text-sm text-[var(--fg-muted)]">
          Real-time video rooms backed by the LVS SFU. Create one and share the link, or join an existing room below.
        </p>
      </header>

      <section className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-5 flex flex-col gap-3">
        <h2 className="text-base font-semibold">Start a new room</h2>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={newName}
            onChange={e => setNewName(e.target.value)}
            placeholder="Room name (optional)"
            className={cn(
              'flex-1 h-10 px-3 rounded-md border border-[var(--border)]',
              'bg-[var(--panel-2)] text-[var(--fg)] placeholder:text-[var(--fg-muted)]',
              'focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/40',
            )}
            onKeyDown={e => { if (e.key === 'Enter' && !creating) void createRoom(); }}
          />
          <Button
            variant="primary"
            size="md"
            onClick={() => { void createRoom(); }}
            disabled={creating}
          >
            {creating ? 'Creating…' : 'Create + Join'}
          </Button>
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <header className="flex items-center justify-between">
          <h2 className="text-base font-semibold">Open rooms</h2>
          <Button variant="ghost" size="sm" onClick={() => void refresh()} disabled={loading}>
            Refresh
          </Button>
        </header>

        {loadError && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400">
            {loadError}
          </div>
        )}

        {loading ? (
          <div className="text-sm text-[var(--fg-muted)]">Loading rooms…</div>
        ) : channels.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border)] px-4 py-8 text-center">
            <p className="text-sm text-[var(--fg-muted)]">
              No channels yet. Create one above to get started.
            </p>
          </div>
        ) : (
          <ul className="flex flex-col gap-2">
            {channels.map(ch => (
              <li key={ch.arn}>
                <button
                  type="button"
                  onClick={() => joinRoom(ch.arn)}
                  className={cn(
                    'w-full flex items-center justify-between gap-4 rounded-lg',
                    'border border-[var(--border)] bg-[var(--panel)] hover:bg-[var(--panel-2)]',
                    'px-4 py-3 text-left transition-colors',
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium truncate">{ch.name || ch.arn.split('/').pop()}</div>
                    <div className="text-xs text-[var(--fg-muted)] font-mono truncate mt-0.5">
                      {ch.arn}
                    </div>
                  </div>
                  <span className="text-sm text-[var(--accent)] shrink-0">Join →</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
