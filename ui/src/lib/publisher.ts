// Low-level WHIP publisher. UI-agnostic — used by both Studio and TestClient.

import { api, whipPublish, whipTeardown } from './api';

export interface PublishOpts {
  arn: string;
  stream: MediaStream;
  streamKey?: string;
  onState?: (s: { ice: RTCIceConnectionState; conn: RTCPeerConnectionState }) => void;
}

export interface Publisher {
  pc: RTCPeerConnection;
  resource: string | null;
  stop: () => Promise<void>;
}

export async function publishWhip(opts: PublishOpts): Promise<Publisher> {
  const ice = await api.iceServers();
  const pc = new RTCPeerConnection({
    iceServers: ice.iceServers,
    iceTransportPolicy: ice.iceTransportPolicy,
  });

  const report = () => opts.onState?.({ ice: pc.iceConnectionState, conn: pc.connectionState });
  pc.addEventListener('iceconnectionstatechange', report);
  pc.addEventListener('connectionstatechange', report);

  for (const t of opts.stream.getTracks()) pc.addTrack(t, opts.stream);

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGather(pc, 3000);

  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new Error('failed to generate local SDP');

  const { answerSdp, location } = await whipPublish(opts.arn, sdp, opts.streamKey);
  await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

  return {
    pc,
    resource: location,
    async stop() {
      try { pc.close(); } catch {}
      if (location) { try { await whipTeardown(location, opts.streamKey); } catch {} }
    },
  };
}

function waitForIceGather(pc: RTCPeerConnection, timeoutMs: number) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise<void>(resolve => {
    const done = () => { pc.removeEventListener('icegatheringstatechange', onChange); resolve(); };
    const onChange = () => { if (pc.iceGatheringState === 'complete') done(); };
    pc.addEventListener('icegatheringstatechange', onChange);
    setTimeout(done, timeoutMs);
  });
}
