import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { publishWhip } from './publisher';
import { api, whipPublish, whipTeardown } from './api';

vi.mock('./api', () => ({
  api:         { iceServers: vi.fn() },
  whipPublish: vi.fn(),
  whipTeardown: vi.fn(),
}));

// RTCPeerConnection mock — similar to useWhep tests.
function makeMockPC() {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  const mock = {
    iceGatheringState: 'complete' as RTCIceGatheringState,
    iceConnectionState: 'new' as RTCIceConnectionState,
    connectionState: 'new' as RTCPeerConnectionState,
    localDescription: { sdp: 'local-sdp', type: 'offer' as RTCSdpType },
    createOffer: vi.fn().mockResolvedValue({ type: 'offer', sdp: 'local-sdp' }),
    setLocalDescription: vi.fn().mockResolvedValue(undefined),
    setRemoteDescription: vi.fn().mockResolvedValue(undefined),
    addTrack: vi.fn(),
    close: vi.fn(),
    addEventListener: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      (listeners[event] ??= []).push(handler);
    }),
    removeEventListener: vi.fn(),
    fireEvent(event: string, ...args: unknown[]) {
      [...(listeners[event] ?? [])].forEach(h => h(...args));
    },
  };
  return mock;
}

let pcMock: ReturnType<typeof makeMockPC>;

beforeEach(() => {
  vi.useFakeTimers();
  pcMock = makeMockPC();
  vi.stubGlobal('RTCPeerConnection', vi.fn(() => pcMock));
  vi.mocked(api.iceServers).mockResolvedValue({
    iceServers: [{ urls: 'stun:stun.example.com' }],
    iceTransportPolicy: 'all' as RTCIceTransportPolicy,
  });
  vi.mocked(whipPublish).mockResolvedValue({ answerSdp: 'answer-sdp', location: '/whip/r/1' });
  vi.mocked(whipTeardown).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function fakeStream(trackKinds: string[] = ['video']): MediaStream {
  const tracks = trackKinds.map(kind => ({ kind, stop: vi.fn() } as unknown as MediaStreamTrack));
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter(t => t.kind === 'video'),
    getAudioTracks: () => tracks.filter(t => t.kind === 'audio'),
  } as unknown as MediaStream;
}

describe('publishWhip', () => {
  it('creates RTCPeerConnection with ICE config from api.iceServers()', async () => {
    const stream = fakeStream();
    await act(() => publishWhip({ arn: 'arn:x', stream }));
    expect(RTCPeerConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        iceServers: [{ urls: 'stun:stun.example.com' }],
        iceTransportPolicy: 'all',
      })
    );
  });

  it('adds all tracks from the stream to the PC', async () => {
    const stream = fakeStream(['video', 'audio']);
    await act(() => publishWhip({ arn: 'arn:x', stream }));
    expect(pcMock.addTrack).toHaveBeenCalledTimes(2);
  });

  it('calls whipPublish with the local SDP and ARN', async () => {
    const stream = fakeStream();
    await act(() => publishWhip({ arn: 'arn:x', stream }));
    expect(whipPublish).toHaveBeenCalledWith('arn:x', 'local-sdp', undefined);
  });

  it('passes the streamKey to whipPublish when provided', async () => {
    const stream = fakeStream();
    await act(() => publishWhip({ arn: 'arn:x', stream, streamKey: 'sk-abc' }));
    expect(whipPublish).toHaveBeenCalledWith('arn:x', 'local-sdp', 'sk-abc');
  });

  it('sets the remote description with the answer SDP', async () => {
    const stream = fakeStream();
    await act(() => publishWhip({ arn: 'arn:x', stream }));
    expect(pcMock.setRemoteDescription).toHaveBeenCalledWith({
      type: 'answer',
      sdp: 'answer-sdp',
    });
  });

  it('returns a Publisher with the PC and resource location', async () => {
    const stream = fakeStream();
    const pub = await act(() => publishWhip({ arn: 'arn:x', stream }));
    expect(pub.pc).toBe(pcMock);
    expect(pub.resource).toBe('/whip/r/1');
  });

  it('returns null resource when the server returns no Location header', async () => {
    vi.mocked(whipPublish).mockResolvedValue({ answerSdp: 'answer', location: null });
    const stream = fakeStream();
    const pub = await act(() => publishWhip({ arn: 'arn:x', stream }));
    expect(pub.resource).toBeNull();
  });

  it('invokes onState callback when connectionState changes', async () => {
    const onState = vi.fn();
    const stream = fakeStream();
    await act(() => publishWhip({ arn: 'arn:x', stream, onState }));

    pcMock.connectionState = 'connected';
    pcMock.iceConnectionState = 'connected';
    pcMock.fireEvent('connectionstatechange');

    expect(onState).toHaveBeenCalledWith(
      expect.objectContaining({ conn: 'connected' })
    );
  });

  it('waits for ICE gathering when iceGatheringState is not "complete"', async () => {
    pcMock.iceGatheringState = 'gathering';
    const stream = fakeStream();

    // Start publishWhip — it will stall waiting for icegatheringstatechange
    const pubPromise = publishWhip({ arn: 'arn:x', stream });

    // Simulate gathering completing before the 3 s timeout
    pcMock.iceGatheringState = 'complete';
    pcMock.fireEvent('icegatheringstatechange');

    const pub = await act(async () => pubPromise);
    expect(pub.pc).toBe(pcMock);
  });

  it('stop() closes the PC and calls whipTeardown on the resource', async () => {
    const stream = fakeStream();
    const pub = await act(() => publishWhip({ arn: 'arn:x', stream }));

    await pub.stop();

    expect(pcMock.close).toHaveBeenCalled();
    expect(whipTeardown).toHaveBeenCalledWith('/whip/r/1', undefined);
  });

  it('stop() passes the streamKey to whipTeardown', async () => {
    const stream = fakeStream();
    const pub = await act(() => publishWhip({ arn: 'arn:x', stream, streamKey: 'sk-abc' }));

    await pub.stop();

    expect(whipTeardown).toHaveBeenCalledWith('/whip/r/1', 'sk-abc');
  });

  it('stop() does not call whipTeardown when there is no resource location', async () => {
    vi.mocked(whipPublish).mockResolvedValue({ answerSdp: 'answer', location: null });
    const stream = fakeStream();
    const pub = await act(() => publishWhip({ arn: 'arn:x', stream }));

    await pub.stop();

    expect(whipTeardown).not.toHaveBeenCalled();
  });
});

// Thin wrapper so tests don't need to import act from @testing-library/react
// since publishWhip is not a hook and needs no React context.
async function act<T>(fn: () => Promise<T>): Promise<T> {
  const result = await fn();
  await vi.runAllTimersAsync();
  return result;
}
