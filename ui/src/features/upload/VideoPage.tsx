import { useEffect, useState } from 'react';

interface VideoArtifacts {
  id: string;
  title?: string;
  description?: string;
  recordingUrl?: string;
  downloadUrl?: string;
  transcript?: TranscriptLine[];
  aiSummary?: string;
  aiSummaryStatus?: 'pending' | 'ready' | 'error';
  highlightReelUrl?: string;
  highlightReelVerticalUrl?: string;
  createdAt?: string;
  durationMs?: number;
}

interface TranscriptLine {
  startSec: number;
  endSec: number;
  text: string;
  speaker?: string;
}

interface VideoPageProps {
  videoId: string;
  authToken?: string;
}

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

export function VideoPage({ videoId, authToken: authProp }: VideoPageProps) {
  const auth = getAuth(authProp);
  const [artifacts, setArtifacts] = useState<VideoArtifacts | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [transcriptExpanded, setTranscriptExpanded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function fetch_() {
      setLoading(true);
      setError(null);
      try {
        const r = await fetch(`/api/videos/${encodeURIComponent(videoId)}`, {
          headers: { Authorization: `Bearer ${auth}` },
        });
        if (!r.ok) {
          setError(`Failed to load: ${r.status} ${r.statusText}`);
          return;
        }
        const data = await r.json() as VideoArtifacts;
        if (!cancelled) setArtifacts(data);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void fetch_();
    return () => { cancelled = true; };
  }, [videoId, auth]);

  async function copyTranscript() {
    if (!artifacts?.transcript) return;
    const text = artifacts.transcript.map(l => `[${fmtTime(l.startSec)}] ${l.speaker ? l.speaker + ': ' : ''}${l.text}`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  }

  function fmtTime(sec: number): string {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  if (loading) return <div className="video-page loading">Loading recording…</div>;
  if (error) return <div className="video-page error" role="alert">{error}</div>;
  if (!artifacts) return null;

  return (
    <div className="video-page">
      <div className="video-page-header">
        <h1 className="video-title">{artifacts.title ?? `Recording ${videoId}`}</h1>
        {artifacts.durationMs != null && (
          <span className="video-duration muted">{formatDuration(artifacts.durationMs)}</span>
        )}
        {artifacts.createdAt && (
          <span className="video-date muted">{new Date(artifacts.createdAt).toLocaleDateString()}</span>
        )}
      </div>

      {/* Download */}
      {(artifacts.downloadUrl ?? artifacts.recordingUrl) && (
        <div className="video-section">
          <h2>Recording</h2>
          <a
            href={artifacts.downloadUrl ?? artifacts.recordingUrl}
            download
            className="btn primary"
            target="_blank"
            rel="noopener noreferrer"
          >
            Download recording
          </a>
          {artifacts.recordingUrl && (
            <video
              src={artifacts.recordingUrl}
              controls
              className="video-preview-player"
            />
          )}
        </div>
      )}

      {/* Highlight reel */}
      {(artifacts.highlightReelUrl || artifacts.highlightReelVerticalUrl) && (
        <div className="video-section">
          <h2>Highlight reel</h2>
          <div className="highlight-reel-row">
            {artifacts.highlightReelUrl && (
              <div className="highlight-reel-item">
                <video src={artifacts.highlightReelUrl} controls className="highlight-reel-preview" />
                <a href={artifacts.highlightReelUrl} download className="btn small">
                  Download (16:9)
                </a>
              </div>
            )}
            {artifacts.highlightReelVerticalUrl && (
              <div className="highlight-reel-item">
                <video src={artifacts.highlightReelVerticalUrl} controls className="highlight-reel-preview vertical" />
                <a href={artifacts.highlightReelVerticalUrl} download className="btn small">
                  Download (9:16)
                </a>
              </div>
            )}
          </div>
        </div>
      )}

      {/* AI Summary */}
      {(artifacts.aiSummary || artifacts.aiSummaryStatus === 'pending') && (
        <div className="video-section">
          <h2>AI Summary</h2>
          {artifacts.aiSummaryStatus === 'pending' ? (
            <p className="muted">Summary is being generated…</p>
          ) : (
            <p className="ai-summary">{artifacts.aiSummary}</p>
          )}
        </div>
      )}

      {/* Transcript */}
      {artifacts.transcript && artifacts.transcript.length > 0 && (
        <div className="video-section">
          <div className="section-header">
            <h2>Transcript</h2>
            <div className="section-actions">
              <button className="btn small" onClick={copyTranscript}>
                {copied ? 'Copied!' : 'Copy transcript'}
              </button>
              <button className="btn small" onClick={() => setTranscriptExpanded(v => !v)}>
                {transcriptExpanded ? 'Collapse' : 'Expand'}
              </button>
            </div>
          </div>
          <div className={`transcript-view${transcriptExpanded ? ' expanded' : ' collapsed'}`}>
            {artifacts.transcript.map((line, i) => (
              <div key={i} className="transcript-line">
                <span className="transcript-time muted">{fmtTime(line.startSec)}</span>
                {line.speaker && <span className="transcript-speaker">{line.speaker}: </span>}
                <span className="transcript-text">{line.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
