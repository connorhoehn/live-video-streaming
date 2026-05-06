import { useCallback, useEffect, useRef, useState } from 'react';
import { DvrScrubBar } from './DvrScrubBar';
import { CaptionsOverlay } from '../captions/CaptionsOverlay';
import { FloatingReactions } from '../reactions/FloatingReactions';
import { useWhep } from '../../hooks/useWhep';

interface ViewerPageProps {
  channelArn: string;
  sessionId?: string;
  authToken?: string;
}

interface ChatMessage {
  id: string;
  senderName: string;
  content: string;
  ts: number;
}

const CHAT_MAX = 200;
const EMOJI_ALLOWLIST = ['❤️', '👏', '😂', '🔥', '😮'];

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

export function ViewerPage({ channelArn, sessionId, authToken: authProp }: ViewerPageProps) {
  const auth = getAuth(authProp);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [useHls, setUseHls] = useState(false);
  const [pipActive, setPipActive] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const chatBottomRef = useRef<HTMLDivElement>(null);
  const onMessageHandlers = useRef<Set<(event: { type: string; [k: string]: unknown }) => void>>(new Set());

  const whep = useWhep({ debug: false });

  // Auto-start WHEP
  useEffect(() => {
    if (channelArn && whep.phase === 'idle') {
      void whep.start(channelArn);
    }
    return () => { void whep.stop(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelArn]);

  // Connect chat WS
  useEffect(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${proto}//${window.location.host}/api/channels/${encodeURIComponent(channelArn)}/chat?token=${auth}`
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
          const senderName = msg.Sender?.Attributes?.['displayName'] ?? msg.Sender?.UserId ?? 'viewer';
          const content = msg.Content ?? msg.content ?? '';
          const id = msg.id ?? `${Date.now()}-${Math.random()}`;
          setChatMessages(prev => {
            const next = [...prev, { id, senderName, content, ts: Date.now() }];
            return next.length > CHAT_MAX ? next.slice(next.length - CHAT_MAX) : next;
          });
        }
        if (type === 'reaction_sent') {
          onMessageHandlers.current.forEach(h => h(msg as { type: string; [k: string]: unknown }));
        }
      } catch { /* ignore */ }
    });
    return () => { ws.close(); wsRef.current = null; };
  }, [channelArn, auth]);

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages]);

  const onMessage = useCallback(
    (handler: (event: { type: string; [k: string]: unknown }) => void) => {
      onMessageHandlers.current.add(handler);
      return () => { onMessageHandlers.current.delete(handler); };
    },
    []
  );

  async function togglePip() {
    const video = whep.videoRef.current;
    if (!video) return;
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture().catch(() => {});
      setPipActive(false);
    } else if (document.pictureInPictureEnabled) {
      await video.requestPictureInPicture().catch(() => {});
      setPipActive(!!document.pictureInPictureElement);
    }
  }

  function sendReaction(emojiType: string) {
    if (!sessionId) return;
    void fetch(`/api/sessions/${sessionId}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
      body: JSON.stringify({ emojiType }),
    });
  }

  function sendChat() {
    if (!draft.trim() || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify({ Action: 'SEND_MESSAGE', Content: draft.trim() }));
    setDraft('');
  }

  const isLive = whep.phase === 'live' || whep.phase === 'connecting';

  return (
    <div className={`viewer-page${chatOpen ? ' chat-open' : ''}`}>
      {/* Main video area */}
      <div className="viewer-main">
        <div className="viewer-video-wrap">
          <video
            ref={whep.videoRef}
            autoPlay
            playsInline
            className="viewer-video"
          />
          <FloatingReactions onMessage={onMessage} />
          <CaptionsOverlay onMessage={onMessage} />

          {whep.phase === 'connecting' && (
            <div className="viewer-loading" aria-live="polite">Connecting…</div>
          )}
          {whep.phase === 'failed' && (
            <div className="viewer-error" role="alert">
              {whep.error ?? 'Stream unavailable'}
              <button className="btn small" onClick={() => void whep.start(channelArn)}>Retry</button>
            </div>
          )}
        </div>

        {/* DVR scrub bar */}
        {isLive && !useHls && (
          <DvrScrubBar
            channelArn={channelArn}
            windowHours={1}
            onPlaylistChange={url => {
              if (url) setUseHls(true);
            }}
          />
        )}

        {/* Reaction bar */}
        <div className="viewer-reaction-bar">
          {EMOJI_ALLOWLIST.map(emoji => (
            <button
              key={emoji}
              className="btn icon-btn reaction-btn"
              onClick={() => sendReaction(emoji)}
              aria-label={`Send ${emoji}`}
            >
              {emoji}
            </button>
          ))}
          <button
            className={`btn icon-btn${chatOpen ? ' active' : ''}`}
            onClick={() => setChatOpen(v => !v)}
            aria-label="Toggle chat"
            aria-pressed={chatOpen}
          >
            💬
          </button>
          {document.pictureInPictureEnabled && (
            <button
              className={`btn icon-btn${pipActive ? ' active' : ''}`}
              onClick={() => void togglePip()}
              aria-label={pipActive ? 'Exit picture-in-picture' : 'Picture-in-picture'}
              aria-pressed={pipActive}
              title="Picture-in-picture"
            >
              ⧉
            </button>
          )}
        </div>
      </div>

      {/* Chat panel — sidebar on desktop, overlay sheet on mobile */}
      {chatOpen && (
        <div className="viewer-chat-panel">
          <div className="viewer-chat-header">
            <span>Live Chat</span>
            <button
              className="btn icon-btn"
              onClick={() => setChatOpen(false)}
              aria-label="Close chat"
            >
              ×
            </button>
          </div>
          <div className="chat-messages">
            {chatMessages.map(m => (
              <div key={m.id} className="chat-msg">
                <span className="chat-sender">{m.senderName}</span>
                <span className="chat-content">{m.content}</span>
              </div>
            ))}
            <div ref={chatBottomRef} />
          </div>
          <div className="chat-input-row">
            <input
              className="chat-input"
              type="text"
              value={draft}
              maxLength={500}
              placeholder="Join the conversation…"
              onChange={e => setDraft(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } }}
            />
            <button className="btn small primary" onClick={sendChat} disabled={!draft.trim()}>Send</button>
          </div>
        </div>
      )}
    </div>
  );
}
