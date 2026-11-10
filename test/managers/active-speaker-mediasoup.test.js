/**
 * Active speaker + audio levels against a REAL mediasoup worker.
 *
 * Audio is injected as RTP through a DirectTransport producer
 * (producer.send()), each packet carrying the RFC 6464 ssrc-audio-level
 * header extension — the same extension a browser's WHIP publish sends. So
 * the path RTP packet → mediasoup AudioLevelObserver / ActiveSpeakerObserver
 * → ActiveSpeakerManager → frame is exercised end to end inside the worker.
 * What is NOT exercised: a browser actually producing the extension, ICE /
 * DTLS / SRTP, and the stage WebSocket hop (see stage-ws-active-speaker.test.js).
 *
 * Also proves, with real workers:
 *   - two rooms on ONE shared router get their own observer pair and never
 *     see each other's producers;
 *   - observers follow producer add / pause / close, and no observer is left
 *     on the router after many room create/destroy cycles;
 *   - router close (worker death) drops the room and a new router gets a
 *     fresh pair;
 *   - the audio-level extension survives a PipeTransport hop (how
 *     MeshPipeManager moves producers between pods) — design question 2;
 *   - the WHIP answer for a Chrome offer negotiates ssrc-audio-level, and
 *     TransportManager.createProducer feeds the manager — design question 3.
 *
 * Skips (does not fail) when the mediasoup worker binary cannot be spawned.
 *
 * Run: node --test test/managers/active-speaker-mediasoup.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, before, after } = require('node:test');

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';
process.env.REAPER_TICK_INTERVAL_MS = '30000';

const mediasoup = require('mediasoup');
const { Registry } = require('@connorhoehn/event-catalog');
const { declarations } = require('../../src/event-declarations');
const {
  ActiveSpeakerManager, readActiveSpeakerConfig, dbovToLevel,
} = require('../../src/managers/ActiveSpeakerManager');
const TransportManager = require('../../src/managers/TransportManager');
const { parseOffer, buildAnswer } = require('../../src/whip/sdpUtils');
const { loadRouterMediaCodecs } = require('../whip/routerMediaCodecs');
const OFFERS = require('../whip/syntheticOffers');

const AUDIO_LEVEL_URI = 'urn:ietf:params:rtp-hdrext:ssrc-audio-level';
const EXT_ID = 1;

let worker = null;
let worker2 = null;
let skipReason = null;
const registry = new Registry();
for (const d of declarations) registry.declare(d);

before(async () => {
  try {
    worker = await mediasoup.createWorker({ logLevel: 'error', rtcMinPort: 47000, rtcMaxPort: 47999 });
    worker2 = await mediasoup.createWorker({ logLevel: 'error', rtcMinPort: 48000, rtcMaxPort: 48999 });
  } catch (err) {
    skipReason = `mediasoup worker unavailable: ${err.message}`;
  }
});

after(async () => {
  if (worker) worker.close();
  if (worker2) worker2.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function newRouter(w = worker) {
  return w.createRouter({ mediaCodecs: loadRouterMediaCodecs() });
}

/** One Opus RTP packet with a one-byte-header ssrc-audio-level extension. */
function rtpPacket({ seq, ts, ssrc, level }) {
  const hdr = Buffer.alloc(12);
  hdr[0] = 0x90; // V=2, X=1
  hdr[1] = 111;
  hdr.writeUInt16BE(seq & 0xffff, 2);
  hdr.writeUInt32BE(ts >>> 0, 4);
  hdr.writeUInt32BE(ssrc >>> 0, 8);
  const ext = Buffer.alloc(8);
  ext.writeUInt16BE(0xbede, 0);
  ext.writeUInt16BE(1, 2); // one 32-bit word
  ext[4] = (EXT_ID << 4) | 0; // id, len-1 = 0
  ext[5] = 0x80 | (level & 0x7f); // V bit + level (= -dBov)
  return Buffer.concat([hdr, ext, Buffer.alloc(20, 0xf8)]);
}

// Every sender, so a failing test cannot leave a packet timer holding the
// event loop open.
const senders = new Set();
after(() => { for (const s of senders) s.stop(); });

