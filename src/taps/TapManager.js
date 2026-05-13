const log = require('../log').child({ subsystem: 'tap-manager' });
// Per-channel "tap" manager: fan-out producers to external consumers
// (transcription, moderation, agentic services, archival, etc.) without
// involving WHEP/HLS clients.
//
// Three destination types:
//   { type: 'rtp', target: 'host:port' } - raw RTP via PlainTransport.connect
//   { type: 'webhook-pcm', url, chunkMs? } - decode audio to PCM 16k mono via
//       ffmpeg, POST chunkMs frames to url as application/octet-stream
//   { type: 'whip', url, bearer? } - outbound WHIP push (v1: opus/vp8 passthru)
//
// Persists to Redis (`tap:<tapId>`) so a pod restart can re-establish taps for
// channels that have producers (others stay in Redis until producer reappears).

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const sdpTransform = require('sdp-transform');

const FFMPEG = process.env.FFMPEG_BIN || '/usr/local/bin/ffmpeg';
const ANNOUNCED_IP = process.env.MESH_ANNOUNCED_IP || '127.0.0.1';

function pickFreeUdpPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function findProducersForChannel({ roomManager, meshPipeManager }, arn, kinds) {
  const wanted = new Set(kinds);
  const out = { audio: null, video: null };
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) {
      for (const p of part.producers.values()) {
        if (wanted.has(p.kind) && !out[p.kind]) out[p.kind] = p.id;
      }
    }
  }
  if (meshPipeManager) {
    for (const [id, info] of meshPipeManager.pipedProducers) {
      if (info.roomId !== arn) continue;
      if (wanted.has(info.kind) && !out[info.kind]) out[info.kind] = id;
    }
  }
  return out;
}

function codecToSdpRtpmap(codec) {
  const [, name] = codec.mimeType.split('/');
  const channels = codec.channels && codec.channels > 1 ? `/${codec.channels}` : '';
  return `${name.toUpperCase()}/${codec.clockRate}${channels}`;
}

function buildSdp({ consumers, ports }) {
  // consumers/ports are parallel arrays in m-line order.
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=mediasoup-tap',
    'c=IN IP4 127.0.0.1',
    't=0 0'
  ];
  for (let i = 0; i < consumers.length; i++) {
    const c = consumers[i];
    const codec = c.rtpParameters.codecs[0];
    const pt = codec.payloadType;
    const kind = c.kind;
    lines.push(`m=${kind} ${ports[i]} RTP/AVP ${pt}`);
    lines.push(`a=rtpmap:${pt} ${codecToSdpRtpmap(codec)}`);
    lines.push('a=recvonly');
  }
  return lines.join('\n') + '\n';
}

function postBinary(url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      method: 'POST',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': body.length,
        ...headers
      },
      timeout: 5000
    }, (res) => {
      // drain
      res.on('data', () => {});
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Build an SDP offer for outbound WHIP — `a=sendonly` m-lines, one per
 * consumer, advertising our local UDP listen port + the producer's codec.
 *
 * The receiving WHIP endpoint will answer with its own ip:port + `a=recvonly`;
 * we then connect each PlainTransport to those.
 */
function buildWhipOfferSdp({ consumers, ports, announceIp }) {
  const lines = [
    'v=0',
    `o=- ${Date.now()} 0 IN IP4 ${announceIp}`,
    's=lvs-tap-whip',
    `c=IN IP4 ${announceIp}`,
    't=0 0',
  ];
  for (let i = 0; i < consumers.length; i++) {
    const c = consumers[i];
    const codec = c.rtpParameters.codecs[0];
    const pt = codec.payloadType;
    lines.push(`m=${c.kind} ${ports[i]} RTP/AVP ${pt}`);
    lines.push(`a=rtpmap:${pt} ${codecToSdpRtpmap(codec)}`);
    if (codec.parameters) {
      const fmtp = Object.entries(codec.parameters)
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
      if (fmtp) lines.push(`a=fmtp:${pt} ${fmtp}`);
    }
    lines.push('a=sendonly');
  }
  return lines.join('\r\n') + '\r\n';
}

/**
 * Default WHIP offer/answer client. POSTs an SDP offer to the WHIP URL,
 * returns the SDP answer body + resolved Location URL (per RFC 9725 the
 * 201 Created carries the resource URL used for DELETE on teardown).
 *
 * Tests inject an alternate implementation via TapManager({ whipPost: ... }).
 */
function defaultWhipPost(url, offerSdp, bearer) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (err) { return reject(err); }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {
      'Content-Type': 'application/sdp',
      'Accept': 'application/sdp',
      'Content-Length': Buffer.byteLength(offerSdp),
    };
    if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
    const req = lib.request({
      method: 'POST',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      headers,
      timeout: 8000,
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 201) {
          return reject(new Error(`WHIP endpoint returned ${res.statusCode}: ${body.slice(0, 200)}`));
        }
        let locationUrl = res.headers && res.headers.location;
        if (locationUrl && !/^https?:/i.test(locationUrl)) {
          try { locationUrl = new URL(locationUrl, url).toString(); } catch (_) { /* keep raw */ }
        }
        resolve({ answerSdp: body, locationUrl: locationUrl || null });
      });
    });
    req.on('timeout', () => req.destroy(new Error('WHIP request timed out')));
    req.on('error', reject);
    req.write(offerSdp);
    req.end();
  });
}

