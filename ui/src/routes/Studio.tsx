// Studio page — full port of public/admin/studio.html. Wires the channel
// combobox + source/audio toggles + primary go/stop button into the
// useStudioPublisher hook, and renders the preview, status strip, details
// panel, and stats/netq overlays.

import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { clearToken } from '../lib/storage';
import { useUI } from '../components/UIProvider';
import { useStudioPublisher } from '../hooks/useStudioPublisher';
import { ChannelCombobox, type ChannelOption } from './studio/ChannelCombobox';
import { StatusStrip, DetailsPanel } from './studio/StatusStrip';
import { PreviewOverlays } from './studio/PreviewOverlays';

export function Studio() {
  const { notify } = useUI();
  const [channels, setChannels]       = useState<ChannelOption[]>([]);
  const [selectedArn, setSelectedArn] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [placeholder, setPlaceholder] = useState('Loading channels…');
  const videoRef = useRef<HTMLVideoElement>(null);

  const {
    state, captureAndStart, stop, togglePause, setSource, setAudio,
  } = useStudioPublisher({
    selectedArn,
    recEnabled: useMemo(
      () => channels.find(c => c.arn === selectedArn)?.recEnabled ?? false,
      [channels, selectedArn],
    ),
    videoRef,
  });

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
          const urlArn = new URLSearchParams(window.location.search).get('arn');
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
  const primaryClass = isBusy
    ? 'btn stop primary-go'
    : 'btn primary go primary-go';
  const primaryLabel = state.phase === 'connecting'
    ? <><span className="spinner" /><span>Connecting</span></>
    : isBusy ? 'Stop' : 'Go Live';

  function onPrimary() {
    if (state.publishing || state.phase === 'connecting') void stop();
    else void captureAndStart();
  }

  return (
    <div className="studio">
      <div className="top-bar">
        <div className="channel-wrap">
          <ChannelCombobox
            channels={channels}
            selectedArn={selectedArn}
            onSelect={setSelectedArn}
            placeholder={placeholder}
            disabled={isBusy}
          />
        </div>
        <div className="segmented">
          <button
            className={state.source === 'cam' ? 'active' : ''}
            onClick={() => void setSource('cam')}
          >Camera</button>
          <button
            className={state.source === 'screen' ? 'active' : ''}
            onClick={() => void setSource('screen')}
          >Screen</button>
        </div>
        <label className="switch" title="Toggle audio">
          <input type="checkbox" checked={state.audio} onChange={e => setAudio(e.target.checked)} />
          <span className="track" />
          <span className="lbl">Audio</span>
        </label>
        <button
          className={primaryClass}
          disabled={primaryDisabled}
          onClick={onPrimary}
        >{primaryLabel}</button>
      </div>

      <div className="preview-wrap">
        <video ref={videoRef} autoPlay muted playsInline />
        <PreviewOverlays stats={state.stats} paused={state.paused} />
      </div>

      <StatusStrip
        state={state}
        recEnabled={recEnabled}
        detailsOpen={detailsOpen}
        onToggleDetails={() => setDetailsOpen(v => !v)}
      />

      {detailsOpen && <DetailsPanel state={state} />}

      {state.publishing && (
        <div className="toolbar">
          <button
            className={`btn${state.paused ? ' primary' : ''}`}
            onClick={togglePause}
          >{state.paused ? 'Resume' : 'Pause'}</button>
        </div>
      )}
    </div>
  );
}
