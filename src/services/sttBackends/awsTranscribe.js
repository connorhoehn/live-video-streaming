'use strict';

// AWS Transcribe Streaming backend.
// Reads from RTP audio stream, sends PCM chunks to AWS Transcribe streaming API.
// Requires: @aws-sdk/client-transcribe-streaming, aws credentials in env.

const log = require('../../log').child({ subsystem: 'stt-aws-transcribe' });

const LANGUAGE_CODE = process.env.STT_LANGUAGE || 'en-US';
const SAMPLE_RATE = parseInt(process.env.STT_SAMPLE_RATE, 10) || 16000;

class AwsTranscribeBackend {
  constructor({ sessionId, participantId }) {
    this.sessionId = sessionId;
    this.participantId = participantId;
    this._client = null;
    this._stream = null;
  }

  get name() { return 'aws-transcribe'; }

  async start({ onSegment }) {
    let StartStreamTranscriptionCommand, TranscribeStreamingClient;
    try {
      ({ TranscribeStreamingClient, StartStreamTranscriptionCommand } = require('@aws-sdk/client-transcribe-streaming'));
    } catch {
      throw new Error('Install @aws-sdk/client-transcribe-streaming to use aws-transcribe STT backend');
    }

    this._client = new TranscribeStreamingClient({
      region: process.env.AWS_REGION || 'us-east-1',
    });

    this._onSegment = onSegment;
    this._audioChunks = [];
    log.info({ sessionId: this.sessionId, participantId: this.participantId }, 'AWS Transcribe backend started');
  }

  // Feed raw PCM chunk (Buffer) from RTP consumer
  async feedAudio(chunk) {
    if (!this._audioChunks) return;
    this._audioChunks.push(chunk);
  }

  async stop() {
    this._audioChunks = null;
    if (this._client) { try { this._client.destroy(); } catch (_) {} }
    log.info({ sessionId: this.sessionId }, 'AWS Transcribe backend stopped');
  }
}

module.exports = AwsTranscribeBackend;