function defaultWhipDelete(locationUrl, bearer) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(locationUrl); } catch (_) { return resolve(false); }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {};
    if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
    const req = lib.request({
      method: 'DELETE',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      headers,
      timeout: 4000,
    }, (res) => {
      res.on('data', () => {});
      res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
    });
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

class TapManager {
  constructor({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh,
    defaultPcmSampleRate = 16000,
    // Injectable WHIP transport for tests. `whipPost(url, sdp, bearer)` returns
    // `{ answerSdp, locationUrl }`; `whipDelete(url, bearer)` returns boolean.
    whipPost = defaultWhipPost,
    whipDelete = defaultWhipDelete,
  }) {
    this.router = router;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.redisMesh = redisMesh;
    this.defaultPcmSampleRate = defaultPcmSampleRate;
    this._whipPost = whipPost;
    this._whipDelete = whipDelete;
    // tapId -> { tapId, arn, kinds, destination, transcode, createdAt,
    //            transports, consumers, ffmpegProc?, sdpPath?, whipLocation? }
    this.taps = new Map();
  }

  _newTapId() {
    return 'tap_' + crypto.randomBytes(8).toString('hex');
  }

  async createTap({ arn, kinds = ['audio'], destination, transcode }) {
    if (!arn) throw new Error('arn required');
    if (!destination || !destination.type) throw new Error('destination.type required');
    if (!Array.isArray(kinds) || kinds.length === 0) throw new Error('kinds[] required');
    for (const k of kinds) {
      if (k !== 'audio' && k !== 'video') throw new Error(`invalid kind: ${k}`);
    }

    const tapId = this._newTapId();
    const createdAt = new Date().toISOString();

    let session;
    if (destination.type === 'rtp') {
      session = await this._createRtpTap({ tapId, arn, kinds, destination });
    } else if (destination.type === 'webhook-pcm') {
      session = await this._createWebhookPcmTap({ tapId, arn, kinds, destination });
    } else if (destination.type === 'whip') {
      session = await this._createWhipTap({ tapId, arn, kinds, destination });
    } else {
      throw new Error(`unsupported destination.type: ${destination.type}`);
    }

    const record = { tapId, arn, kinds, destination, transcode: transcode || null, createdAt };
    Object.assign(session, record);
    this.taps.set(tapId, session);
    await this._persist(record);
    log.info({ tapId, arn, kinds, destType: destination.type }, 'tap created');
    return record;
  }

  async _createRtpTap({ tapId, arn, kinds, destination }) {
    const [host, portStr] = String(destination.target || '').split(':');
    const port = Number(portStr);
    if (!host || !port) throw new Error('destination.target must be host:port');

    const producers = findProducersForChannel(this, arn, kinds);
    const transports = [];
    const consumers = [];
    try {
      for (const kind of kinds) {
        const producerId = producers[kind];
        if (!producerId) continue;
        const t = await this.router.createPlainTransport({
          listenInfo: { protocol: 'udp', ip: '0.0.0.0', announcedAddress: ANNOUNCED_IP },
          rtcpMux: true,
          comedia: false
        });
        await t.connect({ ip: host, port });
        const c = await t.consume({
          producerId,
          rtpCapabilities: this.router.rtpCapabilities,
          paused: false
        });
        this.transportManager.transports.set(t.id, {
          transport: t, type: 'plain-tap', createdAt: new Date(), roomId: arn, tapId
        });
        transports.push(t);
        consumers.push(c);
      }
      if (consumers.length === 0) {
        const e = new Error('no producers in channel for requested kinds');
        e.code = 'NO_PRODUCERS';
        throw e;
      }
      return { transports, consumers };
    } catch (err) {
      for (const c of consumers) { try { c.close(); } catch (_) {} }
      for (const t of transports) {
        try { this.transportManager.transports.delete(t.id); } catch (_) {}
        try { t.close(); } catch (_) {}
      }
      throw err;
    }
  }

