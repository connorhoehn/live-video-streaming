// HangoutPreJoin — Google Meet-style green room. Renders the camera
// preview and "N people are in this call" state BEFORE the user
// publishes. Calling onJoin signals HangoutRoom to switch from the
// pre-join state into the live publishing flow.
//
// State machine for the Join button:
//   pre-join-loading   → spinner (initial render, before /ready lands)
//   cam-denied         → big error card, Join disabled
//   cam-blocked        → ditto, with retry CTA
//   pre-join-ok        → Join enabled, label "Join now"
//   pre-join-empty     → Join enabled, label "Join now" (you're first)
//   pre-join-pending   → Join enabled, label "Join now" but subtitle
//                        explains other publishers are still
//                        connecting (helpful context, not blocking)

import { useEffect, useRef } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import { cn } from '../../lib/cn';
import { useChannelReady } from '../../hooks/useChannelReady';
import { usePreJoinCamera, type PreJoinPermission } from '../../hooks/usePreJoinCamera';

interface Props {
  arn: string;
  channelName: string;
  /** Called when the user clicks Join. Carries the user's mic/cam
   *  intent so the publishing flow can spawn the real stream in the
   *  same mute state. */
  onJoin: (intent: { audio: boolean; video: boolean }) => void;
  onCancel: () => void;
}

export function HangoutPreJoin({ arn, channelName, onJoin, onCancel }: Props) {
  const cam = usePreJoinCamera(true);
  const { ready, loading: readyLoading, error: readyError } = useChannelReady(arn);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (videoRef.current && cam.stream) videoRef.current.srcObject = cam.stream;
  }, [cam.stream]);

  const isCamReady = cam.permission === 'granted';
  const joinDisabled = !isCamReady;
  const peopleLabel = buildPeopleLabel(ready, readyLoading, readyError);

  return (
    <div className="flex flex-col h-full min-h-0 bg-[var(--bg)] text-[var(--fg)]">
      <header className="flex items-center justify-between px-6 py-4 border-b border-[var(--border)] bg-[var(--panel)]">
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold truncate">{channelName}</h1>
          <p className="text-xs text-[var(--fg-muted)] mt-0.5">{peopleLabel}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
      </header>

      <main className="flex-1 min-h-0 flex flex-col lg:flex-row gap-6 p-6 max-w-6xl mx-auto w-full">
        {/* Left: live camera preview */}
        <section className="lg:flex-1 min-h-0">
          <div className="relative aspect-video w-full rounded-xl overflow-hidden border border-[var(--border)] bg-black">
            {cam.stream && (
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className={cn(
                  'w-full h-full object-cover scale-x-[-1]',
                  !cam.videoEnabled && 'opacity-0',
                )}
              />
            )}
            {!cam.videoEnabled && (
              <div className="absolute inset-0 grid place-items-center text-[var(--fg-muted)] text-sm">
                Camera off
              </div>
            )}
            {!cam.stream && cam.permission === 'pending' && (
              <div className="absolute inset-0 grid place-items-center">
                <Spinner />
              </div>
            )}
            {!cam.stream && cam.permission !== 'pending' && cam.permission !== 'granted' && (
              <PermissionFallback permission={cam.permission} message={cam.errorMessage} onRetry={cam.retry} />
            )}
          </div>

          {/* Pre-flight mic/cam toggles below the preview */}
          <div className="mt-4 flex items-center justify-center gap-3">
            <ToggleButton
              active={cam.audioEnabled}
              onClick={cam.toggleAudio}
              label={cam.audioEnabled ? 'Mute mic before joining' : 'Unmute mic before joining'}
              icon={cam.audioEnabled ? <MicOnIcon /> : <MicOffIcon />}
              disabled={!isCamReady}
            />
            <ToggleButton
              active={cam.videoEnabled}
              onClick={cam.toggleVideo}
              label={cam.videoEnabled ? 'Turn camera off before joining' : 'Turn camera on before joining'}
              icon={cam.videoEnabled ? <CamOnIcon /> : <CamOffIcon />}
              disabled={!isCamReady}
            />
          </div>
        </section>

        {/* Right: room status + Join CTA */}
        <section className="lg:w-96 flex flex-col">
          <div className="flex-1">
            <h2 className="text-2xl font-semibold mb-2">Ready to join?</h2>
            <p className="text-sm text-[var(--fg-muted)] mb-6">{peopleLabel}</p>

            <ParticipantList ready={ready} />

            {ready?.state === 'pending' && (
              <p className="mt-4 text-xs text-amber-400 flex items-center gap-2">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
                Other publishers are still connecting — you can join anyway.
              </p>
            )}
          </div>

          <div className="mt-6 flex flex-col gap-3">
            <Button
              variant="primary"
              size="lg"
              onClick={() => onJoin({ audio: cam.audioEnabled, video: cam.videoEnabled })}
              disabled={joinDisabled}
            >
              {joinDisabled ? 'Allow camera to join' : 'Join now'}
            </Button>
            <button
              type="button"
              onClick={onCancel}
              className="text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] transition-colors text-center"
            >
              Back to rooms
            </button>
          </div>
        </section>
      </main>
    </div>
  );
}

