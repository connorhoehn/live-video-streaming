'use strict';

// Whisper.cpp backend (local STT).
// Buffers audio in a temp WAV file, periodically runs whisper-cli to transcribe.
// Requires: whisper-cli (from whisper.cpp) on PATH, or WHISPER_BIN env override.

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const log = require('../../log').child({ subsystem: 'stt-whisper' });

const WHISPER_BIN = process.env.WHISPER_BIN || 'whisper-cli';
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'base.en';
const WHISPER_CHUNK_SEC = parseInt(process.env.WHISPER_CHUNK_SEC, 10) || 5;

class WhisperBackend {
  constructor({ sessionId, participantId }) {
    this.sessionId = sessionId;
    this.participantId = participantId;
    this._chunks = [];
    this._timer = null;
    this._onSegment = null;
    this._startSec = 0;
    this._tempDir = null;
  }

  get name() { return 'whisper'; }

  async start({ onSegment }) {
    this._onSegment = onSegment;
    this._tempDir = path.join('/tmp/stt', `${this.sessionId}-${this.participantId || 'main'}`);
    try { fs.mkdirSync(this._tempDir, { recursive: true }); } catch (_) {}
    this._startSec = 0;
    this._scheduleFlush();
    log.info({ sessionId: this.sessionId }, 'whisper backend started');
  }

  // Feed raw 16kHz mono PCM Buffer
  async feedAudio(pcmChunk) {
    if (this._chunks) this._chunks.push(pcmChunk);
  }

  _scheduleFlush() {
    this._timer = setTimeout(() => this._flush(), WHISPER_CHUNK_SEC * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  async _flush() {
    if (!this._chunks || this._chunks.length === 0) {
      this._scheduleFlush();
      return;
    }
    const pcm = Buffer.concat(this._chunks);
    this._chunks = [];
    const startSec = this._startSec;
    this._startSec += WHISPER_CHUNK_SEC;

    const wavPath = path.join(this._tempDir, `chunk_${startSec}.wav`);
    try {
      writeWav(wavPath, pcm);
      const text = await runWhisper(wavPath);
      if (text && this._onSegment) {
        await this._onSegment({
          text: text.trim(),
          startSec,
          endSec: startSec + WHISPER_CHUNK_SEC,
          isFinal: true,
          speakerLabel: this.participantId || null,
        });
      }
    } catch (err) {
      log.warn({ err: err.message, sessionId: this.sessionId }, 'whisper flush failed');
    } finally {
      try { fs.unlinkSync(wavPath); } catch (_) {}
    }
    this._scheduleFlush();
  }

  async stop() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._chunks = null;
    log.info({ sessionId: this.sessionId }, 'whisper backend stopped');
  }
}

function writeWav(filePath, pcmBuf) {
  // 16kHz mono 16-bit PCM
  const sampleRate = 16000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const dataSize = pcmBuf.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(dataSize + 36, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * numChannels * bitsPerSample / 8, 28);
  header.writeUInt16LE(numChannels * bitsPerSample / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  fs.writeFileSync(filePath, Buffer.concat([header, pcmBuf]));
}

function runWhisper(wavPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn(WHISPER_BIN, ['-m', WHISPER_MODEL, '-f', wavPath, '--output-txt', '--no-timestamps', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    proc.stdout.on('data', d => out.push(d));
    proc.on('close', code => {
      if (code !== 0) return reject(new Error(`whisper exited ${code}`));
      resolve(Buffer.concat(out).toString().trim());
    });
    proc.on('error', reject);
  });
}

module.exports = WhisperBackend;
