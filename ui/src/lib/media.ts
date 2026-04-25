// Camera/screen capture helpers for the Studio. Side-effect free so the
// capture call is the first await after a user gesture (Chrome's
// getDisplayMedia permission model requires this).

export type SourceKind = 'cam' | 'cam-mic' | 'screen' | 'screen-mic';
export type Source = 'cam' | 'screen';

export function selectedSourceKind(source: Source, audio: boolean): SourceKind {
  if (source === 'screen') return audio ? 'screen-mic' : 'screen';
  return audio ? 'cam-mic' : 'cam';
}

export async function captureMedia(kind: SourceKind): Promise<MediaStream> {
  const wantCam    = kind === 'cam-mic' || kind === 'cam';
  const wantScreen = kind === 'screen-mic' || kind === 'screen';
  const wantMic    = kind === 'cam-mic' || kind === 'screen-mic';

  let video: MediaStreamTrack | null = null;
  let audio: MediaStreamTrack | null = null;

  if (wantCam) {
    const ms = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: wantMic || kind === 'cam',
    });
    video = ms.getVideoTracks()[0] || null;
    audio = ms.getAudioTracks()[0] || null;
  }
  if (wantScreen) {
    const ds = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    video = ds.getVideoTracks()[0] || null;
    if (kind === 'screen-mic') {
      const ms = await navigator.mediaDevices.getUserMedia({ audio: true });
      audio = ms.getAudioTracks()[0] || null;
    }
  }

  const out = new MediaStream();
  if (video) out.addTrack(video);
  if (audio) out.addTrack(audio);
  return out;
}

export function isPermissionDenied(err: unknown): boolean {
  if (!err) return false;
  const e = err as { name?: string; message?: string };
  if (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError') return true;
  return /denied|permission/i.test(e.message || '');
}

export function arnTail(a: string): string {
  if (!a) return '';
  const t = a.split('/').pop() || a;
  return t.length > 18 ? t.slice(0, 8) + '…' + t.slice(-8) : t;
}
