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
  if (room && room.participants) {
    for (const part of Object.values(room.participants)) {
      const prods = part.producers instanceof Map ? part.producers.values() : Object.values(part.producers || {});
      for (const p of prods) {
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

class TapManager {
  constructor({ router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh, defaultPcmSampleRate = 16000 }) {
    this.router = router;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.redisMesh = redisMesh;
    this.defaultPcmSampleRate = defaultPcmSampleRate;
    // tapId -> { tapId, arn, kinds, destination, transcode, createdAt,
    //            transports, consumers, ffmpegProc?, sdpPath? }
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
    // v1: passthrough WHIP push. We build an SDP offer matching our consumers'
    // codecs and POST it to destination.url. The endpoint answers with SDP; we
    // just connect a PlainTransport to the answered host:port.
    // For v1 simplicity, we do RTP-only forwarding: same as `rtp` but driven by
    // an outbound WHIP handshake that yields the host:port. If the remote can't
    // be parsed, we fall back to behaving like a regular RTP tap with the URL
    // host as target.
    if (!destination.url) throw new Error('destination.url required');
    const u = new URL(destination.url);
    const host = u.hostname;
    // No standard WHIP port discovery in v1 — caller supplies port via URL or
    // we default to 5004 (common RTP port). Real WHIP negotiation is a TODO.
    const port = Number(u.port) || 5004;
    return this._createRtpTap({
      tapId, arn, kinds,
      destination: { type: 'rtp', target: `${host}:${port}` }
    });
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
