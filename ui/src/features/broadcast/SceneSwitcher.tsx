import { useEffect, useRef, useState } from 'react';

type Scene = 'camera' | 'screen' | 'pip';

interface SceneSwitcherProps {
  cameraStream: MediaStream | null;
  screenStream: MediaStream | null;
  onComposedStream: (stream: MediaStream | null) => void;
}

const TRANSITION_MS = 300;
const PIP_SIZE = 0.25;
const PIP_RADIUS = 10;

const SCENE_BUTTONS: { scene: Scene; icon: string; label: string }[] = [
  { scene: 'camera', icon: '📷', label: 'Camera' },
  { scene: 'screen', icon: '🖥️', label: 'Screen' },
  { scene: 'pip',    icon: '⧉',  label: 'PiP' },
];

export function SceneSwitcher({ cameraStream, screenStream, onComposedStream }: SceneSwitcherProps) {
  const [scene, setScene] = useState<Scene>('camera');

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const camVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const rafRef = useRef<number>(0);
  const canvasStreamRef = useRef<MediaStream | null>(null);

  // Crossfade state
  const alphaRef = useRef<number>(1);
  const transitionStartRef = useRef<number | null>(null);

  const sceneRef = useRef<Scene>(scene);
  sceneRef.current = scene;

  useEffect(() => {
    if (!camVideoRef.current) camVideoRef.current = document.createElement('video');
    if (!screenVideoRef.current) screenVideoRef.current = document.createElement('video');

    const camVideo = camVideoRef.current;
    const screenVideo = screenVideoRef.current;

    camVideo.muted = true;
    camVideo.playsInline = true;
    screenVideo.muted = true;
    screenVideo.playsInline = true;

    if (cameraStream) {
      camVideo.srcObject = cameraStream;
      void camVideo.play();
    } else {
      camVideo.srcObject = null;
    }

    if (screenStream) {
      screenVideo.srcObject = screenStream;
      void screenVideo.play();
    } else {
      screenVideo.srcObject = null;
    }
  }, [cameraStream, screenStream]);

  // Trigger fade-in on scene change
  useEffect(() => {
    alphaRef.current = 0;
    transitionStartRef.current = null;
  }, [scene]);

  useEffect(() => {
    const activeStream = cameraStream ?? screenStream;
    if (!activeStream) {
      cancelAnimationFrame(rafRef.current);
      canvasStreamRef.current?.getTracks().forEach(t => t.stop());
      canvasStreamRef.current = null;
      onComposedStream(null);
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;

    canvas.width = 1280;
    canvas.height = 720;

    function draw(timestamp: number) {
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const camVid = camVideoRef.current;
      const scrVid = screenVideoRef.current;

      const w = canvas.width;
      const h = canvas.height;

      // Advance crossfade alpha
      if (alphaRef.current < 1) {
        if (transitionStartRef.current === null) {
          transitionStartRef.current = timestamp;
        }
        const elapsed = timestamp - transitionStartRef.current;
        alphaRef.current = Math.min(elapsed / TRANSITION_MS, 1);
      }

      ctx.clearRect(0, 0, w, h);
      ctx.globalAlpha = alphaRef.current;

      const currentScene = sceneRef.current;

      // Determine effective scene when only one stream is available
      const hasCam = !!(cameraStream && camVid);
      const hasScr = !!(screenStream && scrVid);
      const effectiveScene: Scene =
        (!hasCam && !hasScr) ? 'camera' :
        (!hasCam) ? 'screen' :
        (!hasScr) ? 'camera' :
        currentScene;

      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, w, h);

      if (effectiveScene === 'camera' && camVid && hasCam) {
        ctx.drawImage(camVid, 0, 0, w, h);
      } else if (effectiveScene === 'screen' && scrVid && hasScr) {
        ctx.drawImage(scrVid, 0, 0, w, h);
      } else if (effectiveScene === 'pip') {
        if (scrVid && hasScr) ctx.drawImage(scrVid, 0, 0, w, h);

        if (camVid && hasCam) {
          const pw = w * PIP_SIZE;
          const ph = h * PIP_SIZE;
          const px = w - pw - 16;
          const py = h - ph - 16;

          ctx.save();
          ctx.beginPath();
          ctx.roundRect(px, py, pw, ph, PIP_RADIUS);
          ctx.clip();
          ctx.drawImage(camVid, px, py, pw, ph);
          ctx.restore();
        }
      }

      ctx.globalAlpha = 1;
      rafRef.current = requestAnimationFrame(draw);
    }

    rafRef.current = requestAnimationFrame(draw);

    const outStream = canvas.captureStream(30);
    canvasStreamRef.current = outStream;

    const audioSource = cameraStream ?? screenStream;
    audioSource?.getAudioTracks().forEach(t => outStream.addTrack(t));

    onComposedStream(outStream);

    return () => {
      cancelAnimationFrame(rafRef.current);
      outStream.getTracks().forEach(t => t.stop());
      canvasStreamRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraStream, screenStream]);

  return (
    <div className="scene-switcher">
      <canvas ref={canvasRef} style={{ display: 'none' }} />
      {SCENE_BUTTONS.map(({ scene: s, icon, label }) => (
        <button
          key={s}
          className={`scene-btn${scene === s ? ' active' : ''}`}
          onClick={() => setScene(s)}
          title={label}
        >
          <span aria-hidden="true">{icon}</span> {label}
        </button>
      ))}
    </div>
  );
}
