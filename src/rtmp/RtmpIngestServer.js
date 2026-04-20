// RTMP ingest: OBS / FFmpeg / hardware encoders publish to rtmp://host:1935/live/<streamKey>.
// On publish: resolve streamKey → channel via channelStore, spawn FFmpeg subprocess that
// re-muxes RTMP → RTP into mediasoup PlainTransports (one per kind), creates Producers,
// fans them out across the mesh — mirroring the WHIP flow but with FFmpeg as the bridge.

const { spawn } = require('child_process');
const NodeMediaServer = require('node-media-server');

const VIDEO_PT = 100;
const VIDEO_SSRC = 11111111;
const AUDIO_PT = 111;
const AUDIO_SSRC = 22222222;

class RtmpIngestServer {
  constructor({ port = 1935, router, transportManager, channelStore, roomManager, meshPipeManager, nodeId, announcedIp }) {
    this.port = port;
    this.router = router;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.nodeId = nodeId;
    this.announcedIp = announcedIp || process.env.MEDIASOUP_ANNOUNCED_IP || '127.0.0.1';

    // streamPath -> { channel, participantId, ffmpeg, transports[], producers[] }
    this.sessions = new Map();
    this.nms = null;
  }

  start() {
    if (this.nms) return;
    this.nms = new NodeMediaServer({
      rtmp: {
        port: this.port,
        chunk_size: 60000,
        gop_cache: true,
        ping: 30,
        ping_timeout: 60
      }
    });

    this.nms.on('prePublish', (id, streamPath) => this._onPrePublish(id, streamPath));
    this.nms.on('postPublish', (id, streamPath) => this._onPostPublish(id, streamPath));
    this.nms.on('donePublish', (id, streamPath) => this._onDonePublish(id, streamPath));

    this.nms.run();
    console.log(`[RTMP] ingest listening on :${this.port}`);
  }

  stop() {
    for (const [streamPath] of this.sessions) this._teardown(streamPath, 'shutdown');
    if (this.nms) {
      try { this.nms.stop(); } catch (_) {}
      this.nms = null;
    }
  }

  _parseStreamPath(streamPath) {
    // Expected: /live/<streamKey>
    const parts = (streamPath || '').split('/').filter(Boolean);
    if (parts.length < 2 || parts[0] !== 'live') return null;
    return { app: parts[0], streamKey: parts[1] };
  }

  async _onPrePublish(id, streamPath) {
    const parsed = this._parseStreamPath(streamPath);
    if (!parsed) {
      console.warn(`[RTMP] reject ${id}: bad path ${streamPath}`);
      return this._reject(id);
    }
    // Register the session SYNCHRONOUSLY with a pending promise so that
    // postPublish — which can fire before resolveByKey finishes — can await it.
    const pending = (async () => {
      const channel = await this.channelStore.resolveByKey(parsed.streamKey);
      if (!channel) throw new Error('unknown streamKey');
      return { channel, sessionId: id, participantId: `rtmp-${Date.now()}` };
    })();
    this.sessions.set(streamPath, { pending });
    try {
      const resolved = await pending;
      this.sessions.set(streamPath, resolved);
      console.log(`[RTMP] pre-publish OK ${id} channel=${resolved.channel.arn}`);
    } catch (err) {
      console.warn(`[RTMP] reject ${id}: ${err.message}`);
      this.sessions.delete(streamPath);
      this._reject(id);
    }
  }

  _reject(sessionId) {
    try {
      const session = this.nms.getSession(sessionId);
      if (session) session.reject();
    } catch (_) {}
  }

