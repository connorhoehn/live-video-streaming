import { useState } from 'react';
import { cn } from '../../lib/cn';
import type { DebugSnapshot, DebugEvent } from './useHangoutDebug';

const KIND_COLOR: Record<DebugEvent['kind'], string> = {
  phase:         'text-emerald-400',
  ice:           'text-sky-400',
  conn:          'text-sky-400',
  roster:        'text-amber-400',
  'fetch-error': 'text-red-400',
  note:          'text-[var(--fg-muted)]',
};

export function HangoutDebugPanel({ snap, onClose }: { snap: DebugSnapshot; onClose: () => void }) {
  const [tab, setTab] = useState<'state' | 'roster' | 'events' | 'raw'>('state');

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text);
  };

  const snapshotJson = JSON.stringify(snap, replacer, 2);

  return (
    <aside
      className={cn(
        'absolute top-0 right-0 bottom-0 z-20 w-[420px] max-w-[80vw]',
        'flex flex-col bg-[var(--panel)]/95 backdrop-blur-md',
        'border-l border-[var(--border)] shadow-2xl',
      )}
      role="complementary"
      aria-label="Hangout debug panel"
    >
      <header className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)]">
        <div className="flex flex-col">
          <h3 className="text-sm font-semibold">Debug</h3>
          <span className="text-[10px] text-[var(--fg-muted)] font-mono">
            {snap.sfuNode ?? 'sfu: ?'} · ts={new Date().toISOString().slice(11, 19)}Z
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => copy(snapshotJson)}
            className="text-xs px-2 py-1 rounded border border-[var(--border)] hover:bg-[var(--panel-2)]"
          >
            Copy JSON
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close debug panel"
            className="h-7 w-7 grid place-items-center rounded hover:bg-[var(--panel-2)] text-lg leading-none"
          >
            ×
          </button>
        </div>
      </header>

      <nav className="flex items-center gap-1 px-2 py-1 border-b border-[var(--border)] text-xs">
        <TabButton active={tab === 'state'}  onClick={() => setTab('state')}>State</TabButton>
        <TabButton active={tab === 'roster'} onClick={() => setTab('roster')}>Roster</TabButton>
        <TabButton active={tab === 'events'} onClick={() => setTab('events')}>
          Events <span className="opacity-50">({snap.events.length})</span>
        </TabButton>
        <TabButton active={tab === 'raw'}    onClick={() => setTab('raw')}>Raw</TabButton>
      </nav>

      <div className="flex-1 min-h-0 overflow-auto p-3 text-xs font-mono">
        {tab === 'state' && <StateTab snap={snap} />}
        {tab === 'roster' && <RosterTab snap={snap} />}
        {tab === 'events' && <EventsTab events={snap.events} />}
        {tab === 'raw' && <pre className="whitespace-pre-wrap break-all leading-snug">{snapshotJson}</pre>}
      </div>
    </aside>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'px-2 py-1 rounded transition-colors',
        active
          ? 'bg-[var(--panel-2)] text-[var(--fg)]'
          : 'text-[var(--fg-muted)] hover:text-[var(--fg)]',
      )}
    >
      {children}
    </button>
  );
}

function StateTab({ snap }: { snap: DebugSnapshot }) {
  return (
    <dl className="grid grid-cols-[110px_1fr] gap-y-1.5 gap-x-3">
      <Row label="Phase">
        <span className={phaseColor(snap.phase)}>{snap.phase}</span>
      </Row>
      <Row label="Publisher">
        <span>{snap.publisherPhase}{snap.publishing ? ' (publishing)' : ''}</span>
      </Row>
      <Row label="ICE">
        <span className={iceColor(snap.iceState)}>{snap.iceState}</span>
      </Row>
      <Row label="PC">
        <span className={iceColor(snap.connState)}>{snap.connState}</span>
      </Row>
      <Row label="Audio">
        <span>{snap.audio ? 'on' : 'muted'}{snap.paused ? ' · paused' : ''}</span>
      </Row>
      <Row label="ARN">
        <span className="break-all opacity-80">{snap.arn || '(none)'}</span>
      </Row>
      <Row label="Local id">
        <span className="break-all">{snap.localParticipantId}</span>
      </Row>
      <Row label="SFU node">
        <span>{snap.sfuNode ?? '?'}</span>
      </Row>
      <Row label="WHIP res">
        <span className="break-all opacity-80">{snap.whipResource ?? '–'}</span>
      </Row>
      <Row label="Speaker">
        <span>{snap.activeSpeakerId ? snap.activeSpeakerId.slice(0, 8) : '(silent)'}</span>
      </Row>
    </dl>
  );
}

