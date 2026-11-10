/**
 * Browser-API mocks for the lvs-client SDK test suite.
 *
 * The SDK depends on RTCPeerConnection + WebSocket + fetch + MediaStreamTrack.
 * Node has none of these, so we build minimal in-memory stand-ins that
 * preserve enough of the contract to drive the SDK end-to-end.
 */

import { EventEmitter } from 'node:events';

export class FakeMediaStreamTrack {
  constructor(kind, id = `track-${Math.random().toString(36).slice(2, 8)}`) {
    this.kind = kind;
    this.id = id;
    this.enabled = true;
    this.stopped = false;
    // W3C `muted` flag — decoder-truth, not the same as `enabled`. Tests
    // dispatch 'mute' / 'unmute' events to flip this independently.
    this.muted = false;
    this.readyState = 'live';
    this._w3cListeners = new Map();
  }
  stop() {
    this.stopped = true;
    this.readyState = 'ended';
    this._dispatch('ended');
  }
  addEventListener(type, handler) {
    if (typeof handler !== 'function') return;
    let set = this._w3cListeners.get(type);
    if (!set) { set = new Set(); this._w3cListeners.set(type, set); }
    set.add(handler);
  }
  removeEventListener(type, handler) {
    const set = this._w3cListeners.get(type);
    if (set) set.delete(handler);
  }
  /** Test hook — dispatch a W3C-style event to listeners. */
  _dispatch(type) {
    const set = this._w3cListeners.get(type);
    if (!set) return;
    for (const h of [...set]) {
      try { h({ type, target: this }); } catch { /* swallow */ }
    }
  }
}

export class FakeRTCSender {
  constructor(track) { this.track = track; }
  replaceTrack(next) { this.track = next; }
}

export class FakeRTCStatsReport {
  constructor(entries = []) {
    this._entries = entries;
  }
  forEach(cb) {
    for (const e of this._entries) cb(e);
  }
}

export class FakeRTCPeerConnection {
  constructor(config) {
    this.config = config;
    this._listeners = new Map();
    this._senders = [];
    this._transceivers = [];
    this.iceGatheringState = 'complete'; // Skip ICE wait in tests.
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this._statsEntries = [];
    this._closed = false;
    this.oniceconnectionstatechange = null; // W7 G1 — ICE recovery
    FakeRTCPeerConnection.instances.push(this);
  }

  addTransceiver(kindOrTrack, init) {
    const track = typeof kindOrTrack === 'string' ? null : kindOrTrack;
    const kind = track ? track.kind : kindOrTrack;
    const tr = { kind, direction: init && init.direction, sendEncodings: (init && init.sendEncodings) || null };
    if (track) {
      tr.sender = new FakeRTCSender(track);
      this._senders.push(tr.sender);
    }
    this._transceivers.push(tr);
    return tr;
  }

  addTrack(track) {
    const sender = new FakeRTCSender(track);
    this._senders.push(sender);
    // A real addTrack creates a sendrecv transceiver too; keeping them in
    // one list keeps the fake offer's m-lines in add order when a publisher
    // mixes addTrack (audio) and addTransceiver (simulcast video).
    this._transceivers.push({ kind: track && track.kind, direction: 'sendrecv', sender, sendEncodings: null });
    return sender;
  }

  getSenders() { return [...this._senders]; }
  getTransceivers() { return [...this._transceivers]; }

  async createOffer(opts) {
    const sdp = buildFakeSdp(this._transceivers.length ? this._transceivers.map((t) => t.kind) : this._senders.map((s) => s.track && s.track.kind).filter(Boolean));
    // W7 G1 — when iceRestart:true is passed, produce a fresh ufrag/pwd pair
    // so WhepSubscriber._extractIceFragment() finds valid credentials.
    if (opts && opts.iceRestart) {
      const ufrag = `ufrag${Math.random().toString(36).slice(2, 10)}`;
      const pwd = `pwd${Math.random().toString(36).slice(2, 18)}`;
      return { type: 'offer', sdp: sdp + `a=ice-ufrag:${ufrag}\r\na=ice-pwd:${pwd}\r\n` };
    }
    return { type: 'offer', sdp };
  }

  async setLocalDescription(desc) { this.localDescription = desc; }
  async setRemoteDescription(desc) { this.remoteDescription = desc; }

  async getStats(track) {
    return new FakeRTCStatsReport(this._statsEntries);
  }

  addEventListener(type, handler) {
    let set = this._listeners.get(type);
    if (!set) { set = new Set(); this._listeners.set(type, set); }
    set.add(handler);
  }
  removeEventListener(type, handler) {
    const set = this._listeners.get(type);
    if (set) set.delete(handler);
  }