function buildPeopleLabel(
  ready: ReturnType<typeof useChannelReady>['ready'],
  loading: boolean,
  error: string | null,
): string {
  if (error) return 'Could not check room status — you can still try to join';
  if (loading || !ready) return 'Checking room…';
  if (ready.state === 'empty') return "You'll be the first one in this room";
  const count = ready.participants.length;
  if (ready.state === 'ready') {
    return count === 1
      ? '1 person is in this call'
      : `${count} people are in this call`;
  }
  // pending
  return count === 1
    ? "1 person is joining (connecting…)"
    : `${count} people are joining (connecting…)`;
}

function ParticipantList({ ready }: { ready: ReturnType<typeof useChannelReady>['ready'] }) {
  if (!ready || ready.participants.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="text-xs uppercase tracking-wide text-[var(--fg-muted)]">In the room</div>
      <ul className="flex flex-col gap-1.5">
        {ready.participants.slice(0, 8).map((p) => (
          <li key={p.participantId} className="flex items-center gap-2 text-sm">
            <Avatar id={p.participantId} />
            <span className="font-mono text-xs truncate">{p.participantId.slice(0, 8)}</span>
            <span className={cn(
              'ml-auto text-[10px] uppercase tracking-wide',
              p.ready ? 'text-emerald-400' : 'text-amber-400',
            )}>
              {p.ready ? 'live' : 'connecting'}
            </span>
          </li>
        ))}
        {ready.participants.length > 8 && (
          <li className="text-xs text-[var(--fg-muted)]">+{ready.participants.length - 8} more</li>
        )}
      </ul>
    </div>
  );
}

function Avatar({ id }: { id: string }) {
  // Deterministic background from the id hash — simple visual identity
  // without server-fetched profile data. Replaces with real avatars
  // when the platform-api exposes them.
  const hue = simpleHash(id) % 360;
  return (
    <div
      className="h-6 w-6 rounded-full grid place-items-center text-[10px] font-semibold uppercase text-white shrink-0"
      style={{ backgroundColor: `hsl(${hue}, 50%, 45%)` }}
    >
      {id.slice(0, 2)}
    </div>
  );
}

function simpleHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function PermissionFallback({
  permission,
  message,
  onRetry,
}: {
  permission: PreJoinPermission;
  message: string | null;
  onRetry: () => void;
}) {
  const title = permission === 'denied' || permission === 'blocked'
    ? 'Camera access blocked'
    : permission === 'no-device'
      ? 'No camera detected'
      : 'Camera unavailable';
  return (
    <div className="absolute inset-0 grid place-items-center p-6 text-center">
      <div className="max-w-sm flex flex-col items-center gap-3">
        <div className="h-10 w-10 rounded-full bg-amber-500/15 grid place-items-center text-amber-400">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="2" y1="2" x2="22" y2="22" />
            <path d="m22 8-6 4 6 4V8Z" />
            <path d="M10.5 6.5h3.5a2 2 0 0 1 2 2v2.5" />
            <path d="M2 6.5v9a2 2 0 0 0 2 2h7" />
          </svg>
        </div>
        <div className="text-base font-semibold">{title}</div>
        {message && <p className="text-xs text-[var(--fg-muted)]">{message}</p>}
        {(permission === 'denied' || permission === 'blocked' || permission === 'no-device') && (
          <Button variant="ghost" size="sm" onClick={onRetry}>Try again</Button>
        )}
      </div>
    </div>
  );
}

function Spinner() {
  return (
    <svg width="32" height="32" viewBox="0 0 24 24" className="animate-spin text-[var(--fg-muted)]" aria-hidden>
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" strokeOpacity="0.25" />
      <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function ToggleButton({
  active, onClick, label, icon, disabled,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  icon: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'inline-flex items-center justify-center h-11 w-11 rounded-full transition-colors border border-[var(--border)]',
        active
          ? 'bg-[var(--panel-2)] hover:bg-[var(--panel-3)] text-[var(--fg)]'
          : 'bg-red-500/15 hover:bg-red-500/25 text-red-400',
        disabled && 'opacity-40 cursor-not-allowed',
      )}
    >
      {icon}
    </button>
  );
}

function MicOnIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" y1="19" x2="12" y2="22" />
    </svg>
  );
}
function MicOffIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="2" y1="2" x2="22" y2="22" />
      <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
      <path d="M15 9.34V5a3 3 0 0 0-5.94-.6" />
      <path d="M17 16.95A7 7 0 0 1 5 12v-2" />
      <path d="M19 10v2a7 7 0 0 1-.11 1.23" />
      <line x1="12" y1="19" x2="12" y2="22" />
    </svg>
  );
}
function CamOnIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m22 8-6 4 6 4V8Z" />
      <rect x="2" y="6" width="14" height="12" rx="2" ry="2" />
    </svg>
  );
}
function CamOffIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="2" y1="2" x2="22" y2="22" />
      <path d="M10.5 6.5h3.5a2 2 0 0 1 2 2v2.5" />
      <path d="M2 6.5v9a2 2 0 0 0 2 2h7" />
      <path d="m22 8-6 4 6 4V8Z" />
    </svg>
  );
}
