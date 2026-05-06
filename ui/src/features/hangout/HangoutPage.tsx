import { useCallback, useEffect, useRef, useState } from 'react';
import { CaptionsOverlay } from '../captions/CaptionsOverlay';
import { FloatingReactions } from '../reactions/FloatingReactions';

interface HangoutPageProps {
  sessionId: string;
  authToken?: string;
}

interface Participant {
  id: string;
  displayName: string;
  role: 'host' | 'cohost' | 'guest';
  isSpeaking: boolean;
  audioEnabled: boolean;
  videoEnabled: boolean;
  isScreenShare?: boolean;
  stream?: MediaStream;
}

const EMOJI_ALLOWLIST = ['❤️', '👏', '😂', '🔥', '😮'];

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

function gridClass(count: number, presentationMode: boolean): string {
  if (presentationMode) return 'video-grid-presentation';
  if (count <= 1) return 'video-grid-1';
  if (count <= 2) return 'video-grid-2';
  if (count <= 4) return 'video-grid-4';
  return 'video-grid-5plus';
}

// ---- ParticipantTile ----

interface ParticipantTileProps {
  participant: Participant;
  isLocal?: boolean;
  isPinned?: boolean;
  onPin?: () => void;
}

function ParticipantTile({ participant, isLocal, isPinned, onPin }: ParticipantTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (videoRef.current && participant.stream) {
      videoRef.current.srcObject = participant.stream;
    }
  }, [participant.stream]);

  const roleIcon = participant.role === 'host' ? '👑' : participant.role === 'cohost' ? '⭐' : null;

  return (
    <div
      className={[
        'participant-tile',
        participant.isSpeaking ? 'speaking' : '',
        isPinned ? 'pinned' : '',
        isLocal ? 'local' : '',
      ].filter(Boolean).join(' ')}
      onClick={onPin}
      role={onPin ? 'button' : undefined}
      tabIndex={onPin ? 0 : undefined}
      aria-label={`${participant.displayName}${isPinned ? ' (pinned)' : ''}`}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={isLocal}
        className={participant.videoEnabled ? '' : 'video-hidden'}
      />

      {!participant.videoEnabled && (
        <div className="tile-avatar" aria-hidden="true">
          {participant.displayName.charAt(0).toUpperCase()}
        </div>
      )}

      <div className="tile-footer">
        {!participant.audioEnabled && <span className="tile-mute-icon" aria-label="muted">🔇</span>}
        {roleIcon && <span className="tile-role" aria-label={participant.role}>{roleIcon}</span>}
        <span className="tile-name">
          {participant.displayName}
          {isLocal && ' (you)'}
        </span>
      </div>
    </div>
  );
}

// ---- VideoGrid ----

interface VideoGridProps {
  participants: Participant[];
  localParticipantId: string;
  pinnedId: string | null;
  onPin: (id: string | null) => void;
}

