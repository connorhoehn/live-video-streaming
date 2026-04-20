// Per-channel recording pipeline manager.
// Mirrors HlsMuxer pattern: Consumer → PlainTransport → FFmpeg, but FFmpeg writes
// a fragmented MP4 file to local disk (and optionally uploads to S3 on stop).
// Triggered by channel.recordingConfiguration.enabled when a producer is added.
// Stop-when-empty is handled by tick() polling — or explicit stopRecording(arn).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const net = require('net');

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

function countProducersForChannel({ roomManager, meshPipeManager }, arn) {
  let n = 0;
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) n += part.producers.size;
  }
  if (meshPipeManager) {
    for (const [, info] of meshPipeManager.pipedProducers) {
      if (info.roomId === arn) n += 1;
    }
  }
  return n;
}

function codecToSdpRtpmap(codec) {
  const [, name] = codec.mimeType.split('/');
  const channels = codec.channels && codec.channels > 1 ? `/${codec.channels}` : '';
  return `${name.toUpperCase()}/${codec.clockRate}${channels}`;
}

function buildSdp({ videoConsumer, videoPort, audioConsumer, audioPort }) {
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=mediasoup-recording',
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

function arnSafe(arn) {
  return arn.replace(/[^a-zA-Z0-9._-]/g, '_');
}

class RecordingManager {
  constructor({ router, transportManager, channelStore, roomManager, meshPipeManager, webhookDispatcher, outputDir = '/tmp/recordings' }) {
    this.router = router;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.webhookDispatcher = webhookDispatcher;
    this.outputDir = outputDir;
    // arn -> { ffmpegProc, outputPath, startedAt, transports, consumers, recordingId, config }
    this.activeRecordings = new Map();
    this.pending = new Map();
    this._tickTimer = null;
    try { fs.mkdirSync(this.outputDir, { recursive: true }); } catch (_) {}
  }

  channelDir(arn) {
    return path.join(this.outputDir, arnSafe(arn));
  }

  isRunning(arn) {
    const s = this.activeRecordings.get(arn);
    return !!(s && s.ffmpegProc && !s.ffmpegProc.killed);
  }

  // Idempotent: if already recording, returns the existing session info.
  // Returns null if recording is not enabled for the channel.
  async startRecording(arn) {
    if (this.isRunning(arn)) return this.activeRecordings.get(arn);
    if (this.pending.has(arn)) return this.pending.get(arn);

    const promise = (async () => {
      const ch = await this.channelStore.get(arn);
      if (!ch) return null;
      const cfg = ch.recordingConfiguration || {};
      if (!cfg.enabled) return null;

      const producers = findProducersForChannel(this, arn);
      if (!producers.video && !producers.audio) {
        const err = new Error('no producers in channel');
        err.code = 'NO_PRODUCERS';
        throw err;
      }

      const dir = this.channelDir(arn);
      fs.mkdirSync(dir, { recursive: true });

      const startedAt = new Date();
      const ts = startedAt.toISOString().replace(/[:.]/g, '-');
      const recordingId = `${ts}-${crypto.randomBytes(4).toString('hex')}`;
      const outputPath = path.join(dir, `${recordingId}.mp4`);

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
          videoPort = await pickFreeUdpPort();
          await t.connect({ ip: '127.0.0.1', port: videoPort });
          const c = await t.consume({
            producerId: producers.video,
            rtpCapabilities: this.router.rtpCapabilities,
            paused: false
          });
          this.transportManager.transports.set(t.id, {
            transport: t, type: 'plain-recording', createdAt: new Date(), roomId: arn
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
          audioPort = await pickFreeUdpPort();
          await t.connect({ ip: '127.0.0.1', port: audioPort });
          const c = await t.consume({
            producerId: producers.audio,
            rtpCapabilities: this.router.rtpCapabilities,
            paused: false
          });
          this.transportManager.transports.set(t.id, {
            transport: t, type: 'plain-recording', createdAt: new Date(), roomId: arn
          });
          transports.push(t);
          consumers.push(c);
          audioConsumer = c;
        }

        const sdp = buildSdp({ videoConsumer, videoPort, audioConsumer, audioPort });
        const sdpPath = path.join(dir, `${recordingId}.sdp`);
        fs.writeFileSync(sdpPath, sdp);

        // Fragmented MP4: empty_moov + default_base_moof allow graceful termination
        // if ffmpeg is killed before it writes the moov atom at the tail.
        const ffmpegArgs = [
          '-protocol_whitelist', 'file,udp,rtp',
          '-i', sdpPath,
          '-c', 'copy',
          '-movflags', '+faststart+frag_keyframe+empty_moov+default_base_moof',
          '-f', 'mp4',
          outputPath
        ];
        const ffmpegProc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        ffmpegProc.stderr.on('data', d => {
          const s = d.toString().trim();
          if (s) console.log(`[REC:${arn}] ${s.split('\n').pop()}`);
        });
        ffmpegProc.on('exit', (code, sig) => {
          console.log(`[REC] ffmpeg exited arn=${arn} code=${code} sig=${sig}`);
          const s = this.activeRecordings.get(arn);
          if (s && s.ffmpegProc === ffmpegProc && !s._stopping) {
            // Self-cleanup if ffmpeg exited on its own (e.g., input ended).
            this.stopRecording(arn).catch(e => console.error('[REC] cleanup failed:', e.message));
          }
        });

        const session = {
          recordingId, outputPath, sdpPath, startedAt,
          transports, consumers, ffmpegProc, config: cfg,
          _stopping: false
        };
        this.activeRecordings.set(arn, session);
        console.log(`[REC] started arn=${arn} id=${recordingId} path=${outputPath} dest=${cfg.destination || 'local'}`);

        if (this.webhookDispatcher) {
          this.webhookDispatcher.emit(arn, 'recording.started', {
            recordingId, startedAt: startedAt.toISOString(), destination: cfg.destination || 'local'
          }).catch(() => {});
        }

        return session;
      } catch (err) {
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

  async stopRecording(arn) {
    const s = this.activeRecordings.get(arn);
    if (!s) return null;
    if (s._stopping) return null;
    s._stopping = true;
    this.activeRecordings.delete(arn);

    // SIGTERM → ffmpeg writes trailer. Wait briefly for flush.
    if (s.ffmpegProc && !s.ffmpegProc.killed) {
      try { s.ffmpegProc.kill('SIGTERM'); } catch (_) {}
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        s.ffmpegProc.once('exit', finish);
        setTimeout(finish, 3000);
      });
    }

    for (const c of s.consumers) { try { c.close(); } catch (_) {} }
    for (const t of s.transports) {
      try { this.transportManager.transports.delete(t.id); } catch (_) {}
      try { t.close(); } catch (_) {}
    }

    const endedAt = new Date();
    let sizeBytes = 0;
    try { sizeBytes = fs.statSync(s.outputPath).size; } catch (_) {}

    let s3Url;
    if (s.config && s.config.destination === 's3' && s.config.s3 && sizeBytes > 0) {
      try {
        s3Url = await this._uploadToS3(s.config.s3, s.outputPath, s.recordingId);
      } catch (err) {
        console.error(`[REC] s3 upload failed arn=${arn}: ${err.message}`);
      }
    }

    const record = {
      recordingId: s.recordingId,
      startedAt: s.startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationMs: endedAt.getTime() - s.startedAt.getTime(),
      path: s.outputPath,
      sizeBytes,
      s3Url: s3Url || null,
      destination: (s.config && s.config.destination) || 'local'
    };

    await this._persistRecord(arn, record);

    if (this.webhookDispatcher) {
      this.webhookDispatcher.emit(arn, 'recording.completed', record).catch(() => {});
    }

    // Best-effort cleanup of sdp scratch file.
    try { fs.unlinkSync(s.sdpPath); } catch (_) {}

    console.log(`[REC] stopped arn=${arn} id=${s.recordingId} size=${sizeBytes} s3=${!!s3Url}`);
    return record;
  }

  async _uploadToS3(s3Cfg, filePath, recordingId) {
    // Lazy-require so the SDK is only loaded when actually needed.
    let S3Client, PutObjectCommand;
    try {
      ({ S3Client, PutObjectCommand } = require('@aws-sdk/client-s3'));
    } catch (err) {
      throw new Error('@aws-sdk/client-s3 not installed');
    }
    const client = new S3Client({
      region: s3Cfg.region,
      credentials: s3Cfg.accessKey && s3Cfg.secretKey
        ? { accessKeyId: s3Cfg.accessKey, secretAccessKey: s3Cfg.secretKey }
        : undefined
    });
    const key = `${(s3Cfg.prefix || '').replace(/^\/|\/$/g, '')}/${recordingId}.mp4`.replace(/^\/+/, '');
    const Body = fs.createReadStream(filePath);
    await client.send(new PutObjectCommand({ Bucket: s3Cfg.bucket, Key: key, Body, ContentType: 'video/mp4' }));
    return `s3://${s3Cfg.bucket}/${key}`;
  }

  async _persistRecord(arn, record) {
    const redis = this.channelStore && this.channelStore.redis;
    if (!redis || !redis.connected) return;
    try {
      await redis.client.rPush(`recordings:${arn}`, JSON.stringify(record));
    } catch (err) {
      console.error(`[REC] persist failed arn=${arn}: ${err.message}`);
    }
  }

  async listRecordings(arn) {
    const redis = this.channelStore && this.channelStore.redis;
    if (!redis || !redis.connected) return [];
    try {
      const items = await redis.client.lRange(`recordings:${arn}`, 0, -1);
      return items.map(it => { try { return JSON.parse(it); } catch { return null; } }).filter(Boolean);
    } catch (err) {
      console.error(`[REC] list failed arn=${arn}: ${err.message}`);
      return [];
    }
  }

  // Stop recordings for channels whose producer count has dropped to zero.
  async tick() {
    for (const arn of [...this.activeRecordings.keys()]) {
      const n = countProducersForChannel(this, arn);
      if (n === 0) {
        await this.stopRecording(arn).catch(e => console.error('[REC] tick stop failed:', e.message));
      }
    }
  }

  startTickLoop(intervalMs = 3000) {
    if (this._tickTimer) return;
    this._tickTimer = setInterval(() => this.tick().catch(() => {}), intervalMs);
  }

  async stopAll() {
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
    for (const arn of [...this.activeRecordings.keys()]) {
      await this.stopRecording(arn).catch(() => {});
    }
  }
}

module.exports = RecordingManager;
