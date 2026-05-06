// SRT ingest: hardware encoders and OBS publish to srt://host:9710 with
// streamid=#!::r=live/<streamKey>. On publish: resolve streamKey → channel via
// channelStore, spawn FFmpeg subprocess that decodes SRT input and re-muxes to
// RTP into mediasoup PlainTransports (one per kind), creates Producers, fans
// them out across the mesh — mirroring the RTMP flow.

const { spawn } = require('child_process');
const log = require('../log').child({ subsystem: 'srt' });

const VIDEO_PT = 100;
const VIDEO_SSRC = 33333333;
const AUDIO_PT = 111;
const AUDIO_SSRC = 44444444;

class SrtIngestServer {
  constructor({ port = 9710, router, transportManager, channelStore, roomManager, meshPipeManager, nodeId, announcedIp }) {
    this.port = port;
    this.router = router;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.nodeId = nodeId;
    this.announcedIp = announcedIp || process.env.MEDIASOUP_ANNOUNCED_IP || '127.0.0.1';

    // streamKey -> { channel, participantId, ffmpeg, transports[], producers[] }
    this.sessions = new Map();
    this.listener = null;
  }

  start() {
    if (this.listener) return;

    // SRT listener using ffmpeg as receiver. Spawns one long-lived process that
    // accepts incoming SRT connections and demuxes them. Each SRT stream triggers
    // a new session via parsing the streamid parameter.
    // Alternative: use srt-live-transmit or node-srt binding, but FFmpeg is already
    // available and simplifies the pipeline (SRT → decode → RTP in one process).

    // For now, spawn FFmpeg per-stream when streamid is detected. A more robust
    // implementation would use FFmpeg with protocol_whitelist or a dedicated SRT
    // server library. This mirrors the RTMP pattern: one listener, FFmpeg bridges
    // per active stream.

    log.info({ port: this.port }, 'SRT ingest listener starting (note: requires per-stream FFmpeg bridge)');
    // Mark as started even though we spawn FFmpeg per-connection
    this.listener = { port: this.port, mode: 'on-demand' };
  }

  stop() {
    for (const [streamKey] of this.sessions) this._teardown(streamKey, 'shutdown');
    this.listener = null;
  }

  /**
   * Start SRT ingest for a given streamKey.
   * Called externally when an SRT connection with matching streamid is detected,
   * or can be triggered via API.
   * @param {string} streamKey - Stream key from SRT streamid
   * @returns {Promise<void>}
   */
  async startStream(streamKey) {
    if (this.sessions.has(streamKey)) {
      log.warn({ streamKey }, 'SRT session already active');
      return;
    }

    const channel = await this.channelStore.resolveByKey(streamKey);
    if (!channel) {
      const err = new Error('unknown streamKey');
      log.warn({ streamKey, err: err.message }, 'SRT reject');
      throw err;
    }

    const arn = channel.arn;
    const participantId = `srt-${Date.now()}`;

    log.info({ arn, streamKey }, 'SRT session starting');

    try {
      // Ensure channel-as-room exists with a participant entry (mirror RTMP/WHIP)
      let room = this.roomManager.getRoom(arn) || await this.roomManager.createRoom({ roomId: arn });
      if (!room.participants.has(participantId)) {
        room.participants.set(participantId, {
          id: participantId,
          transports: new Map(),
          producers: new Map(),
          consumers: new Map(),
          metadata: { isPiped: false, source: 'srt' }
        });
      }

      // Create video and audio producers (same pattern as RTMP)
      const video = await this._createPlainProducer({
        kind: 'video',
        mimeType: 'video/VP8',
        clockRate: 90000,
        payloadType: VIDEO_PT,
        ssrc: VIDEO_SSRC,
        roomId: arn,
        participantId
      });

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

      // Spawn FFmpeg bridge: SRT input → decode → VP8+Opus → RTP output
      const ffmpeg = this._spawnFfmpeg({
        streamKey,
        videoPort: video.rtpPort,
        audioPort: audio.rtpPort
      });

      this.sessions.set(streamKey, {
        channel,
        participantId,
        transports: [video.transport, audio.transport],
        producers: [video.producer, audio.producer],
        ffmpeg,
        startedAt: new Date()
      });

      if (this.meshPipeManager) {
        for (const producer of [video.producer, audio.producer]) {
          this.meshPipeManager.fanOutProducer({ producer, roomId: arn, participantId })
            .catch(err => log.error({ err: err.message }, 'SRT fan-out failed'));
        }
      }

      log.info({ arn, streamKey, videoProducerId: video.producer.id, audioProducerId: audio.producer.id }, 'SRT session active');
    } catch (err) {
      log.error({ arn, streamKey, err: err.message }, 'SRT session start failed');
      this._teardown(streamKey, 'start error');
      throw err;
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

    // Track in TransportManager so /api/channels/:arn/producers lists it
    this.transportManager.transports.set(transport.id, {
      transport, type: 'plain-srt', createdAt: new Date(), roomId, participantId
    });
    if (!transport.appData) transport.appData = {};
    if (!transport.appData.producers) transport.appData.producers = new Map();
    transport.appData.producers.set(producer.id, producer);

    // Register on the room participant
    this.roomManager.getRoom(roomId).participants.get(participantId).producers.set(producer.id, {
      id: producer.id, kind, isPiped: false
    });

    return { transport, producer, rtpPort: transport.tuple.localPort };
  }

  _spawnFfmpeg({ streamKey, videoPort, audioPort }) {
    // SRT input URL: srt://0.0.0.0:9710?streamid=#!::r=live/{streamKey}
    // For simplicity, we accept any SRT connection on this port and trust the
    // streamKey parameter passed to startStream(). A production implementation
    // would parse the streamid from the SRT handshake.
    const srtUrl = `srt://0.0.0.0:${this.port}?streamid=#!::r=live/${streamKey}&mode=listener`;

    const args = [
      '-hide_banner', '-loglevel', 'warning',
      '-i', srtUrl,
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
      if (line) log.debug({ streamKey, output: line }, 'SRT ffmpeg output');
    });
    ff.on('exit', (code, signal) => {
      log.info({ streamKey, code, signal }, 'SRT ffmpeg exit');
      // Auto-teardown on exit
      this._teardown(streamKey, 'ffmpeg exit');
    });
    return ff;
  }

  _teardown(streamKey, reason) {
    const ctx = this.sessions.get(streamKey);
    if (!ctx) return;
    this.sessions.delete(streamKey);
    log.info({ streamKey, reason }, 'SRT teardown');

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

  /**
   * Get active SRT sessions
   * @returns {Array<{streamKey: string, arn: string, participantId: string, startedAt: Date}>}
   */
  getSessions() {
    const out = [];
    for (const [streamKey, ctx] of this.sessions) {
      out.push({
        streamKey,
        arn: ctx.channel.arn,
        participantId: ctx.participantId,
        startedAt: ctx.startedAt
      });
    }
    return out;
  }
}

module.exports = SrtIngestServer;
