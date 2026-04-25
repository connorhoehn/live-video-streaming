// Camera/screen capture + track shaping. Kept side-effect free so the capture
// call is the first `await` after a user gesture (required by Chrome's
// getDisplayMedia permission model).

// kind ∈ 'cam' | 'cam-mic' | 'screen' | 'screen-mic'
export async function captureMedia(kind) {
  const wantCam    = kind === 'cam-mic' || kind === 'cam';
  const wantScreen = kind === 'screen-mic' || kind === 'screen';
  const wantMic    = kind === 'cam-mic' || kind === 'screen-mic' || kind === 'cam';

  let video = null;
  let audio = null;

  if (wantCam) {
    const ms = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: wantMic,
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

export function isPermissionDenied(err) {
  if (!err) return false;
  if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') return true;
  return /denied|permission/i.test(err.message || '');
}
