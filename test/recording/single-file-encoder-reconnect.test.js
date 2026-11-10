/**
 * Single-file (broadcast profile) recording across an encoder reconnect.
 *
 * On a broadcast channel a stream-key WHIP without a participant id is keyed
 * under one fixed participant id, so an encoder (OBS) that drops and
 * reconnects supersedes its old session: the new producers appear and the old
 * ones close. The single-file ffmpeg reads the OLD producers through a
 * PlainTransport; once they close it gets no RTP and only exits when its read
 * times out (~10 s, and SIGTERM is not honoured while it is blocked there).
 *
 * What must hold:
 *   - the rest of the broadcast after the reconnect is recorded: a second
 *     recording starts within about one tick and reads the new producers;
 *   - the first recording is finalized with its own files and ends where its
 *     input went away; the two never overlap and live in separate directories;
 *   - recording.completed fires for each;
 *   - the two are linked: same broadcastId, the second carries
 *     previousRecordingId.
 *
 * It used to lose the rest of the broadcast: the old session counted as
 * running until its ffmpeg timed out, then its finalize held the
 * `recording:<arn>` lock for seconds, the tick's start hit CONFLICT, treated
 * it as non-retryable and dropped the channel from the wanted set.
 *
 * The fake ffmpeg mimics the real one (measured with ffmpeg 8.1 reading an
 * SDP input): it writes its output file, and once its input stops it exits
 * by itself after the read timeout, whether or not it was signalled.
 *
 * Run: node --test test/recording/single-file-encoder-reconnect.test.js
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

// ── fake child_process.spawn (installed before RecordingManager loads) ──
const READ_TIMEOUT_MS = 600;
const recorders = []; // recording ffmpegs, in spawn order
const childProcess = require('child_process');
childProcess.spawn = function fakeSpawn(cmd, args) {
  const proc = new EventEmitter();
  proc.pid = 40000 + recorders.length;
  proc.killed = false;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const isRecorder = cmd === 'ffmpeg' && Array.isArray(args) && args.includes('-protocol_whitelist');
  if (!isRecorder) {
    // thumbnail ffmpeg / ffprobe: "not installed" — both callers tolerate it.
    proc.kill = () => true;
    setImmediate(() => proc.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
    return proc;
  }
  const outFile = args[args.length - 1];
  fs.writeFileSync(outFile, Buffer.alloc(64 * 1024, 7));
  const exit = (code, sig) => {
    if (proc.exitCode != null) return;
    proc.exitCode = code;
    proc.emit('exit', code, sig || null);
  };
  proc.kill = (sig) => {
    proc.killed = true;
    // Blocked in the RTP read: the signal is acted on only when the read
    // returns. With input still flowing that is immediate.
    if (sig === 'SIGKILL') { proc.signalCode = 'SIGKILL'; exit(null, 'SIGKILL'); return true; }
    if (!proc.inputStopped) setTimeout(() => exit(255), 20);
    return true;
  };
  proc.stopInput = () => {
    if (proc.inputStopped) return;
    proc.inputStopped = true;
    setTimeout(() => exit(proc.killed ? 255 : 0), READ_TIMEOUT_MS);
  };
  recorders.push({ proc, outFile, args });
  return proc;
};

const RecordingManager = require('../../src/recording/RecordingManager');

const ARN = 'arn:local:ivs:channel/encoder-reconnect';
const PID = 'whip-publisher';
const TICK_MS = 50;

let outputDir;
let room;            // { participants: Map<pid, { producers: Map }> }
let consumersByProducer;
let persisted;
let webhooks;
let locks;
let mgr;

function codecFor(kind) {
  return kind === 'video'
    ? { mimeType: 'video/VP8', clockRate: 90000, payloadType: 96 }
    : { mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 111 };
}

function router() {
  return {
    id: 'router-1',
    rtpCapabilities: { codecs: [] },
    async createPlainTransport() {
      return {
        id: `plain-${Math.random().toString(36).slice(2, 10)}`,
        async connect() {},
        async consume({ producerId }) {
          const p = findProducer(producerId);
          const c = new EventEmitter();
          c.id = `consumer-${producerId}`;
          c.producerId = producerId;
          c.kind = p ? p.kind : 'video';
          c.closed = false;
          c.rtpParameters = { codecs: [codecFor(c.kind)] };
          c.resume = async () => {};
          c.requestKeyFrame = () => {};
          c.close = () => { c.closed = true; };
          consumersByProducer.set(producerId, c);
          return c;
        },
        close() {},
      };
    },
  };
}

function findProducer(id) {
  for (const part of room.participants.values()) {
    if (part.producers.has(id)) return part.producers.get(id);
  }
  return null;
}

function addProducers(ids) {
  if (!room.participants.has(PID)) room.participants.set(PID, { producers: new Map() });
  const part = room.participants.get(PID);
  for (const [id, kind] of ids) part.producers.set(id, { id, kind });
}

// What a producer close does: the WHIP observer removes it from the room
// synchronously; mediasoup tells the recording's consumer a moment later
// (`producerclose`), and that consumer's RTP stops.
function closeProducers(ids) {
  const part = room.participants.get(PID);
  for (const id of ids) {
    if (part) part.producers.delete(id);
    if (part && part.producers.size === 0) room.participants.delete(PID);
  }
  setTimeout(() => {
    for (const id of ids) {
      const c = consumersByProducer.get(id);
      if (c && !c.closed) { c.closed = true; c.emit('producerclose'); }
    }
    // An ffmpeg whose every input went quiet starts its read timeout.
    for (const r of recorders) {
      const inputs = (r.consumerIds || []).map((id) => consumersByProducer.get(id));
      if (inputs.length > 0 && inputs.every((c) => c && c.closed)) r.proc.stopInput();
    }
  }, 5);
}

function makeManager({ slowUploadMs = 300 } = {}) {
  const m = new RecordingManager({
    router: router(),
    transportManager: {
      transports: new Map(),
      getProducer: (id) => (findProducer(id) ? { id, closed: false } : null),
      getTransportForProducer: () => null,
    },
    channelStore: {
      get: async (arn) => ({
        arn,
        recordingConfiguration: { enabled: true, destination: 'local', recordingProfile: 'broadcast' },
      }),
    },
    roomManager: { getRoom: (arn) => (arn === ARN ? room : null) },
    meshPipeManager: null,
    webhookDispatcher: {
      emit: async (arn, type, payload) => { webhooks.push({ arn, type, payload }); },
    },
    coordination: {
      lock: {
        isAvailable: () => true,
        async tryAcquire(lockId) {
          if (locks.has(lockId)) return null;
          const h = { lockId };
          locks.set(lockId, h);
          return h;
        },
        async release(h) { if (locks.get(h.lockId) === h) locks.delete(h.lockId); },
      },
    },
    uploadRetry: null,
    recordingRepair: null,
    streamEventsHub: null,
    outputDir,
  });
  // Storage that takes a while, like S3: the old recording's finalize is
  // still running when the replacement producers want recording.
  m._backendFor = () => ({
    async putFile(key, localPath) {
      await new Promise((r) => setTimeout(r, slowUploadMs));
      return { url: `https://storage.example/${key}`, size: fs.statSync(localPath).size };
    },
  });
  const persist = m._persistRecord.bind(m);
  m._persistRecord = async (arn, rec) => { persisted.push(JSON.parse(JSON.stringify(rec))); return persist(arn, rec); };
  return m;
}

// Tie each recorder to the producers its session consumes, so closing a
// producer stops the right ffmpeg's input.
function bindRecorders() {
  for (const r of recorders) {
    if (r.consumerIds) continue;
    for (const s of mgr.activeRecordings.values()) {
      if (s.ffmpegProc === r.proc) r.consumerIds = (s.consumers || []).map((c) => c.producerId);
    }
  }
}

async function waitFor(pred, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    bindRecorders();
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// What the WHIP handler does after registering producers.
function whipRecordingKick() {
  mgr.requestChannel(ARN);
  mgr.startRecording(ARN).catch(() => {});
}

beforeEach(() => {
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'encoder-reconnect-'));
  room = { participants: new Map() };
  consumersByProducer = new Map();
  persisted = [];
  webhooks = [];
  locks = new Map();
  recorders.length = 0;
  delete process.env.RECORDING_RECONNECT_WINDOW_SECONDS;
});

afterEach(async () => {
  if (mgr) {
    room.participants.clear();
    await mgr.stopAll();
    mgr = null;
  }
  delete process.env.RECORDING_RECONNECT_WINDOW_SECONDS;
  fs.rmSync(outputDir, { recursive: true, force: true });
});

function assertTwoLinkedRecordings({ first, second }) {
  assert.notStrictEqual(first.recordingId, second.recordingId);
  assert.notStrictEqual(first.path, second.path, 'separate recording directories');
  for (const rec of [first, second]) {
    assert.strictEqual(rec.segments.length, 1, `${rec.recordingId} has its file`);
    assert.ok(rec.segments[0].key.endsWith(`/${rec.recordingId}/recording_00000.mp4`), rec.segments[0].key);
    assert.ok(fs.existsSync(path.join(rec.path, 'recording_00000.mp4')));
    assert.ok(Date.parse(rec.endedAt) >= Date.parse(rec.startedAt));
  }
  assert.ok(Date.parse(first.endedAt) <= Date.parse(second.startedAt),
    `no overlap: first ends ${first.endedAt}, second starts ${second.startedAt}`);
  const completed = webhooks.filter((w) => w.type === 'recording.completed').map((w) => w.payload.recordingId);
  assert.ok(completed.includes(first.recordingId), 'recording.completed for the first');
  assert.ok(completed.includes(second.recordingId), 'recording.completed for the second');
}

describe('single-file recording, encoder reconnect that supersedes the old session', () => {
  it('records the rest of the broadcast in a second recording, linked to the first', async () => {
    mgr = makeManager();
    mgr.startTickLoop(TICK_MS);

    addProducers([['v1', 'video'], ['a1', 'audio']]);
    whipRecordingKick();
    await waitFor(() => mgr.activeRecordings.size === 1 && recorders.length === 1, 2000, 'first recording');
    const first = mgr.activeRecordings.get(ARN);
    assert.deepStrictEqual(first.consumers.map((c) => c.producerId).sort(), ['a1', 'v1']);
    await new Promise((r) => setTimeout(r, 200));

    // Encoder reconnects: new WHIP registers new producers, then supersedes
    // the old transport (old producers close), then kicks recording.
    addProducers([['v2', 'video'], ['a2', 'audio']]);
    const reconnectAt = Date.now();
    closeProducers(['v1', 'a1']);
    whipRecordingKick();

    await waitFor(() => {
      const s = mgr.activeRecordings.get(ARN);
      return s && s !== first && !s._stopping;
    }, 3000, 'second recording');
    const second = mgr.activeRecordings.get(ARN);
    assert.deepStrictEqual(second.consumers.map((c) => c.producerId).sort(), ['a2', 'v2'],
      'the second recording reads the new producers');
    assert.ok(second.startedAt.getTime() - reconnectAt < 4 * TICK_MS + 250,
      `second started ${second.startedAt.getTime() - reconnectAt} ms after the reconnect`);

    await waitFor(() => persisted.some((r) => r.recordingId === first.recordingId), 5000, 'first persisted');
    const rec1 = persisted.find((r) => r.recordingId === first.recordingId);
    assert.ok(Date.parse(rec1.endedAt) - reconnectAt < 4 * TICK_MS + 250,
      'the first recording ends where its input went away, not when its ffmpeg timed out');

    // The broadcast ends.
    closeProducers(['v2', 'a2']);
    await waitFor(() => persisted.some((r) => r.recordingId === second.recordingId), 5000, 'second persisted');
    const rec2 = persisted.find((r) => r.recordingId === second.recordingId);

    assertTwoLinkedRecordings({ first: rec1, second: rec2 });
    assert.strictEqual(rec1.broadcastId, rec1.recordingId);
    assert.strictEqual(rec2.broadcastId, rec1.recordingId);
    assert.strictEqual(rec2.previousRecordingId, rec1.recordingId);
    assert.strictEqual(rec1.previousRecordingId, undefined);
    assert.strictEqual(mgr.activeRecordings.size, 0);
  });
});

describe('single-file recording, old session gone before the encoder returns', () => {
  async function dropThenReturn() {
    mgr = makeManager();
    mgr.startTickLoop(TICK_MS);
    addProducers([['v1', 'video'], ['a1', 'audio']]);
    whipRecordingKick();
    await waitFor(() => mgr.activeRecordings.size === 1 && recorders.length === 1, 2000, 'first recording');
    const first = mgr.activeRecordings.get(ARN);
    await new Promise((r) => setTimeout(r, 150));

    // The old transport dies first; the tick finalizes (slow: ffmpeg is
    // blocked, uploads take time) and holds recording:<arn> meanwhile.
    closeProducers(['v1', 'a1']);
    await waitFor(() => first._stopping, 2000, 'first finalizing');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(locks.has(`recording:${ARN}`), 'the finalize holds the channel lock');

    // The encoder comes back while that finalize is still running.
    addProducers([['v2', 'video'], ['a2', 'audio']]);
    whipRecordingKick();
    await waitFor(() => {
      const s = mgr.activeRecordings.get(ARN);
      return s && s !== first && !s._stopping;
    }, 3000, 'second recording');
    const second = mgr.activeRecordings.get(ARN);

    await waitFor(() => persisted.some((r) => r.recordingId === first.recordingId), 5000, 'first persisted');
    closeProducers(['v2', 'a2']);
    await waitFor(() => persisted.some((r) => r.recordingId === second.recordingId), 5000, 'second persisted');
    return {
      rec1: persisted.find((r) => r.recordingId === first.recordingId),
      rec2: persisted.find((r) => r.recordingId === second.recordingId),
    };
  }

  it('starts a second recording while the first is still finalizing (no reconnect window: not linked)', async () => {
    const { rec1, rec2 } = await dropThenReturn();
    assertTwoLinkedRecordings({ first: rec1, second: rec2 });
    assert.strictEqual(rec1.broadcastId, rec1.recordingId);
    assert.strictEqual(rec2.broadcastId, rec2.recordingId, 'a new broadcast');
    assert.strictEqual(rec2.previousRecordingId, undefined);
  });

  it('links the two when the encoder returns within RECORDING_RECONNECT_WINDOW_SECONDS', async () => {
    process.env.RECORDING_RECONNECT_WINDOW_SECONDS = '30';
    const { rec1, rec2 } = await dropThenReturn();
    assertTwoLinkedRecordings({ first: rec1, second: rec2 });
    assert.strictEqual(rec2.broadcastId, rec1.recordingId);
    assert.strictEqual(rec2.previousRecordingId, rec1.recordingId);
  });
});

describe('single-file input check', () => {
  it('a recording whose producers are all present is running; one whose producers all closed is not', async () => {
    mgr = makeManager({ slowUploadMs: 0 });
    addProducers([['v1', 'video'], ['a1', 'audio']]);
    const s = await mgr.startRecording(ARN);
    bindRecorders();
    assert.strictEqual(mgr.isRunning(ARN), true);
    // Only one of the two closed: still recording the other.
    closeProducers(['a1']);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(mgr.isRunning(ARN), true);
    // Both gone, replacement present: not running, so a start replaces it.
    addProducers([['v2', 'video']]);
    closeProducers(['v1']);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(mgr.isRunning(ARN), false);
    const s2 = await mgr.startRecording(ARN);
    assert.notStrictEqual(s2, s);
    assert.strictEqual(s._stopping, true, 'the old recording is being finalized');
    assert.deepStrictEqual(s2.consumers.map((c) => c.producerId), ['v2']);
  });
});
