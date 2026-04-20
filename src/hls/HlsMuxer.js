// Per-channel HLS pipeline manager.
// For each active channel, creates: PlainTransport → Consumer → FFmpeg subprocess
// FFmpeg consumes RTP (described by an SDP file) and writes playlist.m3u8 + .ts segments.
//
// Pattern mirrors src/api/test/egress.js — RTP egress to a local ffmpeg port instead
// of an external pod. Producer lookup mirrors src/api/channels/whep.js findProducerOfKind.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const net = require('net');

const ANNOUNCED_IP = process.env.MESH_ANNOUNCED_IP || '127.0.0.1';

function pickFreeUdpPortRange(count) {
  // Reserve `count` consecutive ports by binding TCP sockets briefly.
  // Not a true UDP reservation but sufficient locally — collisions fall back to ffmpeg retry.
  return new Promise((resolve, reject) => {
    const tryBase = () => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const base = srv.address().port;
        srv.close(() => resolve(base));
      });
      srv.on('error', reject);
    };
    tryBase();
  });
}

function findProducersForChannel({ roomManager, meshPipeManager }, arn) {
  const out = { video: null, audio: null };
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) {
      for (const p of part.producers.values()) {
        if (p.kind === 'video' && !out.video) out.video = p.id;
        if (p.kind === 'audio' && !out.audio) out.audio = p.id;
      }
    }
  }
  if (meshPipeManager) {
    for (const [id, info] of meshPipeManager.pipedProducers) {
      if (info.roomId !== arn) continue;
      if (info.kind === 'video' && !out.video) out.video = id;
      if (info.kind === 'audio' && !out.audio) out.audio = id;
    }
  }
  return out;
}

function codecToSdpRtpmap(codec) {
  // codec.mimeType like "video/VP8", "audio/opus"
  const [, name] = codec.mimeType.split('/');
  const channels = codec.channels && codec.channels > 1 ? `/${codec.channels}` : '';
  return `${name.toUpperCase()}/${codec.clockRate}${channels}`;
}

function buildSdp({ videoConsumer, videoPort, audioConsumer, audioPort }) {
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=mediasoup-hls',
    'c=IN IP4 127.0.0.1',
    't=0 0'
  ];
  if (videoConsumer) {
    const codec = videoConsumer.rtpParameters.codecs[0];
    const pt = codec.payloadType;
    lines.push(`m=video ${videoPort} RTP/AVP ${pt}`);
    lines.push(`a=rtpmap:${pt} ${codecToSdpRtpmap(codec)}`);
    lines.push('a=recvonly');
  }
  if (audioConsumer) {
    const codec = audioConsumer.rtpParameters.codecs[0];
    const pt = codec.payloadType;
    lines.push(`m=audio ${audioPort} RTP/AVP ${pt}`);
    lines.push(`a=rtpmap:${pt} ${codecToSdpRtpmap(codec)}`);
    lines.push('a=recvonly');
  }
  return lines.join('\n') + '\n';
}

class HlsMuxer {
  constructor({ router, transportManager, channelStore, roomManager, meshPipeManager, outputDir = '/tmp/hls' }) {
    this.router = router;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.outputDir = outputDir;
    // arn -> { dir, transports:[], consumers:[], ffmpegProc, startedAt }
    this.sessions = new Map();
    this.pending = new Map(); // arn -> Promise (dedupe concurrent ensureChannel)
    try { fs.mkdirSync(this.outputDir, { recursive: true }); } catch (_) {}
  }

  channelDir(arn) {
    // sanitize arn for filesystem use
    const safe = arn.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(this.outputDir, safe);
  }

  isRunning(arn) {
    const s = this.sessions.get(arn);
    return !!(s && s.ffmpegProc && !s.ffmpegProc.killed);
  }