  async _createWebhookPcmTap({ tapId, arn, kinds, destination }) {
    if (!destination.url) throw new Error('destination.url required');
    // Force audio-only for PCM webhook (video is meaningless for whisper-style consumers).
    const audioOnly = ['audio'];
    const sampleRate = this.defaultPcmSampleRate;
    const chunkMs = Math.max(20, Number(destination.chunkMs) || 200);
    const bytesPerChunk = Math.round(sampleRate * (chunkMs / 1000)) * 2; // mono s16le

    const producers = findProducersForChannel(this, arn, audioOnly);
    if (!producers.audio) {
      const e = new Error('no audio producer in channel');
      e.code = 'NO_PRODUCERS';
      throw e;
    }

    const transports = [];
    const consumers = [];
    const ports = [];
    let ffmpegProc = null;
    let sdpPath = null;
    try {
      const t = await this.router.createPlainTransport({
        listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
        rtcpMux: true,
        comedia: false
      });
      const port = await pickFreeUdpPort();
      await t.connect({ ip: '127.0.0.1', port });
      const c = await t.consume({
        producerId: producers.audio,
        rtpCapabilities: this.router.rtpCapabilities,
        paused: false
      });
      this.transportManager.transports.set(t.id, {
        transport: t, type: 'plain-tap', createdAt: new Date(), roomId: arn, tapId
      });
      transports.push(t);
      consumers.push(c);
      ports.push(port);

      const sdp = buildSdp({ consumers, ports });
      const tmpDir = process.env.TAP_TMP_DIR || '/tmp/taps';
      try { fs.mkdirSync(tmpDir, { recursive: true }); } catch (_) {}
      sdpPath = path.join(tmpDir, `${tapId}.sdp`);
      fs.writeFileSync(sdpPath, sdp);

      const ffmpegArgs = [
        '-protocol_whitelist', 'file,udp,rtp',
        '-i', sdpPath,
        '-ac', '1',
        '-ar', String(sampleRate),
        '-f', 's16le',
        '-'
      ];
      ffmpegProc = spawn(FFMPEG, ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      ffmpegProc.stderr.on('data', d => {
        const s = d.toString().trim();
        if (s) log.debug({ tapId, output: s.split('\n').pop() }, 'ffmpeg output');
      });
      ffmpegProc.on('exit', (code, sig) => {
        log.info({ tapId, code, signal: sig }, 'ffmpeg exited');
      });

      // Reassemble stdout into fixed-size chunks then POST each.
      let buf = Buffer.alloc(0);
      const headers = {
        'X-Tap-Id': tapId,
        'X-Channel-Arn': arn,
        'X-Sample-Rate': String(sampleRate),
        'X-Encoding': 'pcm_s16le',
        'X-Channels': '1'
      };
      ffmpegProc.stdout.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= bytesPerChunk) {
          const out = buf.subarray(0, bytesPerChunk);
          buf = buf.subarray(bytesPerChunk);
          postBinary(destination.url, Buffer.from(out), headers).catch(err => {
            log.warn({ tapId, err: err.message }, 'webhook POST failed');
          });
        }
      });