let nextSsrc = 1000;
async function directAudioProducer(router, appData = {}) {
  const transport = await router.createDirectTransport();
  const ssrc = nextSsrc++;
  const producer = await transport.produce({
    kind: 'audio',
    rtpParameters: {
      mid: '0',
      codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
      headerExtensions: [{ uri: AUDIO_LEVEL_URI, id: EXT_ID }],
      encodings: [{ ssrc }],
    },
    appData,
  });
  let seq = 1;
  let ts = 0;
  let level = 127;
  let timer = null;
  const sender = {
    transport,
    producer,
    /** Start sending 20 ms packets at -dBov `lvl` (0 loud .. 127 silent). */
    speak(lvl) {
      level = lvl;
      if (!timer) {
        timer = setInterval(() => {
          if (producer.closed) return;
          producer.send(rtpPacket({ seq: seq++, ts: (ts += 960), ssrc, level }));
        }, 20);
      }
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    close() { this.stop(); transport.close(); },
  };
  senders.add(sender);
  return sender;
}

function collector() {
  const frames = [];
  const sink = (arn, type, data) => frames.push({ arn, type, data: JSON.parse(JSON.stringify(data)) });
  return { frames, sink };
}

function validateFrame(f) {
  const name = f.type === 'audio.level' ? 'sfu.audio.level' : 'sfu.active-speaker.changed';
  const result = registry.validate(name, { channelArn: f.arn, ...f.data });
  assert.ok(result.valid, `${f.type} frame fails its declaration: ${JSON.stringify(result.errors)} ${JSON.stringify(f)}`);
}

const FAST = {
  enabled: true, audioLevelIntervalMs: 350, audioLevelThresholdDbov: -60,
  audioLevelMaxEntries: 10, activeSpeakerIntervalMs: 100,
};

describe('ActiveSpeakerManager on a real mediasoup router', () => {
  it('two rooms on one shared router report only their own producers', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const router = await newRouter();
    const { frames, sink } = collector();
    const mgr = new ActiveSpeakerManager({ config: FAST, sink });

    const a = await directAudioProducer(router);
    const b = await directAudioProducer(router);
    assert.ok(await mgr.addProducer({ roomId: 'arn:room-a', router, producer: a.producer, participantId: 'alice', userId: 'user-alice' }));
    assert.ok(await mgr.addProducer({ roomId: 'arn:room-b', router, producer: b.producer, participantId: 'bob' }));
    assert.strictEqual(mgr.roomCount(), 2);
    assert.strictEqual((await router.dump()).rtpObserverIds.length, 4, 'one level + one speaker observer per room');

    a.speak(20);
    b.speak(35);
    await sleep(1200);

    for (const f of frames) validateFrame(f);
    const levelsA = frames.filter((f) => f.arn === 'arn:room-a' && f.type === 'audio.level' && f.data.levels.length);
    const levelsB = frames.filter((f) => f.arn === 'arn:room-b' && f.type === 'audio.level' && f.data.levels.length);
    assert.ok(levelsA.length > 0 && levelsB.length > 0, `both rooms report levels: ${JSON.stringify(frames)}`);
    for (const f of levelsA) {
      assert.deepStrictEqual(f.data.levels.map((l) => l.participantId), ['alice']);
      assert.strictEqual(f.data.levels[0].volume, -20);
      assert.strictEqual(f.data.levels[0].level, dbovToLevel(-20));
    }
    for (const f of levelsB) {
      assert.deepStrictEqual(f.data.levels.map((l) => l.participantId), ['bob']);
      assert.strictEqual(f.data.levels[0].volume, -35);
    }
    const domA = frames.filter((f) => f.arn === 'arn:room-a' && f.type === 'active-speaker.changed');
    const domB = frames.filter((f) => f.arn === 'arn:room-b' && f.type === 'active-speaker.changed');
    assert.deepStrictEqual(domA.map((f) => f.data), [{ participantId: 'alice', producerId: a.producer.id, userId: 'user-alice' }]);
    assert.deepStrictEqual(domB.map((f) => f.data), [{ participantId: 'bob', producerId: b.producer.id }]);
    assert.deepStrictEqual(mgr.getDominantSpeaker('arn:room-a'), domA[0].data);

    a.close();
    b.close();
    await sleep(50);
    assert.strictEqual(mgr.roomCount(), 0);
    assert.strictEqual((await router.dump()).rtpObserverIds.length, 0, 'observers closed with the last producer');
    router.close();
  });

  it('levels are rate-bounded, loudest first, and silence is one empty frame', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const router = await newRouter();
    const { frames, sink } = collector();
    const mgr = new ActiveSpeakerManager({ config: FAST, sink });
    const arn = 'arn:rate';
    const p = [];
    for (let i = 0; i < 3; i++) {
      p.push(await directAudioProducer(router));
      await mgr.addProducer({ roomId: arn, router, producer: p[i].producer, participantId: `p${i}` });
    }
    p[0].speak(40);
    p[1].speak(15);
    p[2].speak(90); // below the -60 dBov threshold: never reported
    // Real speech varies; a constant level would (correctly) be sent once
    // and then deduplicated, so wobble the loudest speaker.
    let loud = false;
    const wobble = setInterval(() => { loud = !loud; p[1].speak(loud ? 12 : 18); }, 120);
    const start = Date.now();
    await sleep(2000);
    clearInterval(wobble);
    const elapsed = Date.now() - start;
    const levelFrames = frames.filter((f) => f.type === 'audio.level');
    assert.ok(levelFrames.length >= 3, `expected steady level frames, got ${levelFrames.length}`);
    assert.ok(levelFrames.length <= Math.ceil(elapsed / 350) + 1,
      `${levelFrames.length} level frames in ${elapsed} ms exceeds one per 350 ms interval`);
    for (const f of levelFrames) {
      validateFrame(f);
      assert.deepStrictEqual(f.data.levels.map((l) => l.participantId), ['p1', 'p0']);
    }

    for (const x of p) x.stop();
    await sleep(1200);
    const after = frames.filter((f) => f.type === 'audio.level');
    const empties = after.filter((f) => f.data.levels.length === 0);
    assert.strictEqual(empties.length, 1, `exactly one "nobody speaking" frame: ${JSON.stringify(after.slice(-4))}`);
    assert.strictEqual(after[after.length - 1].data.levels.length, 0);

    for (const x of p) x.close();
    await sleep(50);
    assert.strictEqual(mgr.roomCount(), 0);
    router.close();
  });

  it('a paused (muted) producer is not reported as speaking or dominant', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const router = await newRouter();
    const { frames, sink } = collector();
    const mgr = new ActiveSpeakerManager({ config: FAST, sink });
    const arn = 'arn:mute';
    const a = await directAudioProducer(router);
    await mgr.addProducer({ roomId: arn, router, producer: a.producer, participantId: 'alice' });
    a.speak(10);
    await sleep(800);
    assert.strictEqual(mgr.getDominantSpeaker(arn).participantId, 'alice');

    await a.producer.pause();
    await sleep(100);
    const mark = frames.length;
    assert.strictEqual(mgr.getDominantSpeaker(arn), null);
    await sleep(900);
    const whilePaused = frames.slice(mark);
    for (const f of whilePaused) {
      if (f.type === 'audio.level') assert.deepStrictEqual(f.data.levels, [], 'muted producer leaked into levels');
    }
    const nulls = frames.filter((f) => f.type === 'active-speaker.changed' && f.data.participantId === null);
    assert.strictEqual(nulls.length, 1, 'muting the dominant speaker reports "nobody dominant" once');

    await a.producer.resume();
    await sleep(800);
    assert.strictEqual(mgr.getDominantSpeaker(arn).participantId, 'alice', 'resume restores the dominant speaker');
    const levelsAfter = frames.filter((f) => f.type === 'audio.level').pop();
    assert.deepStrictEqual(levelsAfter.data.levels.map((l) => l.participantId), ['alice']);
    a.close();
    router.close();
  });

  it('screen-share audio and video producers are never observed', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const router = await newRouter();
    const mgr = new ActiveSpeakerManager({ config: FAST, sink: () => {} });
    const s = await directAudioProducer(router);
    assert.strictEqual(await mgr.addProducer({ roomId: 'arn:s', router, producer: s.producer, participantId: 'alice:screen' }), false);
    assert.strictEqual(await mgr.addProducer({ roomId: 'arn:s', router, producer: { kind: 'video', id: 'v' }, participantId: 'alice' }), false);
    assert.strictEqual(mgr.roomCount(), 0);
    assert.strictEqual((await router.dump()).rtpObserverIds.length, 0);
    s.close();
    router.close();
  });

  it('is inert without a sink or when disabled', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const router = await newRouter();
    const a = await directAudioProducer(router);
    const noSink = new ActiveSpeakerManager({ config: FAST });
    const off = new ActiveSpeakerManager({ config: { ...FAST, enabled: false }, sink: () => {} });
    assert.strictEqual(await noSink.addProducer({ roomId: 'arn:x', router, producer: a.producer, participantId: 'a' }), false);
    assert.strictEqual(await off.addProducer({ roomId: 'arn:x', router, producer: a.producer, participantId: 'a' }), false);
    assert.strictEqual((await router.dump()).rtpObserverIds.length, 0);
    a.close();
    router.close();
  });

  it('no observer or room state leaks over many room create/destroy cycles', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const router = await newRouter();
    const mgr = new ActiveSpeakerManager({ config: FAST, sink: () => {} });
    for (let cycle = 0; cycle < 40; cycle++) {
      const arn = `arn:cycle-${cycle % 5}`;
      const x = await directAudioProducer(router);
      const y = await directAudioProducer(router);
      // Concurrent adds race the lazy observer creation.
      const [ok1, ok2] = await Promise.all([
        mgr.addProducer({ roomId: arn, router, producer: x.producer, participantId: 'x' }),
        mgr.addProducer({ roomId: arn, router, producer: y.producer, participantId: 'y' }),
      ]);
      assert.ok(ok1 && ok2);
      assert.strictEqual((await router.dump()).rtpObserverIds.length, 2, `cycle ${cycle}: one pair for the room`);
      if (cycle % 2) { x.close(); y.close(); } else { x.producer.close(); y.transport.close(); x.transport.close(); }
      await sleep(5);
    }
    // A producer that closes while its room's observers are being created.
    const z = await directAudioProducer(router);
    const pending = mgr.addProducer({ roomId: 'arn:race', router, producer: z.producer, participantId: 'z' });
    z.close();
    assert.strictEqual(await pending, false);
    await sleep(20);
    assert.strictEqual(mgr.roomCount(), 0);
    assert.strictEqual((await router.dump()).rtpObserverIds.length, 0);
    router.close();
  });

  it('router close (worker death) drops the room; a new router gets a fresh pair', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const { frames, sink } = collector();
    const mgr = new ActiveSpeakerManager({ config: FAST, sink });
    const arn = 'arn:respawn';
    const r1 = await newRouter();
    const a = await directAudioProducer(r1);
    await mgr.addProducer({ roomId: arn, router: r1, producer: a.producer, participantId: 'alice' });
    a.speak(10);
    await sleep(600);
    assert.strictEqual(mgr.getDominantSpeaker(arn).participantId, 'alice');
    a.stop();
    r1.close();
    await sleep(20);
    assert.strictEqual(mgr.roomCount(), 0);
    const last = frames.filter((f) => f.type === 'active-speaker.changed').pop();
    assert.deepStrictEqual(last.data, { participantId: null, producerId: null });

    const r2 = await newRouter();
    const b = await directAudioProducer(r2);
    assert.ok(await mgr.addProducer({ roomId: arn, router: r2, producer: b.producer, participantId: 'alice' }));
    assert.strictEqual((await r2.dump()).rtpObserverIds.length, 2);
    b.close();
    await sleep(20);
    assert.strictEqual(mgr.roomCount(), 0);
    r2.close();
  });
});

