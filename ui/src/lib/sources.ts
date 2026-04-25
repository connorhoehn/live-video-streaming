// Synthetic media sources for the test client so you can reproducibly stress
// the SFU without a real camera / shared screen.

export function buildTestCanvas(opts: { fps?: number; width?: number; height?: number } = {}): MediaStream {
  const { fps = 30, width = 640, height = 360 } = opts;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');

  let t = 0;
  const draw = () => {
    t += 1 / fps;
    // Animated colour bars + timestamp — useful for eyeballing latency.
    const bars = ['#ff5555', '#55ff55', '#5555ff', '#ffff55', '#ff55ff', '#55ffff', '#ffffff', '#555555'];
    const bw = width / bars.length;
    bars.forEach((c, i) => { ctx.fillStyle = c; ctx.fillRect(i * bw, 0, bw, height); });
    ctx.fillStyle = 'rgba(0,0,0,0.7)';
    ctx.fillRect(0, height - 40, width, 40);
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 24px monospace';
    ctx.fillText(`t=${t.toFixed(2)}s  size=${width}x${height}@${fps}fps`, 10, height - 12);
  };
  const loop = () => { draw(); if (running) requestAnimationFrame(loop); };
  let running = true;
  loop();

  const stream = canvas.captureStream(fps);
  // Stop the animation when all tracks are stopped so we don't leak.
  stream.getVideoTracks().forEach(track => track.addEventListener('ended', () => { running = false; }));
  return stream;
}

export async function buildLoopFile(url: string): Promise<MediaStream> {
  const video = document.createElement('video');
  video.src = url;
  video.loop = true;
  video.muted = true;
  video.playsInline = true;
  await video.play();
  // captureStream is widely supported in modern browsers.
  const stream = (video as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream?.();
  if (!stream) throw new Error('video.captureStream() unsupported in this browser');
  return stream;
}
