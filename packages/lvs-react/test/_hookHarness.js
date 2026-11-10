// Render this package's hooks under node:test. Points every `react` import
// made from packages/lvs-react/src at test/_fakeReact.js (module.registerHooks,
// Node >= 22.15 / 23.5), and installs the browser globals useLVSHangout
// reaches for (RTCPeerConnection, WebSocket, fetch, MediaStream,
// navigator.mediaDevices) from lvs-client's test mocks.
//
// Import the hook modules dynamically AFTER installFakeReact(): the
// redirect applies to modules loaded from then on.

import module from 'node:module';
import { FakeMediaStreamTrack } from '../../lvs-client/test/_mocks.js';

const FAKE_REACT_URL = new URL('./_fakeReact.js', import.meta.url).href;
const SRC_MARKER = '/packages/lvs-react/src/';

export const canRenderHooks = typeof module.registerHooks === 'function';

let installed = false;
export function installFakeReact() {
  if (installed) return;
  installed = true;
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' && context.parentURL && context.parentURL.includes(SRC_MARKER)) {
        return { url: FAKE_REACT_URL, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}

export class FakeMediaStream {
  constructor(tracks = []) { this._tracks = [...tracks]; }
  getTracks() { return [...this._tracks]; }
  getAudioTracks() { return this._tracks.filter((t) => t.kind === 'audio'); }
  getVideoTracks() { return this._tracks.filter((t) => t.kind === 'video'); }
  addTrack(t) { if (!this._tracks.includes(t)) this._tracks.push(t); }
  removeTrack(t) { this._tracks = this._tracks.filter((x) => x !== t); }
}

/**
 * Install the globals. `media.calls` records each getUserMedia; every call
 * returns fresh FakeMediaStreamTracks (also kept in `media.tracks`).
 */
export function installBrowserGlobals({ RTCPeerConnection, WebSocket, fetch }) {
  const media = { calls: [], tracks: [] };
  const saved = {
    RTCPeerConnection: globalThis.RTCPeerConnection,
    WebSocket: globalThis.WebSocket,
    fetch: globalThis.fetch,
    MediaStream: globalThis.MediaStream,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  };
  globalThis.RTCPeerConnection = RTCPeerConnection;
  globalThis.WebSocket = WebSocket;
  globalThis.fetch = fetch;
  globalThis.MediaStream = FakeMediaStream;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia(constraints) {
          media.calls.push(constraints);
          const tracks = [];
          if (constraints.audio) tracks.push(new FakeMediaStreamTrack('audio'));
          if (constraints.video) tracks.push(new FakeMediaStreamTrack('video'));
          media.tracks.push(...tracks);
          return new FakeMediaStream(tracks);
        },
      },
    },
  });
  media.restore = () => {
    globalThis.RTCPeerConnection = saved.RTCPeerConnection;
    globalThis.WebSocket = saved.WebSocket;
    globalThis.fetch = saved.fetch;
    globalThis.MediaStream = saved.MediaStream;
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator);
    else delete globalThis.navigator;
  };
  return media;
}

/** Wait until `pred()` holds (polling macrotasks), or fail after `ms`. */
export async function until(pred, ms = 2000, label = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    if (pred()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}
