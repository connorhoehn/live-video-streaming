import { useEffect, useRef, useState } from 'react';

type BgPreset = 'none' | 'blur' | 'custom';

interface BackgroundTrayProps {
  sourceStream: MediaStream | null;
  onProcessedStream: (stream: MediaStream | null) => void;
}

export function BackgroundTray({ sourceStream, onProcessedStream }: BackgroundTrayProps) {
  const [preset, setPreset] = useState<BgPreset>('none');
  const [customImage, setCustomImage] = useState<HTMLImageElement | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number>(0);
  const canvasStreamRef = useRef<MediaStream | null>(null);

  useEffect(() => {
    if (!offscreenRef.current) {
      offscreenRef.current = document.createElement('canvas');
    }
  }, []);

  useEffect(() => {
    if (preset === 'none' || !sourceStream) {
      cancelAnimationFrame(rafRef.current);
      canvasStreamRef.current?.getTracks().forEach(t => t.stop());
      canvasStreamRef.current = null;
      onProcessedStream(sourceStream);
      return;
    }

    const video = videoRef.current;
    const canvas = canvasRef.current;
    const offscreen = offscreenRef.current;
    if (!video || !canvas || !offscreen) return;

    video.srcObject = sourceStream;
    void video.play();

    function draw() {
      if (!video || !canvas || !offscreen) return;
      const w = video.videoWidth || 1280;
      const h = video.videoHeight || 720;

      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        offscreen.width = w;
        offscreen.height = h;
      }

      const ctx = canvas.getContext('2d');
      const offCtx = offscreen.getContext('2d');
      if (!ctx || !offCtx) return;

      if (preset === 'blur') {
        offCtx.filter = 'none';
        offCtx.drawImage(video, 0, 0, w, h);

        ctx.filter = 'blur(12px)';
        ctx.drawImage(offscreen, 0, 0, w, h);

        // Composite the center 60% of the frame unblurred to simulate the person area.
        const cx = w * 0.2;
        const cy = h * 0.2;
        const cw = w * 0.6;
        const ch = h * 0.6;
        ctx.filter = 'none';
        ctx.drawImage(video, cx, cy, cw, ch, cx, cy, cw, ch);
      } else if (preset === 'custom' && customImage) {
        ctx.filter = 'none';
        ctx.drawImage(customImage, 0, 0, w, h);

        ctx.globalAlpha = 0.85;
        ctx.drawImage(video, 0, 0, w, h);
        ctx.globalAlpha = 1;
      }

      rafRef.current = requestAnimationFrame(draw);
    }

    rafRef.current = requestAnimationFrame(draw);

    const outStream = canvas.captureStream(30);
    canvasStreamRef.current = outStream;
    sourceStream.getAudioTracks().forEach(t => outStream.addTrack(t));
    onProcessedStream(outStream);

    return () => {
      cancelAnimationFrame(rafRef.current);
      outStream.getVideoTracks().forEach(t => t.stop());
      canvasStreamRef.current = null;
      video.srcObject = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset, sourceStream, customImage]);

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      setCustomImage(img);
    };
    img.src = url;
  }

  return (
    <div className="bg-tray">
      <video ref={videoRef} muted playsInline style={{ display: 'none' }} />
      <canvas ref={canvasRef} style={{ display: 'none' }} />

      {(['none', 'blur', 'custom'] as BgPreset[]).map(p => (
        <button
          key={p}
          className={`bg-preset-btn${preset === p ? ' active' : ''}`}
          onClick={() => setPreset(p)}
        >
          {p === 'none' ? 'None' : p === 'blur' ? 'Blur' : 'Custom Image'}
        </button>
      ))}

      {preset === 'custom' && (
        <input
          type="file"
          accept="image/*"
          className="bg-upload-input"
          onChange={handleFileChange}
        />
      )}
    </div>
  );
}