  /** Test hook: emit a 'track' event with the given inbound track and
   *  (optionally) the receiver-grouped streams. The real
   *  `RTCTrackEvent` always carries a `streams` array (length 0+);
   *  consumers that need the original receiver stream read `ev.streams[0]`,
   *  which is what `LvsTrack.inboundStream` is populated from. */
  _emitTrack(track, streams) {
    const ev = { track, streams: Array.isArray(streams) ? streams : [] };
    if (typeof this.ontrack === 'function') {
      try { this.ontrack(ev); } catch (_e) { /* */ }
    }
    const set = this._listeners.get('track');
    if (set) for (const h of set) h(ev);
  }

  /**
   * Test hook: simulate an iceconnectionstatechange to the given state.
   * Sets `iceConnectionState` and invokes `oniceconnectionstatechange` if wired.
   * @param {string} state  e.g. 'disconnected' | 'failed' | 'connected'
   */
  _emitIceConnectionStateChange(state) {
    this.iceConnectionState = state;
    if (typeof this.oniceconnectionstatechange === 'function') {
      try { this.oniceconnectionstatechange(); } catch (_e) { /* */ }
    }
  }

  /** W7 G1 — RTCPeerConnection.restartIce(). No-op in the fake; the new
   *  credentials are generated by createOffer({ iceRestart: true }). */
  restartIce() { /* no-op in tests */ }

  /** Test hook: seed stats entries returned by getStats(). */
  _setStats(entries) {
    this._statsEntries = entries;
  }

  close() { this._closed = true; }
}
FakeRTCPeerConnection.instances = [];
FakeRTCPeerConnection.reset = () => { FakeRTCPeerConnection.instances = []; };

function buildFakeSdp(kinds) {
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 0.0.0.0',
    's=-',
    't=0 0',
  ];
  for (const k of kinds) {
    lines.push(`m=${k} 9 UDP/TLS/RTP/SAVPF 0`);
    lines.push('a=rtcp-mux');
    lines.push(`a=sendrecv`);
  }
  return lines.join('\r\n') + '\r\n';
}

export class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeWebSocket.instances.push(this);
    // Open async to mimic real WS.
    queueMicrotask(() => {
      this.readyState = 1;
      if (this.onopen) this.onopen();
    });
  }
  send(data) {
    this.sent.push(data);
    // v3.1 — auto-deliver `subscribed` ack in response to
    // `subscribe-channel` to match the real server contract.
    // StageDiscovery.connect() resolves on this ack (not onopen);
    // without it, tests that drive subscribe→event flows hang.
    try {
      const msg = typeof data === 'string' ? JSON.parse(data) : null;
      if (msg && msg.type === 'subscribe-channel') {
        queueMicrotask(() => this._deliver({
          type: 'subscribed',
          channelArn: msg.channelArn,
          producers: [],
        }));
      }
    } catch (_) { /* */ }
  }
  close() {
    this.readyState = 3;
    if (this.onclose) this.onclose();
  }
  /** Test hook: the server closes the socket with `code`. */
  _serverClose(code, reason = '') {
    this.readyState = 3;
    if (this.onclose) this.onclose({ code, reason, wasClean: true });
  }
  /** Test hook: deliver an inbound frame. */
  _deliver(obj) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
  }
}
FakeWebSocket.instances = [];
FakeWebSocket.reset = () => { FakeWebSocket.instances = []; };

/** Build a fetch mock that returns scripted responses by URL+method. */
export function makeFetchMock(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const method = (init.method || 'GET').toUpperCase();
    for (const route of routes) {
      const matchUrl = route.url instanceof RegExp ? route.url.test(url) : route.url === url || url.startsWith(route.url);
      const matchMethod = !route.method || route.method === method;
      if (matchUrl && matchMethod) {
        if (typeof route.handler === 'function') return route.handler({ url, init });
        return makeResponse(route);
      }
    }
    throw new Error(`fetch mock: no route for ${method} ${url}`);
  };
  fetch.calls = calls;
  return fetch;
}

export function makeResponse({ status = 200, statusText = 'OK', body = '', headers = {} } = {}) {
  const hdrs = new Map();
  for (const [k, v] of Object.entries(headers)) hdrs.set(k.toLowerCase(), v);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: { get: (k) => hdrs.get(String(k).toLowerCase()) ?? null },
    text: async () => body,
  };
}

/** Minimal HS256-shaped JWT (payload only — signature is `xxx`). */
export function makeTestJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.xxx`;
}

/** Tiny answer-SDP builder for WHIP/WHEP responses. */
export function fakeAnswerSdp(kinds) {
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 0.0.0.0',
    's=-',
    't=0 0',
  ];
  for (const k of kinds) {
    lines.push(`m=${k} 9 UDP/TLS/RTP/SAVPF 0`);
    lines.push('a=rtcp-mux');
    lines.push(`a=recvonly`);
  }
  return lines.join('\r\n') + '\r\n';
}