function VideoGrid({ participants, localParticipantId, pinnedId, onPin }: VideoGridProps) {
  const screenShare = participants.find(p => p.isScreenShare);
  const presentationMode = !!screenShare;

  if (presentationMode && screenShare) {
    const others = participants.filter(p => !p.isScreenShare);
    return (
      <div className="video-grid-presentation">
        <div className="presentation-main">
          <ParticipantTile
            participant={screenShare}
            isPinned={false}
            onPin={() => onPin(screenShare.id)}
          />
        </div>
        <div className="presentation-sidebar">
          {others.map(p => (
            <ParticipantTile
              key={p.id}
              participant={p}
              isLocal={p.id === localParticipantId}
              isPinned={pinnedId === p.id}
              onPin={() => onPin(pinnedId === p.id ? null : p.id)}
            />
          ))}
        </div>
      </div>
    );
  }

  if (pinnedId) {
    const pinned = participants.find(p => p.id === pinnedId);
    const others = participants.filter(p => p.id !== pinnedId);
    return (
      <div className="video-grid-presentation">
        {pinned && (
          <div className="presentation-main">
            <ParticipantTile
              participant={pinned}
              isLocal={pinned.id === localParticipantId}
              isPinned
              onPin={() => onPin(null)}
            />
          </div>
        )}
        <div className="presentation-sidebar">
          {others.map(p => (
            <ParticipantTile
              key={p.id}
              participant={p}
              isLocal={p.id === localParticipantId}
              isPinned={false}
              onPin={() => onPin(p.id)}
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className={gridClass(participants.length, false)}>
      {participants.map(p => (
        <ParticipantTile
          key={p.id}
          participant={p}
          isLocal={p.id === localParticipantId}
          isPinned={false}
          onPin={() => onPin(p.id)}
        />
      ))}
    </div>
  );
}

// ---- ChatPanel ----

interface ChatMessage {
  id: string;
  senderName: string;
  senderId: string;
  content: string;
  ts: number;
}

const CHAT_MAX = 200;

interface HangoutChatPanelProps {
  sessionId: string;
  channelArn: string;
  authToken: string;
  cohosts: Set<string>;
  onMessage: (handler: (event: { type: string; [k: string]: unknown }) => void) => () => void;
}

function HangoutChatPanel({ sessionId, channelArn, authToken, cohosts, onMessage }: HangoutChatPanelProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const wsRef = useRef<WebSocket | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  void sessionId;

  useEffect(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${proto}//${window.location.host}/api/channels/${encodeURIComponent(channelArn)}/chat?token=${authToken}`
    );
    wsRef.current = ws;
    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(ev.data as string) as {
          id?: string; Type?: string; type?: string;
          Content?: string; content?: string;
          Sender?: { Attributes?: Record<string, string>; UserId?: string };
        };
        const type = (msg.Type ?? msg.type ?? '').toLowerCase();
        if (type === 'message' || type === 'chat') {
          const displayName = msg.Sender?.Attributes?.['displayName'] ?? msg.Sender?.UserId ?? 'guest';
          const senderId = msg.Sender?.UserId ?? '';
          const content = msg.Content ?? msg.content ?? '';
          const id = msg.id ?? `${Date.now()}-${Math.random()}`;
          setMessages(prev => {
            const next = [...prev, { id, senderName: displayName, senderId, content, ts: Date.now() }];
            return next.length > CHAT_MAX ? next.slice(next.length - CHAT_MAX) : next;
          });
        }
      } catch { /* ignore */ }
    });
    return () => { ws.close(); wsRef.current = null; };
  }, [channelArn, authToken]);

  useEffect(() => {
    const unsub = onMessage(event => {
      if (event.type === 'chat' && typeof event.content === 'string') {
        setMessages(prev => {
          const msg: ChatMessage = {
            id: String(event.id ?? `${Date.now()}-${Math.random()}`),
            senderName: String(event.senderName ?? 'guest'),
            senderId: String(event.senderId ?? ''),
            content: event.content as string,
            ts: Date.now(),
          };
          const next = [...prev, msg];
          return next.length > CHAT_MAX ? next.slice(next.length - CHAT_MAX) : next;
        });
      }
    });
    return unsub;
  }, [onMessage]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  function sendMessage() {
    if (!draft.trim() || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify({ Action: 'SEND_MESSAGE', Content: draft.trim() }));
    setDraft('');
  }

  return (
    <div className="hangout-chat-panel">
      <div className="chat-messages">
        {messages.map(m => (
          <div key={m.id} className="chat-msg">
            <span className="chat-sender">
                {cohosts.has(m.senderId) && <span className="cohost-badge" aria-label="co-host" title="Co-host">⭐</span>}
                {m.senderName}
              </span>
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
          placeholder="Say something…"
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }}
        />
        <button className="btn small primary" onClick={sendMessage} disabled={!draft.trim()}>Send</button>
      </div>
    </div>
  );
}

// ---- HangoutPage ----

export function HangoutPage({ sessionId, authToken: authProp }: HangoutPageProps) {
  const auth = getAuth(authProp);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [localId, setLocalId] = useState('');
  const [channelArn, setChannelArn] = useState('');
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [audioEnabled, setAudioEnabled] = useState(true);
  const [videoEnabled, setVideoEnabled] = useState(true);
  const [chatOpen, setChatOpen] = useState(true);
  const onMessageHandlers = useRef<Set<(event: { type: string; [k: string]: unknown }) => void>>(new Set());
  const localStreamRef = useRef<MediaStream | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  // Fetch session to get channelArn and join info
  useEffect(() => {
    let cancelled = false;
    async function fetchSession() {
      try {
        const r = await fetch(`/api/sessions/${sessionId}`, {
          headers: { Authorization: `Bearer ${auth}` },
        });
        if (!r.ok || cancelled) return;
        const session = await r.json() as {
          id: string;
          claimedResources?: { channelArn?: string };
          participants?: Array<{ id: string; displayName: string; role: string }>;
        };
        if (session.claimedResources?.channelArn) {
          setChannelArn(session.claimedResources.channelArn);
        }
      } catch { /* best-effort */ }
    }
    void fetchSession();
    return () => { cancelled = true; };
  }, [sessionId, auth]);

  // Get local media
  useEffect(() => {
    let cancelled = false;
    navigator.mediaDevices.getUserMedia({ video: true, audio: true })
      .then(stream => {
        if (cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
        localStreamRef.current = stream;
        const selfId = `local-${Date.now()}`;
        setLocalId(selfId);
        setParticipants(prev => {
          const self: Participant = {
            id: selfId,
            displayName: 'You',
            role: 'guest',
            isSpeaking: false,
            audioEnabled: true,
            videoEnabled: true,
            stream,
          };
          return prev.some(p => p.id === selfId) ? prev : [...prev, self];
        });
      })
      .catch(() => {
        const selfId = `local-${Date.now()}`;
        setLocalId(selfId);
        setParticipants(prev => {
          const self: Participant = {
            id: selfId,
            displayName: 'You',
            role: 'guest',
            isSpeaking: false,
            audioEnabled: false,
            videoEnabled: false,
          };
          return prev.some(p => p.id === selfId) ? prev : [...prev, self];
        });
      });
    return () => { cancelled = true; };
  }, []);

  // Connect to presence/signaling via chat WebSocket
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
          participantId?: string;
          displayName?: string;
          role?: string;
          isSpeaking?: boolean;
          audioEnabled?: boolean;
          videoEnabled?: boolean;
          emoji?: string;
        };
        const type = (msg.type ?? msg.Type ?? '').toLowerCase();

        if (type === 'presence_update' || type === 'presence:update') {
          const { participantId, displayName, role, isSpeaking, audioEnabled, videoEnabled } = msg;
          if (!participantId) return;
          setParticipants(prev => {
            const idx = prev.findIndex(p => p.id === participantId);
            if (idx === -1) {
              return [...prev, {
                id: participantId,
                displayName: displayName ?? 'guest',
                role: (role as 'host' | 'cohost' | 'guest') ?? 'guest',
                isSpeaking: !!isSpeaking,
                audioEnabled: audioEnabled !== false,
                videoEnabled: videoEnabled !== false,
              }];
            }
            const updated = { ...prev[idx] };
            if (displayName) updated.displayName = displayName;
            if (role) updated.role = role as Participant['role'];
            if (isSpeaking !== undefined) updated.isSpeaking = isSpeaking;
            if (audioEnabled !== undefined) updated.audioEnabled = audioEnabled;
            if (videoEnabled !== undefined) updated.videoEnabled = videoEnabled;
            return [...prev.slice(0, idx), updated, ...prev.slice(idx + 1)];
          });
        }

        if (type === 'participant_left') {
          const { participantId } = msg;
          if (participantId) setParticipants(prev => prev.filter(p => p.id !== participantId));
        }

        if (type === 'reaction_sent' && msg.emoji) {
          onMessageHandlers.current.forEach(h => h({ type: 'reaction_sent', emoji: msg.emoji }));
        }
      } catch { /* ignore */ }
    });

    return () => { ws.close(); wsRef.current = null; };
  }, [channelArn, auth]);

  const onMessage = useCallback(
    (handler: (event: { type: string; [k: string]: unknown }) => void) => {
      onMessageHandlers.current.add(handler);
      return () => { onMessageHandlers.current.delete(handler); };
    },
    []
  );

  async function sendReaction(emojiType: string) {
    try {
      await fetch(`/api/sessions/${sessionId}/reactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
        body: JSON.stringify({ emojiType }),
      });
    } catch { /* best-effort */ }
  }

  function toggleAudio() {
    const enabled = !audioEnabled;
    setAudioEnabled(enabled);
    localStreamRef.current?.getAudioTracks().forEach(t => { t.enabled = enabled; });
    setParticipants(prev =>
      prev.map(p => p.id === localId ? { ...p, audioEnabled: enabled } : p)
    );
  }

  function toggleVideo() {
    const enabled = !videoEnabled;
    setVideoEnabled(enabled);
    localStreamRef.current?.getVideoTracks().forEach(t => { t.enabled = enabled; });
    setParticipants(prev =>
      prev.map(p => p.id === localId ? { ...p, videoEnabled: enabled } : p)
    );
  }

  async function shareScreen() {
    try {
      const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const screenId = `screen-${localId}`;
      setParticipants(prev => {
        const existing = prev.find(p => p.id === screenId);
        if (existing) {
          return prev.map(p => p.id === screenId ? { ...p, stream: screenStream } : p);
        }
        return [...prev, {
          id: screenId,
          displayName: 'Your screen',
          role: 'guest',
          isSpeaking: false,
          audioEnabled: false,
          videoEnabled: true,
          isScreenShare: true,
          stream: screenStream,
        }];
      });
      screenStream.getVideoTracks()[0]?.addEventListener('ended', () => {
        setParticipants(prev => prev.filter(p => p.id !== screenId));
      });
    } catch { /* permission denied */ }
  }

  async function leaveSession() {
    try {
      await fetch(`/api/sessions/${sessionId}/leave`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth}` },
      });
    } catch { /* best-effort */ }
    localStreamRef.current?.getTracks().forEach(t => t.stop());
    window.history.back();
  }

  return (
    <div className="hangout-page">
      {/* Top bar */}
      <div className="hangout-topbar">
        <span className="hangout-title">Hangout</span>
        <span className="participant-count muted">{participants.length} participant{participants.length !== 1 ? 's' : ''}</span>
        <button
          className="btn icon-btn"
          onClick={() => setChatOpen(v => !v)}
          title="Toggle chat"
          aria-label="Toggle chat"
          aria-pressed={chatOpen}
        >
          💬
        </button>
      </div>

      <div className="hangout-body">
        {/* Video grid */}
        <div className={`hangout-grid-wrap${chatOpen ? ' with-chat' : ''}`}>
          <div className="floating-reactions-wrap" aria-hidden="true">
            <FloatingReactions onMessage={onMessage} />
          </div>
          <VideoGrid
            participants={participants}
            localParticipantId={localId}
            pinnedId={pinnedId}
            onPin={id => setPinnedId(id === pinnedId ? null : id)}
          />
          <CaptionsOverlay onMessage={onMessage} />
        </div>

        {/* Chat panel */}
        {chatOpen && channelArn && (
          <HangoutChatPanel
            sessionId={sessionId}
            channelArn={channelArn}
            authToken={auth}
            cohosts={new Set(participants.filter(p => p.role === 'cohost').map(p => p.id))}
            onMessage={onMessage}
          />
        )}
      </div>

      {/* Control bar */}
      <div className="hangout-control-bar">
        <div className="control-group">
          <button
            className={`btn icon-btn${!audioEnabled ? ' active' : ''}`}
            onClick={toggleAudio}
            aria-pressed={!audioEnabled}
            title={audioEnabled ? 'Mute' : 'Unmute'}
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
          <button
            className="btn icon-btn"
            onClick={() => void shareScreen()}
            title="Share screen"
          >
            🖥️
          </button>
        </div>

        <div className="control-group reactions-group">
          {EMOJI_ALLOWLIST.map(emoji => (
            <button
              key={emoji}
              className="btn icon-btn reaction-btn"
              onClick={() => void sendReaction(emoji)}
              aria-label={`Send ${emoji}`}
            >
              {emoji}
            </button>
          ))}
        </div>

        <div className="control-group">
          <button className="btn stop" onClick={() => void leaveSession()}>Leave</button>
        </div>
      </div>
    </div>
  );
}