  async _onPostPublish(id, streamPath) {
    let ctx = this.sessions.get(streamPath);
    // If prePublish is still resolving, wait for it.
    if (ctx && ctx.pending) {
      try {
        ctx = await ctx.pending;
        this.sessions.set(streamPath, ctx);
      } catch {
        return;
      }
    }
    if (!ctx) { console.warn(`[RTMP] post-publish: no session for ${streamPath}`); return; }
    const { channel, participantId } = ctx;
    const arn = channel.arn;

    try {
      console.log(`[RTMP] post-publish step 1: ensure room ${arn}`);
      // Ensure channel-as-room exists with a participant entry (mirror WHIP).
      let room = this.roomManager.getRoom(arn) || await this.roomManager.createRoom({ roomId: arn });
      if (!room.participants.has(participantId)) {
        room.participants.set(participantId, {
          id: participantId,
          transports: new Map(),
          producers: new Map(),
          consumers: new Map(),
          metadata: { isPiped: false, source: 'rtmp' }
        });
      }

      console.log(`[RTMP] post-publish step 2: create video producer`);
      const video = await this._createPlainProducer({
        kind: 'video',
        mimeType: 'video/VP8',
        clockRate: 90000,
        payloadType: VIDEO_PT,
        ssrc: VIDEO_SSRC,
        roomId: arn,
        participantId
      });
      console.log(`[RTMP] post-publish step 3: create audio producer`);
      const audio = await this._createPlainProducer({
        kind: 'audio',
        mimeType: 'audio/opus',
        clockRate: 48000,
        channels: 2,
        payloadType: AUDIO_PT,
        ssrc: AUDIO_SSRC,
        roomId: arn,
        participantId
      });

      console.log(`[RTMP] post-publish step 4: spawn ffmpeg bridge`);
      const ffmpeg = this._spawnFfmpeg({
        streamKey: streamPath.split('/').pop(),
        videoPort: video.rtpPort,
        audioPort: audio.rtpPort
      });

      ctx.transports = [video.transport, audio.transport];
      ctx.producers = [video.producer, audio.producer];
      ctx.ffmpeg = ffmpeg;

      if (this.meshPipeManager) {
        for (const producer of ctx.producers) {
          this.meshPipeManager.fanOutProducer({ producer, roomId: arn, participantId })
            .catch(err => console.error('[RTMP] fan-out failed:', err.message));
        }
      }

      console.log(`[RTMP] post-publish OK ${id} channel=${arn} v=${video.producer.id} a=${audio.producer.id}`);
    } catch (err) {
      console.error(`[RTMP] post-publish failed ${id}:`, err);
      this._teardown(streamPath, 'post-publish error');
    }
  }

  async _createPlainProducer({ kind, mimeType, clockRate, channels, payloadType, ssrc, roomId, participantId }) {
    const transport = await this.router.createPlainTransport({
      listenInfo: {
        protocol: 'udp',
        ip: '0.0.0.0',
        announcedAddress: this.announcedIp
      },
      rtcpMux: true,
      comedia: true
    });

    const codec = { mimeType, payloadType, clockRate };
    if (channels) codec.channels = channels;

    const producer = await transport.produce({
      kind,
      rtpParameters: {
        codecs: [codec],
        encodings: [{ ssrc }]
      }
    });

    // Track in TransportManager so /api/channels/:arn/producers etc. see it.
    this.transportManager.transports.set(transport.id, {
      transport, type: 'plain-rtmp', createdAt: new Date(), roomId, participantId
    });
    if (!transport.appData) transport.appData = {};
    if (!transport.appData.producers) transport.appData.producers = new Map();
    transport.appData.producers.set(producer.id, producer);

    // Register on the room participant so channel-scoped /producers lists it.
    this.roomManager.getRoom(roomId).participants.get(participantId).producers.set(producer.id, {
      id: producer.id, kind, isPiped: false
    });

    return { transport, producer, rtpPort: transport.tuple.localPort };
  }

  _spawnFfmpeg({ streamKey, videoPort, audioPort }) {
    const args = [
      '-hide_banner', '-loglevel', 'warning',
      '-i', `rtmp://127.0.0.1:${this.port}/live/${streamKey}`,
      '-map', '0:v:0',
        '-c:v', 'libvpx', '-b:v', '1500k', '-deadline', 'realtime', '-cpu-used', '4',
        '-ssrc', String(VIDEO_SSRC), '-payload_type', String(VIDEO_PT),
        '-f', 'rtp', `rtp://127.0.0.1:${videoPort}?rtcpport=${videoPort}`,
      '-map', '0:a:0',
        '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '2',
        '-ssrc', String(AUDIO_SSRC), '-payload_type', String(AUDIO_PT),
        '-f', 'rtp', `rtp://127.0.0.1:${audioPort}?rtcpport=${audioPort}`
    ];

    const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    ff.stderr.on('data', d => {
      const line = d.toString().trim();
      if (line) console.log(`[RTMP/ffmpeg ${streamKey}] ${line}`);
    });
    ff.on('exit', (code, signal) => {
      console.log(`[RTMP/ffmpeg ${streamKey}] exit code=${code} sig=${signal}`);
    });
    return ff;
  }

  _onDonePublish(id, streamPath) {
    this._teardown(streamPath, 'donePublish');
  }

  _teardown(streamPath, reason) {
    const ctx = this.sessions.get(streamPath);
    if (!ctx) return;
    this.sessions.delete(streamPath);
    console.log(`[RTMP] teardown ${streamPath} (${reason})`);

    if (ctx.ffmpeg && !ctx.ffmpeg.killed) {
      try { ctx.ffmpeg.kill('SIGTERM'); } catch (_) {}
    }
    for (const producer of ctx.producers || []) {
      try { producer.close(); } catch (_) {}
    }
    for (const transport of ctx.transports || []) {
      try {
        this.transportManager.transports.delete(transport.id);
        transport.close();
      } catch (_) {}
    }
    if (ctx.channel && ctx.participantId) {
      const room = this.roomManager.getRoom(ctx.channel.arn);
      if (room) room.participants.delete(ctx.participantId);
    }
  }
}

module.exports = RtmpIngestServer;
