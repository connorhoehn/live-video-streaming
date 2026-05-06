'use strict';

// Server-side STT worker (hub#1192).
// Creates a per-session (or per-participant for hangouts) STT pipeline:
//   1. Create mediasoup PlainTransport to receive RTP audio from a consumer
//   2. Feed PCM audio to the selected STT backend
//   3. POST finalized segments to the captions endpoint
//
// Backend selected via STT_BACKEND=none|whisper|vosk|aws-transcribe (default: none).
// Per-participant diarization for hangouts: one worker instance per producer.

const { createBackend } = require('../services/sttBackends');
const log = require('../log').child({ subsystem: 'stt-worker' });

const STT_BACKEND = process.env.STT_BACKEND || 'none';
const CAPTIONS_INTERNAL_URL = process.env.CAPTIONS_INTERNAL_URL || `http://localhost:${process.env.PORT || 3001}`;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'admin';

// Active worker instances: key -> SttInstance
const instances = new Map();

class SttInstance {
  constructor({ sessionId, participantId, channelArn, router, transportManager }) {
    this.sessionId = sessionId;
    this.participantId = participantId;
    this.channelArn = channelArn;
    this.router = router;
    this.transportManager = transportManager;
    this._backend = null;
    this._plainTransport = null;
    this._consumer = null;
    this._active = false;
  }

  get key() {
    return `${this.sessionId}:${this.participantId || 'main'}`;
  }

  async start() {
    if (this._active) return;
    this._active = true;

    this._backend = createBackend(STT_BACKEND, {
      sessionId: this.sessionId,
      participantId: this.participantId,
    });

    if (STT_BACKEND === 'none') {
      log.debug({ sessionId: this.sessionId }, 'STT backend is none — no-op');
      return;
    }

    await this._backend.start({
      onSegment: async (segment) => {
        await this._postCaption(segment).catch(err =>
          log.warn({ err: err.message, sessionId: this.sessionId }, 'caption post failed')
        );
      },
    });

    // Wire up mediasoup RTP consumer if router is available
    if (this.router && this.participantId) {
      await this._createRtpConsumer().catch(err =>
        log.warn({ err: err.message }, 'RTP consumer setup failed, STT running without audio feed')
      );
    }

    log.info({ sessionId: this.sessionId, participantId: this.participantId, backend: STT_BACKEND }, 'STT instance started');
  }

  async _createRtpConsumer() {
    if (!this.router || typeof this.router.createPlainTransport !== 'function') return;

    this._plainTransport = await this.router.createPlainTransport({
      listenIp: '127.0.0.1',
      rtcpMux: true,
      comedia: false,
    });

    // The actual audio producer wiring happens when the producer is known.
    // This is a placeholder for the full RTP→PCM pipeline.
    // In production: create consumer on plain transport, pipe to ffmpeg -f rtp
    // with opus decode, feed 16kHz PCM chunks to backend.
    log.debug({ sessionId: this.sessionId }, 'plain transport created for STT (RTP wiring pending)');
  }

  async _postCaption(segment) {
    const { makeHttpRequest } = require('../utils/http');
    await makeHttpRequest({
      method: 'POST',
      url: `${CAPTIONS_INTERNAL_URL}/api/sessions/${this.sessionId}/captions`,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${ADMIN_TOKEN}`,
      },
      body: JSON.stringify(segment),
    });
  }

  async stop() {
    this._active = false;
    if (this._backend) {
      await this._backend.stop().catch(() => {});
      this._backend = null;
    }
    if (this._plainTransport) {
      try { this._plainTransport.close(); } catch (_) {}
      this._plainTransport = null;
    }
    log.info({ sessionId: this.sessionId, participantId: this.participantId }, 'STT instance stopped');
  }
}

// Start STT for a session (one or more participants)
async function startSession({ sessionId, participantIds, channelArn, router, transportManager }) {
  const ids = participantIds && participantIds.length > 0 ? participantIds : [null];
  for (const participantId of ids) {
    const inst = new SttInstance({ sessionId, participantId, channelArn, router, transportManager });
    if (!instances.has(inst.key)) {
      instances.set(inst.key, inst);
      await inst.start();
    }
  }
}

// Stop all STT instances for a session
async function stopSession(sessionId) {
  for (const [key, inst] of instances.entries()) {
    if (inst.sessionId === sessionId) {
      await inst.stop();
      instances.delete(key);
    }
  }
}

// Feed PCM audio to a specific instance (called from RTP handler)
async function feedAudio(sessionId, participantId, pcmChunk) {
  const key = `${sessionId}:${participantId || 'main'}`;
  const inst = instances.get(key);
  if (inst && inst._backend && typeof inst._backend.feedAudio === 'function') {
    await inst._backend.feedAudio(pcmChunk).catch(() => {});
  }
}

module.exports = { SttInstance, startSession, stopSession, feedAudio };
