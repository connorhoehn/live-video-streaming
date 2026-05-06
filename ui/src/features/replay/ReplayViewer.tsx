import { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';

interface Chapter {
  startSec: number;
  endSec: number;
  title: string;
}

interface TranscriptWord {
  startSec: number;
  endSec: number;
  text: string;
  speaker?: string;
}

interface ChatReplayMessage {
  id: string;
  offsetSec: number;
  senderName: string;
  content: string;
}

interface ReplayViewerProps {
  sessionId: string;
  authToken?: string;
}

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function ReplayViewer({ sessionId, authToken: authProp }: ReplayViewerProps) {
  const auth = getAuth(authProp);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [transcript, setTranscript] = useState<TranscriptWord[]>([]);
  const [chatReplay, setChatReplay] = useState<ChatReplayMessage[]>([]);
  const [visibleChat, setVisibleChat] = useState<ChatReplayMessage[]>([]);
  const [recordingUrl, setRecordingUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'chapters' | 'transcript' | 'chat'>('chapters');
  const transcriptActiveRef = useRef<HTMLDivElement>(null);
  const chatBottomRef = useRef<HTMLDivElement>(null);

  // Load session data (recording URL, chapters, transcript, chat replay)
  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const headers = { Authorization: `Bearer ${auth}` };

        const [sessionRes, chaptersRes, transcriptRes] = await Promise.all([
          fetch(`/api/sessions/${sessionId}`, { headers }),
          fetch(`/api/sessions/${sessionId}/chapters`, { headers }),
          fetch(`/api/sessions/${sessionId}/transcript`, { headers }),
        ]);

        if (cancelled) return;

        if (sessionRes.ok) {
          const session = await sessionRes.json() as {
            recordingUrl?: string;
            hlsPlaybackUrl?: string;
            claimedResources?: { playbackUrl?: string };
          };
          setRecordingUrl(
            session.recordingUrl
            ?? session.hlsPlaybackUrl
            ?? session.claimedResources?.playbackUrl
            ?? null
          );
        }
        if (chaptersRes.ok) setChapters(await chaptersRes.json() as Chapter[]);
        if (transcriptRes.ok) setTranscript(await transcriptRes.json() as TranscriptWord[]);

        // Chat replay — best-effort
        const chatRes = await fetch(`/api/sessions/${sessionId}/chat-history?limit=500`, { headers });
        if (!cancelled && chatRes.ok) {
          const msgs = await chatRes.json() as Array<{ id?: string; offsetSec?: number; senderName?: string; content?: string }>;
          setChatReplay(msgs.map((m, i) => ({
            id: m.id ?? String(i),
            offsetSec: m.offsetSec ?? 0,
            senderName: m.senderName ?? 'viewer',
            content: m.content ?? '',
          })));
        }
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [sessionId, auth]);

  // Wire HLS player
  useEffect(() => {
    if (!recordingUrl || !videoRef.current) return;
    const video = videoRef.current;

    if (recordingUrl.includes('.m3u8') && Hls.isSupported()) {
      const hls = new Hls();
      hlsRef.current = hls;
      hls.loadSource(recordingUrl);
      hls.attachMedia(video);
      return () => { hls.destroy(); hlsRef.current = null; };
    } else {
      video.src = recordingUrl;
    }
  }, [recordingUrl]);

  // Track current time
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    function onTimeUpdate() { setCurrentTime(video!.currentTime); }
    function onDurationChange() { setDuration(video!.duration || 0); }
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('durationchange', onDurationChange);
    return () => {
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('durationchange', onDurationChange);
    };
  }, []);

  // Update visible chat messages as video plays
  useEffect(() => {
    setVisibleChat(chatReplay.filter(m => m.offsetSec <= currentTime));
  }, [currentTime, chatReplay]);

  // Scroll chat replay to bottom
  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [visibleChat]);

  // Scroll active transcript line into view
  useEffect(() => {
    transcriptActiveRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [currentTime]);

  const seekTo = useCallback((sec: number) => {
    if (videoRef.current) videoRef.current.currentTime = sec;
  }, []);

  function activeChapter(): Chapter | null {
    const matches = chapters.filter(c => c.startSec <= currentTime);
    return matches.length > 0 ? matches[matches.length - 1] : null;
  }

  if (loading) return <div className="replay-viewer loading">Loading replay…</div>;
  if (error) return <div className="replay-viewer error" role="alert">{error}</div>;

  const activeChap = activeChapter();

  return (
    <div className="replay-viewer">
      {/* Video player */}
      <div className="replay-video-wrap">
        <video ref={videoRef} controls className="replay-video" playsInline />
        {activeChap && (
          <div className="replay-chapter-badge" aria-live="polite">{activeChap.title}</div>
        )}
      </div>

      {/* Side panel: chapters / transcript / chat */}
      <div className="replay-side-panel">
        <div className="tab-bar">
          {(['chapters', 'transcript', 'chat'] as const).map(t => (
            <button
              key={t}
              className={`tab-btn${activeTab === t ? ' active' : ''}`}
              onClick={() => setActiveTab(t)}
            >
              {t.charAt(0).toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>

        {/* Chapters tab */}
        {activeTab === 'chapters' && (
          <div className="replay-chapters">
            {chapters.length === 0 && <p className="muted">No chapters available.</p>}
            {chapters.map((ch, i) => (
              <button
                key={i}
                className={`replay-chapter-item${activeChap === ch ? ' active' : ''}`}
                onClick={() => seekTo(ch.startSec)}
              >
                <span className="chapter-time muted">{fmtTime(ch.startSec)}</span>
                <span className="chapter-title">{ch.title}</span>
              </button>
            ))}
          </div>
        )}

        {/* Transcript tab */}
        {activeTab === 'transcript' && (
          <div className="replay-transcript">
            {transcript.length === 0 && <p className="muted">No transcript available.</p>}
            {transcript.map((word, i) => {
              const isActive = word.startSec <= currentTime && currentTime <= word.endSec;
              return (
                <span
                  key={i}
                  ref={isActive ? transcriptActiveRef : null}
                  className={`transcript-word${isActive ? ' active' : ''}`}
                  onClick={() => seekTo(word.startSec)}
                  title={fmtTime(word.startSec)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={e => { if (e.key === 'Enter') seekTo(word.startSec); }}
                >
                  {word.text}{' '}
                </span>
              );
            })}
          </div>
        )}

        {/* Chat replay tab */}
        {activeTab === 'chat' && (
          <div className="replay-chat">
            {chatReplay.length === 0 && <p className="muted">No chat replay available.</p>}
            {visibleChat.map(m => (
              <div key={m.id} className="chat-msg">
                <span className="chat-sender">{m.senderName}</span>
                <span className="chat-content">{m.content}</span>
              </div>
            ))}
            <div ref={chatBottomRef} />
          </div>
        )}

        {/* Duration info */}
        {duration > 0 && (
          <div className="replay-progress muted">
            {fmtTime(currentTime)} / {fmtTime(duration)}
          </div>
        )}
      </div>
    </div>
  );
}
