import { useEffect, useRef, useState } from 'react';

type FilterName = 'none' | 'bw' | 'sepia' | 'warm' | 'cool' | 'vivid';

const FILTERS: { name: FilterName; label: string; value: string }[] = [
  { name: 'none',  label: 'None',  value: '' },
  { name: 'bw',    label: 'B&W',   value: 'grayscale(1)' },
  { name: 'sepia', label: 'Sepia', value: 'sepia(1)' },
  { name: 'warm',  label: 'Warm',  value: 'saturate(1.4) hue-rotate(-15deg) brightness(1.05)' },
  { name: 'cool',  label: 'Cool',  value: 'saturate(1.2) hue-rotate(20deg) brightness(0.95)' },
  { name: 'vivid', label: 'Vivid', value: 'saturate(2) contrast(1.1)' },
];

interface FilterTrayProps {
  sourceStream: MediaStream | null;
  onFilteredStream: (stream: MediaStream | null) => void;
}

export function FilterTray({ sourceStream, onFilteredStream }: FilterTrayProps) {
  const [active, setActive] = useState<FilterName>('none');
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rafRef = useRef<number>(0);
  const canvasStreamRef = useRef<MediaStream | null>(null);

  useEffect(() => {
    if (active === 'none' || !sourceStream) {
      cancelAnimationFrame(rafRef.current);
      canvasStreamRef.current?.getTracks().forEach(t => t.stop());
      canvasStreamRef.current = null;
      onFilteredStream(sourceStream);
      return;
    }

    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    video.srcObject = sourceStream;
    void video.play();

    const filterValue = FILTERS.find(f => f.name === active)?.value ?? '';

    function draw() {
      if (!video || !canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
        canvas.width = video.videoWidth || 1280;
        canvas.height = video.videoHeight || 720;
      }
      ctx.filter = filterValue;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      rafRef.current = requestAnimationFrame(draw);
    }

    rafRef.current = requestAnimationFrame(draw);

    const outStream = canvas.captureStream(30);
    canvasStreamRef.current = outStream;

    sourceStream.getAudioTracks().forEach(t => outStream.addTrack(t));

    onFilteredStream(outStream);

    return () => {
      cancelAnimationFrame(rafRef.current);
      outStream.getVideoTracks().forEach(t => t.stop());
      canvasStreamRef.current = null;
      video.srcObject = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sourceStream]);

  function select(name: FilterName) {
    setActive(name);
  }

  return (
    <div className="filter-tray">
      <video ref={videoRef} muted playsInline style={{ display: 'none' }} />
      <canvas ref={canvasRef} style={{ display: 'none' }} />
      {FILTERS.map(f => (
        <button
          key={f.name}
          className={`filter-btn${active === f.name ? ' active' : ''}`}
          onClick={() => select(f.name)}
        >
          {f.label}
        </button>
      ))}
    </div>
  );
}