      return { transports, consumers, ffmpegProc, sdpPath };
    } catch (err) {
      if (ffmpegProc && !ffmpegProc.killed) { try { ffmpegProc.kill('SIGTERM'); } catch (_) {} }
      if (sdpPath) { try { fs.unlinkSync(sdpPath); } catch (_) {} }
      for (const c of consumers) { try { c.close(); } catch (_) {} }
      for (const t of transports) {
        try { this.transportManager.transports.delete(t.id); } catch (_) {}
        try { t.close(); } catch (_) {}
      }
      throw err;
    }
  }

  async _createWhipTap({ tapId, arn, kinds, destination }) {
    // RFC 9725 outbound WHIP push.
    //
    // Flow:
    //   1. Pick a free local UDP port per kind, create a PlainTransport (no
    //      connect yet — we don't know the remote ip:port).
    //   2. Consume the producer paused so we learn the negotiated rtpParameters
    //      (PT, clockRate, fmtp) without RTP yet flowing.
    //   3. Build an SDP offer with `a=sendonly` m-lines advertising our local
    //      port + codec; POST to the WHIP URL.
    //   4. Parse the 201 SDP answer; for each m-line, connect the matching
    //      PlainTransport to the answer's `c=`/`m=` ip:port.
    //   5. Resume each consumer — RTP starts flowing.
    //   6. Stash the Location URL so deleteTap() can DELETE the WHIP resource.
    if (!destination.url) throw new Error('destination.url required');

    const producers = findProducersForChannel(this, arn, kinds);
    const transports = [];
    const consumers = [];
    const localPorts = [];
    const orderedKinds = [];

    try {
      for (const kind of kinds) {
        const producerId = producers[kind];
        if (!producerId) continue;
        const t = await this.router.createPlainTransport({
          listenInfo: { protocol: 'udp', ip: '0.0.0.0', announcedAddress: ANNOUNCED_IP },
          rtcpMux: true,
          comedia: false,
        });
        const c = await t.consume({
          producerId,
          rtpCapabilities: this.router.rtpCapabilities,
          paused: true,
        });
        this.transportManager.transports.set(t.id, {
          transport: t, type: 'plain-tap', createdAt: new Date(), roomId: arn, tapId,
        });
        transports.push(t);
        consumers.push(c);
        // mediasoup exposes the actual listening port on transport.tuple.localPort
        // (RTCP shares it under rtcpMux:true). Fall back to listenInfo if the
        // mock under test didn't populate tuple.
        const localPort =
          (t.tuple && t.tuple.localPort) ||
          (t._listenInfo && t._listenInfo.port) ||
          0;
        if (!localPort) {
          throw new Error('PlainTransport did not expose a local UDP port');
        }
        localPorts.push(localPort);
        orderedKinds.push(kind);
      }

      if (consumers.length === 0) {
        const e = new Error('no producers in channel for requested kinds');
        e.code = 'NO_PRODUCERS';
        throw e;
      }

      const offerSdp = buildWhipOfferSdp({ consumers, ports: localPorts, announceIp: ANNOUNCED_IP });
      const { answerSdp, locationUrl } = await this._whipPost(destination.url, offerSdp, destination.bearer);

      const parsed = sdpTransform.parse(answerSdp);
      const globalConn = parsed && parsed.connection && parsed.connection.ip;
      const media = (parsed && parsed.media) || [];
      if (media.length < consumers.length) {
        throw new Error(`WHIP answer has ${media.length} m-line(s), expected ${consumers.length}`);
      }
      for (let i = 0; i < consumers.length; i++) {
        const m = media[i];
        const remoteIp = (m.connection && m.connection.ip) || globalConn;
        const remotePort = m.port;
        if (!remoteIp || !remotePort) {
          throw new Error(`WHIP answer m-line ${i} (${orderedKinds[i]}) missing ip/port`);
        }
        await transports[i].connect({ ip: remoteIp, port: remotePort });
      }
      for (const c of consumers) {
        try { await c.resume(); } catch (err) {
          log.warn({ tapId, err: err.message }, 'consumer resume failed');
        }
      }

      log.info({ tapId, arn, kinds: orderedKinds, location: locationUrl }, 'WHIP tap negotiated');
      return { transports, consumers, whipLocation: locationUrl };
    } catch (err) {
      for (const c of consumers) { try { c.close(); } catch (_) {} }
      for (const t of transports) {
        try { this.transportManager.transports.delete(t.id); } catch (_) {}
        try { t.close(); } catch (_) {}
      }
      throw err;
    }
  }

  async deleteTap(tapId) {
    const s = this.taps.get(tapId);
    if (!s) return false;
    this.taps.delete(tapId);
    if (s.ffmpegProc && !s.ffmpegProc.killed) {
      try { s.ffmpegProc.kill('SIGTERM'); } catch (_) {}
    }
    for (const c of (s.consumers || [])) { try { c.close(); } catch (_) {} }
    for (const t of (s.transports || [])) {
      try { this.transportManager.transports.delete(t.id); } catch (_) {}
      try { t.close(); } catch (_) {}
    }
    if (s.sdpPath) { try { fs.unlinkSync(s.sdpPath); } catch (_) {} }
    // RFC 9725: notify the WHIP endpoint of teardown via DELETE on the
    // resource Location. Best-effort — failures don't block local cleanup.
    if (s.whipLocation && this._whipDelete) {
      try {
        const ok = await this._whipDelete(s.whipLocation, s.destination && s.destination.bearer);
        log.info({ tapId, location: s.whipLocation, ok }, 'WHIP resource DELETE');
      } catch (err) {
        log.warn({ tapId, err: err.message }, 'WHIP resource DELETE failed');
      }
    }
    await this._unpersist(tapId);
    log.info({ tapId }, 'tap deleted');
    return true;
  }

  listTaps(arn) {
    const out = [];
    for (const s of this.taps.values()) {
      if (arn && s.arn !== arn) continue;
      out.push({
        tapId: s.tapId, arn: s.arn, kinds: s.kinds,
        destination: s.destination, transcode: s.transcode || null,
        createdAt: s.createdAt
      });
    }
    return out;
  }

  async listAllFromRedis(arn) {
    if (!this.redisMesh || !this.redisMesh.connected) return [];
    const keys = await this.redisMesh.client.keys('tap:*');
    const out = [];
    for (const k of keys) {
      const data = await this.redisMesh.client.hGetAll(k);
      if (!data || !data.tapId) continue;
      const rec = this._decodeRedis(data);
      if (arn && rec.arn !== arn) continue;
      out.push(rec);
    }
    return out;
  }

  _encodeRedis(rec) {
    return {
      tapId: rec.tapId,
      arn: rec.arn,
      kinds: JSON.stringify(rec.kinds),
      destination: JSON.stringify(rec.destination),
      transcode: JSON.stringify(rec.transcode || null),
      createdAt: rec.createdAt
    };
  }

  _decodeRedis(data) {
    let kinds = ['audio'], destination = {}, transcode = null;
    try { kinds = JSON.parse(data.kinds); } catch (_) {}
    try { destination = JSON.parse(data.destination); } catch (_) {}
    try { transcode = JSON.parse(data.transcode); } catch (_) {}
    return {
      tapId: data.tapId, arn: data.arn,
      kinds, destination, transcode,
      createdAt: data.createdAt
    };
  }

  async _persist(rec) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    try {
      await this.redisMesh.client.hSet(`tap:${rec.tapId}`, this._encodeRedis(rec));
    } catch (err) {
      log.warn({ tapId: rec.tapId, err: err.message }, 'persist failed');
    }
  }

  async _unpersist(tapId) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    try { await this.redisMesh.client.del(`tap:${tapId}`); } catch (_) {}
  }

  async restoreFromRedis() {
    if (!this.redisMesh || !this.redisMesh.connected) return 0;
    const keys = await this.redisMesh.client.keys('tap:*');
    let restored = 0;
    for (const k of keys) {
      const data = await this.redisMesh.client.hGetAll(k);
      if (!data || !data.tapId) continue;
      const rec = this._decodeRedis(data);
      if (this.taps.has(rec.tapId)) continue;
      // Only re-establish if the channel has at least one producer of any
      // requested kind locally (or piped). Otherwise leave the record in Redis
      // for another pod or a future producer to pick up via polling.
      const producers = findProducersForChannel(this, rec.arn, rec.kinds);
      const hasAny = rec.kinds.some(k => producers[k]);
      if (!hasAny) continue;
      try {
        await this.createTap({
          arn: rec.arn, kinds: rec.kinds,
          destination: rec.destination, transcode: rec.transcode
        });
        // createTap re-persists with a NEW tapId. Drop the stale key so we
        // don't leak phantom entries on every restart.
        await this._unpersist(rec.tapId);
        restored += 1;
      } catch (err) {
        log.warn({ tapId: rec.tapId, err: err.message }, 'restore failed');
      }
    }
    if (restored > 0) log.info({ count: restored }, 'restored taps from Redis');
    return restored;
  }

  async stopAll() {
    for (const tapId of [...this.taps.keys()]) {
      try { await this.deleteTap(tapId); } catch (_) {}
    }
  }
}

module.exports = TapManager;
