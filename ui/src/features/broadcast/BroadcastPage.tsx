import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStudioPublisher } from '../../hooks/useStudioPublisher';
import { StreamQualityOverlay } from './StreamQualityOverlay';
import { CaptionsOverlay } from '../captions/CaptionsOverlay';
import { FloatingReactions } from '../reactions/FloatingReactions';
import { PollsPanel } from '../polls/PollsPanel';
import { QaPanel } from '../qa/QaPanel';

interface BroadcastPageProps {
  sessionId: string;
  channelArn: string;
  authToken?: string;
}

interface ChatMessage {
  id: string;
  senderName: string;
  content: string;
  ts: number;
}

const EMOJI_ALLOWLIST = ['❤️', '👏', '😂', '🔥', '😮'];
const VIEWER_POLL_MS = 15_000;
const CHAT_MAX = 200;

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

// ---- ChatPanel ----

interface ChatPanelProps {
  sessionId: string;
  channelArn: string;
  authToken: string;
  onMessage?: (handler: (event: { type: string; [k: string]: unknown }) => void) => () => void;
}

function ChatPanel({ sessionId, channelArn, authToken, onMessage }: ChatPanelProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [tab, setTab] = useState<'chat' | 'polls' | 'qa'>('chat');
  const bottomRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);

  // Subscribe to chat over WebSocket
  useEffect(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${proto}//${window.location.host}/api/channels/${encodeURIComponent(channelArn)}/chat?token=${authToken}`
    );
    wsRef.current = ws;

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(ev.data as string) as {
          id?: string; Type?: string; type?: string;
          Attributes?: Record<string, string>; attributes?: Record<string, string>;
          Content?: string; content?: string;
          SendTime?: string; sendTime?: string;
          Sender?: { UserId?: string; Attributes?: Record<string, string> };
          sender?: { userId?: string; attributes?: Record<string, string> };
        };
        const type = (msg.Type ?? msg.type ?? '').toLowerCase();
        if (type === 'message' || type === 'chat') {
          const attrs = msg.Attributes ?? msg.attributes ?? {};
          const senderRaw = msg.Sender ?? msg.sender;
          const senderName = (senderRaw as { Attributes?: Record<string, string> })?.Attributes?.['displayName']
            ?? (senderRaw as { attributes?: Record<string, string> })?.attributes?.['displayName']
            ?? (senderRaw as { UserId?: string })?.UserId
            ?? (senderRaw as { userId?: string })?.userId
            ?? 'viewer';
          void attrs;
          const content = msg.Content ?? msg.content ?? '';
          const id = msg.id ?? `${Date.now()}-${Math.random()}`;
          setMessages(prev => {
            const next = [...prev, { id, senderName, content, ts: Date.now() }];
            return next.length > CHAT_MAX ? next.slice(next.length - CHAT_MAX) : next;
          });
        }
      } catch { /* ignore */ }
    });

    return () => { ws.close(); wsRef.current = null; };
  }, [channelArn, authToken]);

  // Also feed external onMessage events into the message list
  useEffect(() => {
    if (!onMessage) return;
    return onMessage((event) => {
      if (event.type === 'chat' && typeof event.content === 'string') {
        setMessages(prev => {
          const msg: ChatMessage = {
            id: String(event.id ?? `${Date.now()}-${Math.random()}`),
            senderName: String(event.senderName ?? 'viewer'),
            content: event.content as string,
            ts: Date.now(),
          };
          const next = [...prev, msg];
          return next.length > CHAT_MAX ? next.slice(next.length - CHAT_MAX) : next;
        });
      }
    });
  }, [onMessage]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  function sendMessage() {
    if (!draft.trim() || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify({ Action: 'SEND_MESSAGE', Content: draft.trim() }));
    setDraft('');
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  }

  return (
    <div className="broadcast-chat-rail">
      <div className="tab-bar">
        {(['chat', 'polls', 'qa'] as const).map(t => (
          <button key={t} className={`tab-btn${tab === t ? ' active' : ''}`} onClick={() => setTab(t)}>
            {t === 'qa' ? 'Q&A' : t.charAt(0).toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      {tab === 'chat' && (
        <>
          <div className="chat-messages">
            {messages.map(m => (
              <div key={m.id} className="chat-msg">
                <span className="chat-sender">{m.senderName}</span>
                <span className="chat-content">{m.content}</span>
              </div>
            ))}
            <div ref={bottomRef} />
          </div>
          <div className="chat-input-row">
            <input
              className="chat-input"
              type="text"
              value={draft}
              maxLength={500}
              placeholder="Message viewers…"
              onChange={e => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
            />
            <button className="btn small primary" onClick={sendMessage} disabled={!draft.trim()}>
              Send
            </button>
          </div>
        </>
      )}

      {tab === 'polls' && (
        <div className="broadcast-panel-scroll">
          <PollsPanel sessionId={sessionId} authToken={authToken} />
        </div>
      )}

      {tab === 'qa' && (
        <div className="broadcast-panel-scroll">
          <QaPanel sessionId={sessionId} authToken={authToken} />
        </div>
      )}
    </div>
  );
}

// ---- LobbyPreview ----

interface LobbyPreviewProps {
  videoRef: React.RefObject<HTMLVideoElement>;
  muted: boolean;
  camOn: boolean;
  onToggleMute: () => void;
  onToggleCam: () => void;
  onGoLive: () => void;
  goLiveDisabled: boolean;
}

function LobbyPreview({ videoRef, muted, camOn, onToggleMute, onToggleCam, onGoLive, goLiveDisabled }: LobbyPreviewProps) {
  return (
    <div className="lobby-preview">
      <div className="lobby-video-wrap">
        <video ref={videoRef} autoPlay muted playsInline className="lobby-video" />
        {!camOn && <div className="cam-off-placeholder">Camera off</div>}
      </div>

      <div className="lobby-controls">
        <button
          className={`btn icon-btn${muted ? ' active' : ''}`}
          onClick={onToggleMute}
          title={muted ? 'Unmute' : 'Mute'}
          aria-pressed={muted}
        >
          {muted ? '🔇' : '🎤'}
        </button>
        <button
          className={`btn icon-btn${!camOn ? ' active' : ''}`}
          onClick={onToggleCam}
          title={camOn ? 'Turn off camera' : 'Turn on camera'}
          aria-pressed={!camOn}
        >
          {camOn ? '📹' : '🚫'}
        </button>
        <button
          className="btn primary go-live-btn"
          onClick={onGoLive}
          disabled={goLiveDisabled}
        >
          Go Live
        </button>
      </div>
      <p className="lobby-hint muted">Your preview. Click Go Live when ready.</p>
    </div>
  );
}

// ---- ControlBar ----

interface ControlBarProps {
  muted: boolean;
  camOn: boolean;
  source: 'cam' | 'screen';
  paused: boolean;
  onToggleMute: () => void;
  onToggleCam: () => void;
  onToggleSource: () => void;
  onTogglePause: () => void;
  onStopStream: () => void;
  onReaction: (emoji: string) => void;
}

function ControlBar({
  muted, camOn, source, paused,
  onToggleMute, onToggleCam, onToggleSource, onTogglePause, onStopStream, onReaction,
}: ControlBarProps) {
  return (
    <div className="broadcast-control-bar">
      <div className="control-group">
        <button
          className={`btn icon-btn${muted ? ' active' : ''}`}
          onClick={onToggleMute}
          title={muted ? 'Unmute' : 'Mute'}
          aria-pressed={muted}
        >
          {muted ? '🔇' : '🎤'}
        </button>
        <button
          className={`btn icon-btn${!camOn ? ' active' : ''}`}
          onClick={onToggleCam}
          title={camOn ? 'Turn off camera' : 'Turn on camera'}
          aria-pressed={!camOn}
        >
          {camOn ? '📹' : '🚫'}
        </button>
        <button
          className={`btn icon-btn${source === 'screen' ? ' active' : ''}`}
          onClick={onToggleSource}
          title={source === 'screen' ? 'Switch to camera' : 'Share screen'}
          aria-pressed={source === 'screen'}
        >
          🖥️
        </button>
      </div>

      <div className="control-group reactions-group">
        {EMOJI_ALLOWLIST.map(emoji => (
          <button
            key={emoji}
            className="btn icon-btn reaction-btn"
            onClick={() => onReaction(emoji)}
            title={`Send ${emoji}`}
            aria-label={`Send ${emoji} reaction`}
          >
            {emoji}
          </button>
        ))}
      </div>

      <div className="control-group">
        <button className={`btn${paused ? ' primary' : ''}`} onClick={onTogglePause}>
          {paused ? 'Resume' : 'Pause'}
        </button>
        <button className="btn stop" onClick={onStopStream}>End Stream</button>
      </div>
    </div>
  );
}

// ---- BroadcastPage ----

export function BroadcastPage({ sessionId, channelArn, authToken: authProp }: BroadcastPageProps) {
  const auth = getAuth(authProp);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [viewerCount, setViewerCount] = useState(0);
  const onMessageHandlers = useRef<Set<(event: { type: string; [k: string]: unknown }) => void>>(new Set());
  const pcRef = useRef<RTCPeerConnection | null>(null);

  const {
    state, captureAndStart, stop, togglePause, setSource, setAudio,
  } = useStudioPublisher({
    selectedArn: channelArn,
    recEnabled: false,
    videoRef,
  });

  const isLive = state.phase === 'live';
  const isLobby = state.phase === 'idle' || state.phase === 'error';

  // Poll viewer count when live
  useEffect(() => {
    if (!isLive) return;
    let cancelled = false;
    async function poll() {
      try {
        const r = await fetch(`/api/sessions/${sessionId}/viewers`, {
          headers: { Authorization: `Bearer ${auth}` },
        });
        if (r.ok && !cancelled) {
          const data = await r.json() as { count: number };
          setViewerCount(data.count);
        }
      } catch { /* best-effort */ }
    }
    void poll();
    const timer = setInterval(poll, VIEWER_POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [isLive, sessionId, auth]);

  // Provide an onMessage subscribe function for child components
  const onMessage = useCallback(
    (handler: (event: { type: string; [k: string]: unknown }) => void) => {
      onMessageHandlers.current.add(handler);
      return () => { onMessageHandlers.current.delete(handler); };
    },
    []
  );

  // Send reaction via API
  async function sendReaction(emojiType: string) {
    try {
      await fetch(`/api/sessions/${sessionId}/reactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
        body: JSON.stringify({ emojiType }),
      });
    } catch { /* best-effort */ }
  }

  // Audio toggle wires into setAudio; cam toggle tracks enabled on stream tracks
  const [camOn, setCamOn] = useState(true);
  const toggleCam = useCallback(() => {
    setCamOn(v => {
      // If we have a video stream, toggle video tracks
      if (videoRef.current?.srcObject) {
        const stream = videoRef.current.srcObject as MediaStream;
        stream.getVideoTracks().forEach(t => { t.enabled = v ? false : true; });
      }
      return !v;
    });
  }, []);

  const handleToggleMute = useCallback(() => {
    setAudio(state.audio ? false : true);
  }, [setAudio, state.audio]);

  const handleToggleSource = useCallback(() => {
    void setSource(state.source === 'cam' ? 'screen' : 'cam');
  }, [setSource, state.source]);

  // Before going live: capture preview
  useEffect(() => {
    if (state.phase !== 'idle') return;
    let cancelled = false;
    navigator.mediaDevices.getUserMedia({ video: true, audio: true })
      .then(stream => {
        if (cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
        if (videoRef.current) { videoRef.current.srcObject = stream; }
        // Store for cleanup; captured stream is separate from publisher stream
        pcRef.current = null;
        void stream;
      })
      .catch(() => { /* permission denied – show cam-off placeholder */ });
    return () => { cancelled = true; };
  }, []);

  const bitrateDisplay = useMemo(() => {
    if (!state.stats) return null;
    return state.stats.bitrateLabel;
  }, [state.stats]);

  return (
    <div className="broadcast-page">
      {/* Top bar: LIVE badge + viewer count + stream metrics */}
      {isLive && (
        <div className="broadcast-topbar">
          <span className="live-badge">● LIVE</span>
          <span className="viewer-count" title="Concurrent viewers">
            👁 {viewerCount}
          </span>
          {bitrateDisplay && (
            <span className="metric-badge">{bitrateDisplay}</span>
          )}
          {state.stats && (
            <span className="metric-badge">
              {state.stats.fps != null ? `${state.stats.fps} fps` : ''}
            </span>
          )}
          <span className="broadcast-arn muted">{channelArn}</span>
        </div>
      )}

      <div className="broadcast-body">
        {/* Main video area */}
        <div className="broadcast-main">
          {isLobby ? (
            <LobbyPreview
              videoRef={videoRef}
              muted={!state.audio}
              camOn={camOn}
              onToggleMute={handleToggleMute}
              onToggleCam={toggleCam}
              onGoLive={() => void captureAndStart()}
              goLiveDisabled={state.phase === 'connecting'}
            />
          ) : (
            <div className="broadcast-preview-wrap">
              <video ref={videoRef} autoPlay muted playsInline className="broadcast-video" />
              <StreamQualityOverlay peerConnection={null} />
              <CaptionsOverlay onMessage={onMessage} />
              <FloatingReactions onMessage={onMessage} />
              {state.paused && (
                <div className="broadcast-paused-overlay" aria-live="polite">Stream Paused</div>
              )}
            </div>
          )}
        </div>

        {/* Right rail: chat + polls + Q&A */}
        {isLive && (
          <ChatPanel
            sessionId={sessionId}
            channelArn={channelArn}
            authToken={auth}
            onMessage={onMessage}
          />
        )}
      </div>

      {/* Bottom control bar (live only) */}
      {isLive && (
        <ControlBar
          muted={!state.audio}
          camOn={camOn}
          source={state.source}
          paused={state.paused}
          onToggleMute={handleToggleMute}
          onToggleCam={toggleCam}
          onToggleSource={handleToggleSource}
          onTogglePause={togglePause}
          onStopStream={() => void stop()}
          onReaction={sendReaction}
        />
      )}
    </div>
  );
}