function RosterTab({ snap }: { snap: DebugSnapshot }) {
  const localProducers = snap.producers.filter(p => p.participantId === snap.localParticipantId);
  const remoteFromSfu = new Map<string, string[]>();
  for (const p of snap.producers) {
    if (p.participantId === snap.localParticipantId) continue;
    const list = remoteFromSfu.get(p.participantId) ?? [];
    list.push(p.kind);
    remoteFromSfu.set(p.participantId, list);
  }
  const subscribed = new Map(snap.remotes.map(r => [r.id, r]));
  const allRemoteIds = new Set([...remoteFromSfu.keys(), ...subscribed.keys()]);

  return (
    <div className="flex flex-col gap-3">
      <Section
        title="SFU view"
        meta={
          snap.producersError
            ? <span className="text-red-400">err: {snap.producersError}</span>
            : snap.producersFetchedAt
              ? <span className="text-[var(--fg-muted)]">
                  fetched {ago(snap.producersFetchedAt)}
                </span>
              : null
        }
      >
        <div className="space-y-1">
          <RosterRow
            id={snap.localParticipantId}
            label="self"
            kinds={localProducers.map(p => p.kind)}
            status={localProducers.length ? 'publishing' : (snap.publishing ? 'no-producer' : 'idle')}
          />
          {Array.from(allRemoteIds).map(id => {
            const kinds = remoteFromSfu.get(id) ?? [];
            const sub = subscribed.get(id);
            let status: RosterStatus;
            if (!kinds.length) status = 'ghost-subscribed';
            else if (!sub) status = 'ghost';
            else status = 'live';
            return (
              <RosterRow
                key={id}
                id={id}
                label="remote"
                kinds={kinds.length ? kinds : (sub ? ['(subscribed but SFU lost producer)'] : ['(producer in SFU only)'])}
                status={status}
                extra={sub
                  ? `audio:${sub.hasAudio ? 'y' : 'n'} video:${sub.hasVideo ? 'y' : 'n'}`
                  : undefined
                }
              />
            );
          })}
          {allRemoteIds.size === 0 && (
            <div className="text-[var(--fg-muted)] text-[11px] pl-1">(no remotes)</div>
          )}
        </div>
      </Section>

      {snap.ghostProducerIds.length > 0 && (
        <Section title="Ghosts" meta={<span className="text-red-400">{snap.ghostProducerIds.length}</span>}>
          <p className="text-[11px] text-[var(--fg-muted)] mb-1">
            Producers SFU reports but the UI isn't subscribed to — typically
            stale entries from a prior session that the channel reaper hasn't
            cleaned up. WHEP to these will 409.
          </p>
          <ul className="space-y-0.5">
            {snap.ghostProducerIds.map(id => (
              <li key={id} className="text-red-400 break-all">{id}</li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}

function EventsTab({ events }: { events: DebugEvent[] }) {
  if (events.length === 0) {
    return <div className="text-[var(--fg-muted)]">No events yet.</div>;
  }
  return (
    <ul className="space-y-0.5 leading-snug">
      {[...events].reverse().map((e, i) => (
        <li key={`${e.ts}-${i}`} className="flex gap-2">
          <span className="opacity-50 shrink-0">{new Date(e.ts).toISOString().slice(11, 23)}</span>
          <span className={cn('shrink-0 w-12', KIND_COLOR[e.kind])}>{e.kind}</span>
          <span className="break-all">{e.payload}</span>
        </li>
      ))}
    </ul>
  );
}

type RosterStatus = 'publishing' | 'no-producer' | 'idle' | 'live' | 'ghost' | 'ghost-subscribed';

const ROSTER_STATUS_COLOR: Record<RosterStatus, string> = {
  publishing:        'text-emerald-400',
  live:              'text-emerald-400',
  idle:              'text-[var(--fg-muted)]',
  'no-producer':     'text-amber-400',
  ghost:             'text-red-400',
  'ghost-subscribed':'text-amber-400',
};

function RosterRow({
  id, label, kinds, status, extra,
}: {
  id: string;
  label: string;
  kinds: string[];
  status: RosterStatus;
  extra?: string;
}) {
  return (
    <div className="rounded border border-[var(--border)] bg-[var(--panel-2)]/40 px-2 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] uppercase tracking-wide text-[var(--fg-muted)]">{label}</span>
        <span className={cn('text-[10px] font-medium', ROSTER_STATUS_COLOR[status])}>{status}</span>
      </div>
      <div className="break-all">{id}</div>
      <div className="text-[10px] text-[var(--fg-muted)] mt-0.5">
        kinds: {kinds.join(', ') || '—'}{extra ? ` · ${extra}` : ''}
      </div>
    </div>
  );
}

function Section({ title, meta, children }: { title: string; meta?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section>
      <header className="flex items-center justify-between mb-1.5">
        <h4 className="text-[10px] uppercase tracking-wide text-[var(--fg-muted)]">{title}</h4>
        <span className="text-[10px]">{meta}</span>
      </header>
      {children}
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-[var(--fg-muted)]">{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function phaseColor(p: string) {
  if (p === 'joined') return 'text-emerald-400';
  if (p === 'joining' || p === 'reconnecting') return 'text-amber-400';
  if (p === 'failed') return 'text-red-400';
  return 'text-[var(--fg-muted)]';
}

function iceColor(s: string) {
  if (s === 'connected' || s === 'completed') return 'text-emerald-400';
  if (s === 'checking' || s === 'new') return 'text-amber-400';
  if (s === 'failed' || s === 'disconnected') return 'text-red-400';
  return 'text-[var(--fg-muted)]';
}

function ago(ts: number): string {
  const ms = Date.now() - ts;
  if (ms < 1000) return `${ms}ms ago`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s ago`;
  return `${Math.floor(ms / 60000)}m ago`;
}

function replacer(_key: string, value: unknown): unknown {
  if (value instanceof MediaStream) return `<MediaStream id=${value.id} tracks=${value.getTracks().length}>`;
  if (value instanceof MediaStreamTrack) return `<MediaStreamTrack kind=${value.kind}>`;
  return value;
}
