import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import { HangoutLayout, type HangoutLayoutParticipant } from '@connorhoehn/ui-components/video';
import { api } from '../lib/api';
import { cn } from '../lib/cn';
import { clearToken } from '../lib/storage';
import { useUI } from '../components/UIProvider';
import { useStudioPublisher } from '../hooks/useStudioPublisher';
import { useChannelParticipants } from '../hooks/useChannelParticipants';
import { ChannelCombobox, type ChannelOption } from './studio/ChannelCombobox';
import { StatusStrip, DetailsPanel } from './studio/StatusStrip';
import { PreviewOverlays } from './studio/PreviewOverlays';

export function Studio({ defaultArn }: { defaultArn?: string } = {}) {
  const { notify } = useUI();
  const [channels, setChannels]       = useState<ChannelOption[]>([]);
  const [selectedArn, setSelectedArn] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [placeholder, setPlaceholder] = useState('Loading channels…');
  const videoRef = useRef<HTMLVideoElement>(null);

  // Per-session participantId. Generated once when the Studio mounts and
  // forwarded to the WHIP endpoint so the multi-tile HangoutLayout (which
  // subscribes via WHEP) can filter the local broadcaster out of the
  // remote-participants list. Without a stable id, the SFU stamps
  // `whip-${Date.now()}` and the Studio can't recognise its own producer.
  const localParticipantId = useMemo(
    () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `studio-${Date.now()}`),
    [],
  );

  const {
    state, captureAndStart, stop, togglePause, setSource, setAudio,
  } = useStudioPublisher({
    selectedArn,
    recEnabled: useMemo(
      () => channels.find(c => c.arn === selectedArn)?.recEnabled ?? false,
      [channels, selectedArn],
    ),
    videoRef,
    localParticipantId,
  });

  // Only subscribe to remote participants while we're actually live —
  // wandering the UI in /studio shouldn't open WHEP fan-outs to every
  // producer on the cluster.
  const remoteParticipants = useChannelParticipants(
    state.publishing ? selectedArn : '',
    localParticipantId,
  );

  const hangoutParticipants = useMemo<HangoutLayoutParticipant[]>(
    () => remoteParticipants
      .filter((rp): rp is typeof rp & { stream: MediaStream } => rp.stream !== null)
      .map(rp => ({
        id: rp.id,
        displayName: rp.id,
        videoElement: <RemoteVideo stream={rp.stream} />,
      })),
    [remoteParticipants],
  );

  // Load channel list (with one retry on 401, mirroring vanilla behaviour).
  useEffect(() => {
    let cancelled = false;
    async function load(retry = false) {
      try {
        const list = await api.listChannels();
        if (cancelled) return;
        const opts: ChannelOption[] = list.map(c => ({
          ...c,
          name: c.name || c.arn.split('/').pop() || c.arn,
          recEnabled: !!c.recordingConfiguration?.enabled,
        }));
        setChannels(opts);
        setPlaceholder(opts.length ? 'Search channels…' : '(no channels — create one in Channels tab)');
        if (!retry) {
          const urlArn = defaultArn || new URLSearchParams(window.location.search).get('arn');
          if (urlArn && opts.some(c => c.arn === urlArn)) {
            setSelectedArn(urlArn);
          } else {
            const recent = (() => {
              try { return JSON.parse(localStorage.getItem('admin-channel-recent') || '[]') as string[]; }
              catch { return []; }
            })();
            const auto = recent.find((arn: string) => opts.some(c => c.arn === arn));
            if (auto) setSelectedArn(auto);
          }
        }
      } catch (e) {
        const err = e as { status?: number; message: string };
        if (err.status === 401 && !retry) { clearToken(); return load(true); }
        if (cancelled) return;
        setPlaceholder(`(failed to load: ${err.message})`);
        notify(`Failed to load channels: ${err.message}`, 'error');
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [notify]);

  const recEnabled = useMemo(
    () => channels.find(c => c.arn === selectedArn)?.recEnabled ?? false,
    [channels, selectedArn],
  );

  const isBusy = state.publishing || state.phase === 'connecting';
  const primaryDisabled = !selectedArn && !isBusy;
  const primaryVariant = isBusy ? 'danger-solid' : 'primary';
  const primaryLabel = state.phase === 'connecting'
    ? <><span className="inline-block w-3 h-3 border-2 border-current border-r-transparent rounded-full animate-spin" /><span>Connecting</span></>
    : isBusy ? 'Stop' : 'Go Live';

  function onPrimary() {
    if (state.publishing || state.phase === 'connecting') void stop();
    else void captureAndStart();
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-2.5 items-stretch flex-wrap max-md:flex-col max-md:gap-2">
        <div className="flex-1 min-w-[240px] relative">
          <ChannelCombobox
            channels={channels}
            selectedArn={selectedArn}
            onSelect={setSelectedArn}
            placeholder={placeholder}
            disabled={isBusy}
          />
        </div>
        <div className="inline-flex bg-[var(--panel2)] border border-[var(--border)] rounded-md p-0.5 gap-0.5">
          <button
            className={cn(
              'bg-transparent border-0 text-[var(--muted)] px-3 py-1.5 rounded cursor-pointer text-xs',
              state.source === 'cam' && 'bg-[var(--accent2)] text-white',
              state.source !== 'cam' && 'hover:text-[var(--text)]',
            )}
            onClick={() => void setSource('cam')}
          >Camera</button>
          <button
            className={cn(
              'bg-transparent border-0 text-[var(--muted)] px-3 py-1.5 rounded cursor-pointer text-xs',
              state.source === 'screen' && 'bg-[var(--accent2)] text-white',
              state.source !== 'screen' && 'hover:text-[var(--text)]',
            )}
            onClick={() => void setSource('screen')}
          >Screen</button>
        </div>
        <label className="inline-flex items-center gap-1.5 cursor-pointer select-none" title="Toggle audio">
          <input type="checkbox" className="absolute opacity-0 w-0 h-0 peer" checked={state.audio} onChange={e => setAudio(e.target.checked)} />
          <span className="w-8 h-[18px] bg-[#4a5260] rounded-full relative transition-colors peer-checked:bg-[var(--green)] after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-3.5 after:h-3.5 after:bg-white after:rounded-full after:transition-transform peer-checked:after:translate-x-3.5" />
          <span className="text-xs text-[var(--text)]">Audio</span>
        </label>
        <Button
          variant={primaryVariant}
          size="sm"
          className="flex-none min-w-[130px] justify-center text-sm font-semibold px-4.5 py-2.5 max-md:w-full"
          disabled={primaryDisabled}
          onClick={onPrimary}
        >{primaryLabel}</Button>
      </div>

      <div className="relative w-full">
        <video ref={videoRef} className="w-full aspect-video bg-black border border-[var(--border)] rounded-lg block max-h-[70vh] max-md:max-h-[50vh] object-contain" autoPlay muted playsInline />
        <PreviewOverlays stats={state.stats} paused={state.paused} />
      </div>

      <div className="flex items-center gap-2">
        <StatusStrip
          state={state}
          recEnabled={recEnabled}
          detailsOpen={detailsOpen}
          onToggleDetails={() => setDetailsOpen(v => !v)}
        />
        {state.sfuNode && (
          <span className="inline-flex items-center px-1.5 py-0.5 text-[10px] font-mono rounded bg-[var(--panel2)] text-[var(--muted)] border border-[var(--border)]">
            {state.sfuNode}
          </span>
        )}
      </div>

      {detailsOpen && <DetailsPanel state={state} />}

      {state.publishing && hangoutParticipants.length > 0 && (
        <div className="flex flex-col gap-2">
          <h4 className="m-0 text-[11px] font-semibold text-[var(--muted)] uppercase tracking-wide">
            Channel · {hangoutParticipants.length} other participant{hangoutParticipants.length === 1 ? '' : 's'}
          </h4>
          <HangoutLayout
            participants={hangoutParticipants}
            mode="auto"
            className="max-h-[40vh]"
          />
        </div>
      )}

      {state.publishing && (
        <div className="flex gap-2 items-center flex-wrap bg-[var(--panel)] border border-[var(--border)] rounded-lg px-3 py-2">
          <Button
            variant={state.paused ? 'primary' : 'ghost'}
            size="sm"
            onClick={togglePause}
          >{state.paused ? 'Resume' : 'Pause'}</Button>
        </div>
      )}
    </div>
  );
}

/**
 * Thin wrapper that imperatively binds a MediaStream to a <video> via
 * srcObject. Used to render remote participants inside HangoutLayout.
 */
function RemoteVideo({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} autoPlay playsInline muted={false} className="w-full h-full object-cover" />;
}