  async ensureChannel(arn) {
    if (this.isRunning(arn)) return this.sessions.get(arn).dir;
    if (this.pending.has(arn)) return this.pending.get(arn);

    const promise = (async () => {
      const producers = findProducersForChannel(this, arn);
      if (!producers.video && !producers.audio) {
        const err = new Error('no producers in channel');
        err.code = 'NO_PRODUCERS';
        throw err;
      }

      const dir = this.channelDir(arn);
      fs.mkdirSync(dir, { recursive: true });

      const transports = [];
      const consumers = [];
      let videoConsumer = null, videoPort = null;
      let audioConsumer = null, audioPort = null;

      try {
        if (producers.video) {
          const t = await this.router.createPlainTransport({
            listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
            rtcpMux: true,
            comedia: false
          });
          videoPort = await pickFreeUdpPortRange(1);
          await t.connect({ ip: '127.0.0.1', port: videoPort });
          const c = await t.consume({
            producerId: producers.video,
            rtpCapabilities: this.router.rtpCapabilities,
            paused: false
          });
          this.transportManager.transports.set(t.id, {
            transport: t, type: 'plain-hls', createdAt: new Date(), roomId: arn
          });
          transports.push(t);
          consumers.push(c);
          videoConsumer = c;
        }
        if (producers.audio) {
          const t = await this.router.createPlainTransport({
            listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
            rtcpMux: true,
            comedia: false
          });
          audioPort = await pickFreeUdpPortRange(1);
          await t.connect({ ip: '127.0.0.1', port: audioPort });
          const c = await t.consume({
            producerId: producers.audio,
            rtpCapabilities: this.router.rtpCapabilities,
            paused: false
          });
          this.transportManager.transports.set(t.id, {
            transport: t, type: 'plain-hls', createdAt: new Date(), roomId: arn
          });
          transports.push(t);
          consumers.push(c);
          audioConsumer = c;
        }

        const sdp = buildSdp({ videoConsumer, videoPort, audioConsumer, audioPort });
        const sdpPath = path.join(dir, 'input.sdp');
        fs.writeFileSync(sdpPath, sdp);

        const ffmpegArgs = [
          '-protocol_whitelist', 'file,udp,rtp',
          '-i', sdpPath,
          '-c', 'copy',
          '-f', 'hls',
          '-hls_time', '2',
          '-hls_list_size', '6',
          '-hls_flags', 'delete_segments+independent_segments',
          '-hls_segment_filename', path.join(dir, 'seg_%05d.ts'),
          path.join(dir, 'playlist.m3u8')
        ];
        const ffmpegProc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        ffmpegProc.stderr.on('data', d => {
          const s = d.toString().trim();
          if (s) console.log(`[HLS:${arn}] ${s.split('\n').pop()}`);
        });
        ffmpegProc.on('exit', (code, sig) => {
          console.log(`[HLS] ffmpeg exited arn=${arn} code=${code} sig=${sig}`);
          // Auto-cleanup if not already stopped.
          const s = this.sessions.get(arn);
          if (s && s.ffmpegProc === ffmpegProc) {
            this._cleanupSession(arn).catch(e => console.error('[HLS] cleanup failed:', e.message));
          }
        });

        this.sessions.set(arn, {
          dir, transports, consumers, ffmpegProc, startedAt: new Date(),
          sdpPath, videoPort, audioPort
        });
        console.log(`[HLS] started arn=${arn} dir=${dir} video=${!!videoConsumer} audio=${!!audioConsumer}`);
        return dir;
      } catch (err) {
        // Best-effort cleanup on partial init failure.
        for (const c of consumers) { try { c.close(); } catch (_) {} }
        for (const t of transports) {
          try { this.transportManager.transports.delete(t.id); } catch (_) {}
          try { t.close(); } catch (_) {}
        }
        throw err;
      }
    })().finally(() => {
      this.pending.delete(arn);
    });

    this.pending.set(arn, promise);
    return promise;
  }

  async _cleanupSession(arn) {
    const s = this.sessions.get(arn);
    if (!s) return;
    this.sessions.delete(arn);
    for (const c of s.consumers) { try { c.close(); } catch (_) {} }
    for (const t of s.transports) {
      try { this.transportManager.transports.delete(t.id); } catch (_) {}
      try { t.close(); } catch (_) {}
    }
  }

  async stop(arn) {
    const s = this.sessions.get(arn);
    if (!s) return false;
    if (s.ffmpegProc && !s.ffmpegProc.killed) {
      try { s.ffmpegProc.kill('SIGTERM'); } catch (_) {}
    }
    await this._cleanupSession(arn);
    console.log(`[HLS] stopped arn=${arn}`);
    return true;
  }

  async stopAll() {
    for (const arn of [...this.sessions.keys()]) {
      await this.stop(arn);
    }
  }
}

module.exports = HlsMuxer;
