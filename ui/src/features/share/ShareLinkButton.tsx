import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';

interface ShareLinkButtonProps {
  url: string;
  title?: string;
  text?: string;
}

type ToastState = 'copied' | 'error' | null;

export function ShareLinkButton({ url, title = 'Watch live', text = 'Join me live!' }: ShareLinkButtonProps) {
  const [qrOpen, setQrOpen] = useState(false);
  const [toast, setToast] = useState<ToastState>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isMobile = typeof navigator !== 'undefined' && 'share' in navigator;

  function showToast(state: ToastState) {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(state);
    toastTimer.current = setTimeout(() => setToast(null), 2500);
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url);
      showToast('copied');
    } catch {
      showToast('error');
    }
  }

  async function nativeShare() {
    try {
      await navigator.share({ title, text, url });
    } catch { /* dismissed */ }
  }

  // Render QR code onto canvas whenever modal opens
  useEffect(() => {
    if (!qrOpen || !canvasRef.current) return;
    QRCode.toCanvas(canvasRef.current, url, {
      width: 220,
      margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
    }).catch(() => {});
  }, [qrOpen, url]);

  return (
    <div className="share-link-btn-wrap">
      {isMobile ? (
        <button
          className="btn icon-btn share-btn"
          onClick={() => void nativeShare()}
          aria-label="Share link"
          title="Share"
        >
          ↗
        </button>
      ) : (
        <button
          className="btn icon-btn share-btn"
          onClick={() => setQrOpen(true)}
          aria-label="Share link"
          title="Share"
        >
          ↗
        </button>
      )}

      <button
        className="btn icon-btn copy-btn"
        onClick={() => void copyLink()}
        aria-label="Copy link"
        title="Copy viewer link"
      >
        🔗
      </button>

      {toast && (
        <div
          className={`share-toast${toast === 'error' ? ' error' : ''}`}
          role="status"
          aria-live="polite"
        >
          {toast === 'copied' ? 'Link copied!' : 'Copy failed'}
        </div>
      )}

      {qrOpen && (
        <div
          className="share-qr-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Share QR code"
          onClick={e => { if (e.target === e.currentTarget) setQrOpen(false); }}
        >
          <div className="share-qr-modal">
            <div className="share-qr-header">
              <span className="share-qr-title">Share this stream</span>
              <button
                className="btn icon-btn share-qr-close"
                onClick={() => setQrOpen(false)}
                aria-label="Close"
              >
                ×
              </button>
            </div>

            <canvas ref={canvasRef} className="share-qr-canvas" />

            <div className="share-qr-url-row">
              <input
                className="share-qr-url-input"
                type="text"
                readOnly
                value={url}
                onFocus={e => e.currentTarget.select()}
                aria-label="Viewer URL"
              />
              <button className="btn small primary" onClick={() => void copyLink()}>
                Copy
              </button>
            </div>

            <p className="share-qr-hint muted">Scan with your phone camera to join</p>
          </div>
        </div>
      )}
    </div>
  );
}