describe('mediasoup facts the design relies on', () => {
  it('audio levels survive a PipeTransport hop to another worker', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const origin = await newRouter(worker);
    const remote = await newRouter(worker2);
    const a = await directAudioProducer(origin);
    await origin.pipeToRouter({ producerId: a.producer.id, router: remote });
    const observer = await remote.createAudioLevelObserver({ interval: 350, threshold: -80 });
    const seen = [];
    observer.on('volumes', (v) => seen.push(...v.map((x) => x.volume)));
    await observer.addProducer({ producerId: a.producer.id });
    a.speak(25);
    await sleep(900);
    assert.ok(seen.length > 0 && seen.every((v) => v === -25), `piped producer levels: ${seen}`);
    a.close();
    origin.close();
    remote.close();
  });

  it('a Chrome WHIP offer negotiates ssrc-audio-level and createProducer feeds the manager', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const router = await newRouter();
    const tm = new TransportManager(router, { listenIps: [{ ip: '127.0.0.1' }] });
    if (tm._reaper) tm._reaper.stop();
    const { frames, sink } = collector();
    tm.activeSpeakers = new ActiveSpeakerManager({ config: FAST, sink });

    const parsed = parseOffer(OFFERS.CHROME);
    const t1 = await tm.createProducerTransport({ roomId: 'arn:whip', participantId: 'alice' });
    const producers = [];
    for (const plan of parsed.mediaPlans) {
      const { producer } = await tm.createProducer(t1.id, {
        kind: plan.kind,
        rtpParameters: plan.rtpParameters,
        appData: { participantId: 'alice', kind: plan.kind, state: { muted: false }, userId: 'user-alice' },
      });
      producers.push(producer);
    }
    const audio = producers.find((p) => p.kind === 'audio');
    assert.ok(audio.rtpParameters.headerExtensions.some((e) => e.uri === AUDIO_LEVEL_URI),
      'the audio producer keeps the offer\'s ssrc-audio-level extension');
    const answer = buildAnswer({ transport: t1.transport, producers, parsedOffer: parsed.parsed });
    const audioSection = answer.split(/\r?\nm=/).find((s) => s.startsWith('audio') || s.startsWith('m=audio'));
    assert.match(audioSection, /a=extmap:\d+ urn:ietf:params:rtp-hdrext:ssrc-audio-level/,
      'WHIP answer must echo the audio-level extmap or the browser will not send it');

    await sleep(50);
    assert.strictEqual(tm.activeSpeakers.roomCount(), 1, 'the audio producer is observed; video is not');
    assert.strictEqual((await router.dump()).rtpObserverIds.length, 2);
    // With one candidate, mediasoup names it dominant straight away.
    await sleep(300);
    assert.deepStrictEqual(tm.activeSpeakers.getDominantSpeaker('arn:whip'),
      { participantId: 'alice', producerId: audio.id, userId: 'user-alice' });
    for (const f of frames) validateFrame(f);

    t1.transport.close();
    await sleep(30);
    assert.strictEqual(tm.activeSpeakers.roomCount(), 0);
    assert.strictEqual((await router.dump()).rtpObserverIds.length, 0);
    router.close();
  });
});

