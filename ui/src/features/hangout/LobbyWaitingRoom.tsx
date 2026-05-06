import { useCallback, useEffect, useRef, useState } from 'react';

interface LobbyWaitingRoomProps {
  sessionId: string;
  authToken?: string;
  onApproved: (token: string) => void;
  onDenied: (reason?: string) => void;
  onCancel: () => void;
}

type LobbyStatus = 'waiting' | 'approved' | 'denied';

const POLL_MS = 5000;

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

export function LobbyWaitingRoom({ sessionId, authToken: authProp, onApproved, onDenied, onCancel }: LobbyWaitingRoomProps) {
  const auth = getAuth(authProp);
  const [status, setStatus] = useState<LobbyStatus>('waiting');
  const [deniedReason, setDeniedReason] = useState<string | undefined>();
  const [elapsedSec, setElapsedSec] = useState(0);
  const [audioEnabled, setAudioEnabled] = useState(true);
  const [videoEnabled, setVideoEnabled] = useState(true);
  const videoRef = useRef<HTMLVideoElement>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const elapsedTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const resolvedRef = useRef(false);
  const [channelArn, setChannelArn] = useState('');

  // Start local preview
  useEffect(() => {
    let cancelled = false;
    navigator.mediaDevices.getUserMedia({ video: true, audio: true })
      .then(stream => {
        if (cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
        localStreamRef.current = stream;
        if (videoRef.current) videoRef.current.srcObject = stream;
      })
      .catch(() => { /* permission denied — no preview */ });
    return () => {
      cancelled = true;
      localStreamRef.current?.getTracks().forEach(t => t.stop());
    };
  }, []);

  // Elapsed timer
  useEffect(() => {
    elapsedTimer.current = setInterval(() => setElapsedSec(s => s + 1), 1000);
    return () => { if (elapsedTimer.current) clearInterval(elapsedTimer.current); };
  }, []);

  // Fetch session to get channelArn for WebSocket
  useEffect(() => {
    async function fetchSession() {
      try {
        const r = await fetch(`/api/sessions/${sessionId}`, {
          headers: { Authorization: `Bearer ${auth}` },
        });
        if (!r.ok) return;
        const s = await r.json() as { claimedResources?: { channelArn?: string } };
        if (s.claimedResources?.channelArn) setChannelArn(s.claimedResources.channelArn);
      } catch { /* best-effort */ }
    }
    void fetchSession();
  }, [sessionId, auth]);

  // Listen to lobby_update on chat WebSocket
  useEffect(() => {
    if (!channelArn) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${proto}//${window.location.host}/api/channels/${encodeURIComponent(channelArn)}/chat?token=${auth}`
    );
    wsRef.current = ws;

    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(ev.data as string) as {
          type?: string; Type?: string;
          action?: string;
          token?: string;
          reason?: string;
          userId?: string;
        };
        const type = (msg.type ?? msg.Type ?? '').toLowerCase();
        if (type !== 'lobby_update') return;
        if (resolvedRef.current) return;

        const myUserId = localStorage.getItem('user-id') || '';
        if (msg.userId && myUserId && msg.userId !== myUserId) return;

        if (msg.action === 'approved' && msg.token) {
          resolvedRef.current = true;
          setStatus('approved');
          onApproved(msg.token);
        } else if (msg.action === 'denied') {
          resolvedRef.current = true;
          setStatus('denied');
          setDeniedReason(msg.reason);
          onDenied(msg.reason);
        }
      } catch { /* ignore */ }
    });

    return () => { ws.close(); wsRef.current = null; };
  }, [channelArn, auth, onApproved, onDenied]);

  // Polling fallback for lobby status
  const poll = useCallback(async () => {
    if (resolvedRef.current) return;
    try {
      const r = await fetch(`/api/sessions/${sessionId}/join`, {
        headers: { Authorization: `Bearer ${auth}` },
      });
      if (!r.ok) return;
      const data = await r.json() as { status?: string; token?: string; reason?: string };
      if (resolvedRef.current) return;

      if (data.status === 'approved' && data.token) {
        resolvedRef.current = true;
        setStatus('approved');
        onApproved(data.token);
      } else if (data.status === 'denied') {
        resolvedRef.current = true;
        setStatus('denied');
        setDeniedReason(data.reason);
        onDenied(data.reason);
      }
    } catch { /* best-effort */ }
  }, [sessionId, auth, onApproved, onDenied]);

  useEffect(() => {
    pollTimer.current = setInterval(poll, POLL_MS);
    return () => { if (pollTimer.current) clearInterval(pollTimer.current); };
  }, [poll]);

  function toggleAudio() {
    const next = !audioEnabled;
    setAudioEnabled(next);
    localStreamRef.current?.getAudioTracks().forEach(t => { t.enabled = next; });
  }

  function toggleVideo() {
    const next = !videoEnabled;
    setVideoEnabled(next);
    localStreamRef.current?.getVideoTracks().forEach(t => { t.enabled = next; });
  }

  function formatElapsed(sec: number): string {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  if (status === 'denied') {
    return (
      <div className="lobby-waiting-room denied">
        <div className="lobby-icon">❌</div>
        <h2>Join request denied</h2>
        {deniedReason && <p className="muted">{deniedReason}</p>}
        <button className="btn" onClick={onCancel}>Back</button>
      </div>
    );
  }

  if (status === 'approved') {
    return (
      <div className="lobby-waiting-room approved">
        <div className="lobby-icon">✅</div>
        <h2>Joining…</h2>
      </div>
    );
  }

  return (
    <div className="lobby-waiting-room" role="region" aria-label="Waiting room">
      <h2>Waiting to join</h2>
      <p className="muted">The host will let you in shortly.</p>

      <div className="lobby-preview-wrap">
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          className={`lobby-preview-video${!videoEnabled ? ' video-hidden' : ''}`}
        />
        {!videoEnabled && (
          <div className="cam-off-placeholder" aria-hidden="true">Camera off</div>
        )}
      </div>

      <div className="lobby-controls">
        <button
          className={`btn icon-btn${!audioEnabled ? ' active' : ''}`}
          onClick={toggleAudio}
          aria-pressed={!audioEnabled}
          title={audioEnabled ? 'Mute microphone' : 'Unmute microphone'}
        >
          {audioEnabled ? '🎤' : '🔇'}
        </button>
        <button
          className={`btn icon-btn${!videoEnabled ? ' active' : ''}`}
          onClick={toggleVideo}
          aria-pressed={!videoEnabled}
          title={videoEnabled ? 'Turn off camera' : 'Turn on camera'}
        >
          {videoEnabled ? '📹' : '🚫'}
        </button>
      </div>

      <div className="lobby-elapsed muted" aria-live="polite">
        Waiting for {formatElapsed(elapsedSec)}
      </div>

      <button className="btn" onClick={onCancel}>Cancel</button>
    </div>
  );
}