describe('readActiveSpeakerConfig', () => {
  it('defaults, clamps and the off switch', () => {
    assert.deepStrictEqual(readActiveSpeakerConfig({}), {
      enabled: true, audioLevelIntervalMs: 500, audioLevelThresholdDbov: -60,
      audioLevelMaxEntries: 10, activeSpeakerIntervalMs: 300,
    });
    const c = readActiveSpeakerConfig({
      LVS_ACTIVE_SPEAKER_ENABLED: 'false', LVS_AUDIO_LEVEL_INTERVAL_MS: '50',
      LVS_AUDIO_LEVEL_THRESHOLD_DBOV: '-200', LVS_AUDIO_LEVEL_MAX_ENTRIES: '500',
      LVS_ACTIVE_SPEAKER_INTERVAL_MS: 'junk',
    });
    assert.deepStrictEqual(c, {
      enabled: false, audioLevelIntervalMs: 350, audioLevelThresholdDbov: -127,
      audioLevelMaxEntries: 50, activeSpeakerIntervalMs: 300,
    });
    for (const v of ['0', 'off', 'no', 'FALSE']) {
      assert.strictEqual(readActiveSpeakerConfig({ LVS_ACTIVE_SPEAKER_ENABLED: v }).enabled, false);
    }
    assert.strictEqual(readActiveSpeakerConfig({ LVS_ACTIVE_SPEAKER_ENABLED: 'true' }).enabled, true);
  });

  it('dbovToLevel maps dBov to linear amplitude', () => {
    assert.strictEqual(dbovToLevel(0), 1);
    assert.strictEqual(dbovToLevel(-20), 0.1);
    assert.strictEqual(dbovToLevel(-127), 0);
    assert.strictEqual(dbovToLevel(5), 1);
  });
});
