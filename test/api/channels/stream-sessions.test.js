'use strict';
/**
 * Stream sessions and ingest health (IVS ListStreamSessions /
 * GetStreamSession / GetStream health), two pods sharing a throwaway real
 * redis-server, each running the real channels router over the inert WHIP
 * media rig (./whipRig.js) with producers whose getStats() is faked:
 *
 *   - a WHIP publish opens one session (first track) and the last track's
 *     close ends it; a second publisher on a stage is a sub-record of the
 *     same session, never a new session
 *   - the session carries publisher, negotiated ingest (codec / clock rate /
 *     channels / layers — no resolution or frame rate), events (stream
 *     started/ended per track, recording started/ended from the
 *     stream-events bus, stream health transitions from the health
 *     monitor, capped per session) and a bitrate / loss summary from the
 *     sampler
 *   - GetStream reports streamId and ingestHealth (bitrate, loss fraction,
 *     jitter in ms, score, NACK/PLI/FIR) for owner credentials only, cached
 *     so polling does not reach the worker each time; it is owner-routed
 *   - a live session read on a non-owner is relayed to the owner
 *   - StopStream ends the session as 'stopped'
 *   - a session whose pod is gone is closed as owner_lost on read, and a
 *     stale open session is closed when the next one starts
 *   - history paginates newest first, is capped, and channel DELETE purges it
 *   - auth: stream key or admin; participant tokens 403; none 401
 *
 * Run: node --test test/api/channels/stream-sessions.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createClient } = require('redis');
const { findRedisServer, startRedis } = require('../../helpers/server-process');
const { makeWhipRig, OFFER } = require('./whipRig');

const ADMIN = 'stream-sessions-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
delete process.env.LVS_PICKOFF_SECRET;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const channelsRouter = require('../../../src/api/channels/index');
const { getStream, stopStream } = require('../../../src/api/channels/stream-actions');
const { channelAuth } = require('../../../src/auth/channelAuth');
const { sign } = require('../../../src/auth/participantTokens');
const ChannelStore = require('../../../src/services/channelStore');
const StreamEventsHub = require('../../../src/ws/streamEvents');
const {
  StreamSessionStore, StreamSessionTracker, describeIngestTrack, summarizeProducerStats, keys,
} = require('../../../src/services/streamSessionStore');

const haveRedis = Boolean(findRedisServer());
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// What a producer's getStats() returns (mediasoup 3.20 RtpStreamRecvStats).
const VIDEO_STATS = [{
  type: 'inbound-rtp', timestamp: 1, ssrc: 2000, kind: 'video', mimeType: 'video/VP8',
  packetCount: 990, byteCount: 900000, bitrate: 1_500_000, bitrateByLayer: {},
  packetsLost: 10, fractionLost: 26, jitter: 900, packetsDiscarded: 0, packetsRetransmitted: 4,
  packetsRepaired: 2, nackCount: 3, nackPacketCount: 5, pliCount: 1, firCount: 0, score: 9,
}];
const AUDIO_STATS = [{
  type: 'inbound-rtp', timestamp: 1, ssrc: 1000, kind: 'audio', mimeType: 'audio/opus',
  packetCount: 500, byteCount: 40000, bitrate: 64_000, bitrateByLayer: {},
  packetsLost: 0, fractionLost: 0, jitter: 480, packetsDiscarded: 0, packetsRetransmitted: 0,
  packetsRepaired: 0, nackCount: 0, nackPacketCount: 0, pliCount: 0, firCount: 0, score: 10,
}];

let redisProc;
let owner = 'pod-a'; // what the channel lease says, for both pods
const pods = {};

function makePod(nodeId, client) {
  const rig = makeWhipRig();
  const statsCalls = { n: 0 };
  const createProducer = rig.transportManager.createProducer.bind(rig.transportManager);
  rig.transportManager.createProducer = async (transportId, data) => {
    const p = await createProducer(transportId, data);
    p.getStats = async () => { statsCalls.n += 1; return p.kind === 'video' ? VIDEO_STATS : AUDIO_STATS; };
    return p;
  };
  const deps = {
    nodeId,
    redisMesh: { client, connected: true },
    channelStore: new ChannelStore({ redisMesh: { client, connected: true } }),
    roomManager: rig.roomManager,
    transportManager: rig.transportManager,
    quotaEnforcer: {
      async checkConcurrentStreams() { return { allowed: true }; },
      async incrementStreams() {},
      async decrementStreams() {},
    },
    streamEventsHub: new StreamEventsHub(),
    channelOwnership: {
      resolve: async () => (owner ? { nodeId: owner } : null),
      claim: async () => ({ owned: true }),
      release: async () => {},
    },
    channelRouter: {
      nodeId,
      getOwnerNodeId: async () => owner,
      // Transparent relay to the owner pod, as ChannelRouter does (an
      // unsigned hop marker is served where it lands without a pickoff secret).
      async proxyRequestToOwner(arn, req, res) {
        const r = await fetch(pods[owner].base + req.originalUrl, {
          method: req.method, headers: { authorization: req.headers.authorization, 'x-sfu-proxied': '1' },
        });
        res.status(r.status).set('x-relayed-from', nodeId).type('json').send(await r.text());
      },
    },
    metricsManager: {},
  };
  // Short sampler so the summary has data within the test.
  deps.streamSessions = new StreamSessionTracker({
    store: new StreamSessionStore({ getClient: () => client, maxSessions: 6 }),
    deps,
    sampleIntervalMs: 40,
  });
  const app = express();
  app.use('/api/channels', channelsRouter(deps));
  // As src/handlers/api/index.js mounts them, after the channels router.
  app.get('/api/channels/:arn/stream', channelAuth(deps.channelStore, { playback: true }), getStream(deps));
  app.post('/api/channels/:arn/stream/stop', stopStream(deps));
  return { nodeId, rig, deps, app, client, statsCalls, sessions: deps.streamSessions };
}

async function listen(pod) {
  await new Promise((r) => { pod.server = pod.app.listen(0, '127.0.0.1', r); });
  pod.base = `http://127.0.0.1:${pod.server.address().port}`;
}

before(async () => {
  if (!haveRedis) return;
  redisProc = await startRedis();
  for (const id of ['pod-a', 'pod-b']) {
    const client = createClient({ url: redisProc.url });
    await client.connect();
    pods[id] = makePod(id, client);
    await listen(pods[id]);
  }
});

after(async () => {
  for (const pod of Object.values(pods)) {
    pod.sessions.stop();
    await new Promise((r) => pod.server.close(r));
    await pod.client.quit().catch(() => {});
  }
  if (redisProc) await redisProc.stop();
});

async function call(pod, method, path, { token = ADMIN, redirect = 'follow' } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(pod.base + path, { method, headers, redirect });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = text; }
  return { status: res.status, body, headers: res.headers };
}

async function newChannel() {
  return pods['pod-a'].deps.channelStore.create({ name: `ss-${Math.random().toString(36).slice(2, 8)}` });
}

async function publish(pod, ch, participantId) {
  const q = participantId ? `?participantId=${enc(participantId)}` : '';
  const res = await fetch(`${pod.base}/api/channels/${enc(ch.arn)}/whip${q}`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', authorization: `Bearer ${ch.streamKey}` },
    body: OFFER,
  });
  assert.equal(res.status, 201, await res.text());
  return res.headers.get('location').split('/').pop();
}

async function unpublish(pod, ch, transportId) {
  await pod.rig.transportManager.closeTransport(transportId);
  await pod.sessions.flush(ch.arn);
}

const sessionsPath = (ch, rest = '') => `/api/channels/${enc(ch.arn)}/stream-sessions${rest}`;

async function only(pod, ch) {
  const r = await call(pod, 'GET', sessionsPath(ch));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

describe('stream sessions', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  const A = () => pods['pod-a'];
  const B = () => pods['pod-b'];

  beforeEach(() => {
    owner = 'pod-a';
    A().rig.reset();
    B().rig.reset();
  });

  it('a publish opens one session with publisher, negotiated ingest and track events', async () => {
    const ch = await newChannel();
    await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    const list = await only(B(), ch); // history: any pod
    assert.equal(list.length, 1);
    assert.equal(list[0].endTime, null);
    assert.match(list[0].streamId, /^st-[0-9a-f]{24}$/);
    assert.equal(list[0].publisher.credential, 'streamKey');

    const s = (await call(A(), 'GET', sessionsPath(ch, `/${list[0].streamId}`))).body;
    assert.equal(s.channelArn, ch.arn);
    assert.equal(s.nodeId, 'pod-a');
    assert.deepEqual(s.ingest, {
      video: { codec: 'video/VP8', clockRate: 90000, layers: 1 },
      audio: { codec: 'audio/opus', clockRate: 48000, channels: 2 },
    });
    assert.equal(s.publishers.length, 1);
    assert.deepEqual(s.events.map((e) => [e.name, e.kind]).sort(),
      [['stream.started', 'audio'], ['stream.started', 'video']]);
    // Live and served by the owner: current ingest health is attached.
    assert.equal(s.ingestHealth.video.bitrateBps, 1_500_000);
  });

  it('a second stage publisher joins the same session; the session ends when the last leaves', async () => {
    const ch = await newChannel();
    const host = await publish(A(), ch, 'host');
    const guest = await publish(A(), ch, 'guest');
    await A().sessions.flush(ch.arn);
    assert.equal((await only(A(), ch)).length, 1, 'one session, not one per publisher');

    await sleep(120); // a few sampler ticks with both publishing
    await unpublish(A(), ch, host);
    let [s] = await only(A(), ch);
    assert.equal(s.endTime, null, 'still live while the guest publishes');

    await unpublish(A(), ch, guest);
    [s] = await only(A(), ch);
    assert.ok(s.endTime, 'ended with the last publisher');
    assert.equal(s.endReason, 'publisher_left');

    const full = (await call(A(), 'GET', sessionsPath(ch, `/${s.streamId}`))).body;
    assert.deepEqual(full.publishers.map((p) => p.participantId), ['host', 'guest']);
    assert.ok(full.publishers.every((p) => p.leftAt));
    assert.equal(full.events.filter((e) => e.name === 'stream.started').length, 4);
    assert.equal(full.events.filter((e) => e.name === 'stream.ended').length, 4);
    assert.equal(full.ingestHealth, undefined, 'no live health on an ended session');
    const sum = full.ingestSummary;
    assert.ok(sum.samples >= 1, JSON.stringify(sum));
    // Two video producers live at once: 3 Mbps; one: 1.5 Mbps.
    assert.equal(sum.video.maxBitrateBps, 3_000_000);
    assert.ok(sum.video.minBitrateBps >= 1_500_000);
    assert.equal(sum.audio.maxBitrateBps, 128_000);
    assert.equal(sum.packetsLost, 20);
    assert.equal(sum.packetsReceived, 2980);
    assert.equal(sum.lossFraction, Math.round((20 / 3000) * 1e4) / 1e4);
  });

  it('recording start and end from the stream-events bus are appended', async () => {
    const ch = await newChannel();
    const t = await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    A().deps.streamEventsHub.emit(ch.arn, 'recording.state.changed', { isRecording: true, recordingId: 'rec-1', startedAt: new Date().toISOString() });
    // Another pod's emit relayed to this one is not this pod's session's event.
    A().deps.streamEventsHub._fanOutLocal(ch.arn, {
      type: 'recording.state.changed', channelArn: ch.arn, sourceNodeId: 'pod-z', data: { isRecording: true, recordingId: 'rec-x' },
    });
    await unpublish(A(), ch, t);
    // The recording finalizes after the last track closes: still this session.
    A().deps.streamEventsHub.emit(ch.arn, 'recording.state.changed', { isRecording: false, recordingId: 'rec-1', startedAt: new Date().toISOString() });
    await sleep(50);
    const [s] = await only(A(), ch);
    const full = (await call(A(), 'GET', sessionsPath(ch, `/${s.streamId}`))).body;
    const rec = full.events.filter((e) => e.name.startsWith('recording.'));
    assert.deepEqual(rec.map((e) => [e.name, e.recordingId]), [['recording.started', 'rec-1'], ['recording.ended', 'rec-1']]);
  });

  it('stream health transitions from the health monitor are appended, bounded per session', async () => {
    const StreamHealthMonitor = require('../../../src/services/streamHealthMonitor');
    const ch = await newChannel();
    const t = await publish(A(), ch);
    await A().sessions.flush(ch.arn);

    // The monitor over a QoE feed whose bitrate dips and recovers.
    const producer = { id: 'p1', role: 'producer', roomId: ch.arn, kind: 'video', bitrate: 2_000_000, packetCount: 0, packetsLost: 0 };
    const monitor = new StreamHealthMonitor({
      webhookDispatcher: null,
      qoeCollector: { getStreamStats: () => [producer] },
      streamSessions: A().sessions,
    });
    monitor._check();
    producer.bitrate = 500_000;
    monitor._check();
    producer.bitrate = 2_000_000;
    monitor._check();
    await A().sessions.flush(ch.arn);

    let [s] = await only(A(), ch);
    let full = (await call(A(), 'GET', sessionsPath(ch, `/${s.streamId}`))).body;
    const health = () => full.events.filter((e) => e.name.startsWith('stream.health.'));
    assert.deepEqual(health().map((e) => e.name), ['stream.health.degraded', 'stream.health.recovered']);
    assert.deepEqual(health()[0].reasons, ['bitrate_drop_75pct']);
    assert.equal(health()[0].bitrateBps, 500_000);
    assert.ok(health()[0].eventTime);
    assert.equal(full.healthEventsTruncated, undefined);

    // A flapping stream: transitions stop at the cap, in whole
    // degraded/recovered pairs, and the session says so.
    const cap = A().sessions.maxHealthEvents;
    for (let i = 0; i < cap; i += 1) {
      A().sessions.recordHealthChange(ch.arn, { state: 'degraded', reasons: ['packet_loss_9pct'], bitrateBps: 1, packetLossPct: 9.123 });
      A().sessions.recordHealthChange(ch.arn, { state: 'recovered', bitrateBps: 2 });
    }
    await A().sessions.flush(ch.arn);
    [s] = await only(A(), ch);
    full = (await call(A(), 'GET', sessionsPath(ch, `/${s.streamId}`))).body;
    assert.equal(health().length, cap);
    assert.equal(health().at(-1).name, 'stream.health.recovered');
    assert.equal(health().at(-2).packetLossPct, 9.12);
    assert.equal(full.healthEventsTruncated, true);
    assert.ok(full.events.some((e) => e.name === 'stream.started'), 'track events are kept');

    // A recovery whose degradation was not recorded is not written either.
    A().sessions.recordHealthChange(ch.arn, { state: 'recovered', bitrateBps: 3 });
    await A().sessions.flush(ch.arn);
    full = (await call(A(), 'GET', sessionsPath(ch, `/${s.streamId}`))).body;
    assert.equal(health().length, cap);
    await unpublish(A(), ch, t);
  });

  it('GetStream: streamId and ingest health for owner credentials, cached; nothing for viewers', async () => {
    const ch = await newChannel();
    await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    const [s] = await only(A(), ch);
    const r = await call(A(), 'GET', `/api/channels/${enc(ch.arn)}/stream`, { token: ch.streamKey });
    assert.equal(r.status, 200);
    assert.equal(r.body.state, 'LIVE');
    assert.equal(r.body.stream.streamId, s.streamId);
    assert.equal(r.body.startTime, s.startTime);
    const h = r.body.stream.ingestHealth;
    assert.deepEqual(h.video, {
      bitrateBps: 1_500_000, packetsReceived: 990, packetsLost: 10, packetLossFraction: 0.1016,
      jitterMs: 10, score: 9, nackCount: 3, pliCount: 1, firCount: 0, producers: 1,
    });
    assert.equal(h.audio.bitrateBps, 64_000);
    assert.equal(h.audio.jitterMs, 10);
    assert.equal(h.producers.length, 2);
    for (const p of h.producers) {
      for (const absent of ['width', 'height', 'fps', 'framesPerSecond', 'keyframeIntervalSeconds']) {
        assert.equal(p[absent], undefined, `${absent} is not measurable by the SFU`);
      }
    }
    const callsAfterFirst = A().statsCalls.n;
    await call(A(), 'GET', `/api/channels/${enc(ch.arn)}/stream`);
    assert.equal(A().statsCalls.n, callsAfterFirst, 'a poll within the cache window does not reach the worker');

    const viewer = sign({ arn: ch.arn, role: 'subscriber', participantId: 'v1' });
    const v = await call(A(), 'GET', `/api/channels/${enc(ch.arn)}/stream`, { token: viewer });
    assert.equal(v.status, 200);
    assert.equal(v.body.stream.streamId, s.streamId);
    assert.equal('ingestHealth' in v.body.stream, false);
  });

  it('GetStream is owner-routed: a non-owner pod redirects to the owner', async () => {
    const ch = await newChannel();
    const r = await call(B(), 'GET', `/api/channels/${enc(ch.arn)}/stream`, { redirect: 'manual' });
    assert.equal(r.status, 307);
    assert.equal(r.headers.get('location'), `/api/proxy/pod-a/api/channels/${enc(ch.arn)}/stream`);
  });

  it('a live session read on a non-owner is relayed to the owner, which attaches live health', async () => {
    const ch = await newChannel();
    await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    const [s] = await only(B(), ch);
    const r = await call(B(), 'GET', sessionsPath(ch, `/${s.streamId}`));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-relayed-from'), 'pod-b');
    assert.equal(r.body.ingestHealth.video.bitrateBps, 1_500_000);
  });

  it('StopStream ends the session as stopped', async () => {
    const ch = await newChannel();
    await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    const r = await call(A(), 'POST', `/api/channels/${enc(ch.arn)}/stream/stop`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await A().sessions.flush(ch.arn);
    const [s] = await only(A(), ch);
    assert.equal(s.endReason, 'stopped');
  });

  it('a session whose pod lost the channel is closed as owner_lost when read', async () => {
    const ch = await newChannel();
    await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    await sleep(60); // one heartbeat
    // Pod A dies: its memory of the session is gone, Redis still says open.
    A().sessions.forgetChannel(ch.arn);
    const [open] = await only(B(), ch);
    assert.equal(open.endTime, null, 'the lease still names pod-a: not judged lost yet');

    owner = null; // the lease expired
    const [s] = await only(B(), ch);
    assert.equal(s.endReason, 'owner_lost');
    const full = (await call(B(), 'GET', sessionsPath(ch, `/${s.streamId}`))).body;
    assert.equal(full.endTime, full.lastSeenAt, 'ended at the last heartbeat');
    assert.ok(full.endTime >= full.startTime);
    assert.equal(await A().client.get(keys.currentKey(ch.arn)), null);
  });

  it('a stale open session is closed as owner_lost when the next session starts', async () => {
    const ch = await newChannel();
    await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    const [first] = await only(A(), ch);
    // Restart under the same NODE_ID: no memory of the open session.
    A().sessions.forgetChannel(ch.arn);
    A().rig.reset();
    await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    const list = await only(A(), ch);
    assert.equal(list.length, 2);
    assert.equal(list[0].endTime, null, 'newest first: the new session is open');
    assert.notEqual(list[0].streamId, first.streamId);
    assert.equal(list[1].streamId, first.streamId);
    assert.equal(list[1].endReason, 'owner_lost');
  });

  it('history paginates newest first, every session once, and is capped', async () => {
    const ch = await newChannel();
    for (let i = 0; i < 8; i++) {
      const t = await publish(A(), ch, `p${i}`);
      await A().sessions.flush(ch.arn);
      await unpublish(A(), ch, t);
      await sleep(2);
    }
    const all = await only(A(), ch);
    assert.equal(all.length, 6, 'capped at the configured maximum');
    const starts = all.map((s) => s.startTime);
    assert.deepEqual(starts, starts.slice().sort().reverse());
    assert.deepEqual(all.map((s) => s.publisher.participantId), ['p7', 'p6', 'p5', 'p4', 'p3', 'p2']);

    const seen = [];
    let token = null;
    for (let n = 0; n < 10; n++) {
      const q = `?maxResults=4${token ? `&nextToken=${enc(token)}` : ''}`;
      const r = await call(B(), 'GET', sessionsPath(ch, q));
      assert.equal(r.status, 200);
      assert.ok(r.body.streamSessions.length <= 4);
      seen.push(...r.body.streamSessions.map((s) => s.streamId));
      token = r.body.nextToken;
      if (!token) break;
    }
    assert.deepEqual(seen, all.map((s) => s.streamId));
    assert.equal((await call(A(), 'GET', sessionsPath(ch, '?nextToken=bogus'))).status, 400);
    assert.equal((await call(A(), 'GET', sessionsPath(ch, '?maxResults=0'))).status, 400);
    // The trimmed sessions' keys are gone too.
    const hashes = (await A().client.keys(`streamsession:{${ch.arn}}:s:*`)).filter((k) => /:s:st-[0-9a-f]{24}$/.test(k));
    assert.deepEqual(hashes.map((k) => k.split(':s:')[1]).sort(), all.map((s) => s.streamId).sort());
  });

  it('channel DELETE purges the history', async () => {
    const ch = await newChannel();
    const t = await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    await unpublish(A(), ch, t);
    await publish(A(), ch);
    await A().sessions.flush(ch.arn);
    assert.ok((await A().client.keys(`streamsession:{${ch.arn}}*`)).length > 0);
    const d = await call(A(), 'DELETE', `/api/channels/${enc(ch.arn)}`);
    assert.ok(d.status === 200 || d.status === 204, JSON.stringify(d.body));
    await sleep(30); // the closing transports must not write anything back
    assert.deepEqual(await A().client.keys(`streamsession:{${ch.arn}}*`), []);
    assert.equal((await call(A(), 'GET', sessionsPath(ch))).status, 404);
  });

  it('auth: stream key or admin; participant tokens 403; none 401; unknown session 404', async () => {
    const ch = await newChannel();
    const other = await newChannel();
    assert.equal((await call(A(), 'GET', sessionsPath(ch), { token: null })).status, 401);
    assert.equal((await call(A(), 'GET', sessionsPath(ch), { token: sign({ arn: ch.arn, role: 'publisher', participantId: 'h' }) })).status, 403);
    assert.equal((await call(A(), 'GET', sessionsPath(ch), { token: sign({ arn: ch.arn, role: 'subscriber', participantId: 'v' }) })).status, 403);
    assert.equal((await call(A(), 'GET', sessionsPath(ch), { token: other.streamKey })).status, 403);
    assert.equal((await call(A(), 'GET', sessionsPath(ch), { token: ch.streamKey })).status, 200);
    assert.equal((await call(A(), 'GET', sessionsPath(ch, '/st-000000000000000000000000'))).status, 404);
    assert.equal((await call(A(), 'GET', sessionsPath(ch, '/not-an-id'))).status, 404);
    assert.equal((await call(A(), 'GET', `/api/channels/${enc('arn:aws:ivs:us-east-1:0:channel/none')}/stream-sessions`)).status, 404);
  });
});

describe('ingest description and stats folding', () => {
  it('describes only what negotiation fixed', () => {
    assert.deepEqual(describeIngestTrack('video', {
      codecs: [
        { mimeType: 'video/H264', clockRate: 90000, parameters: { 'profile-level-id': '42e01f', 'packetization-mode': 1 } },
        { mimeType: 'video/rtx', clockRate: 90000, parameters: { apt: 102 } },
      ],
      encodings: [{ rid: 'q' }, { rid: 'h' }, { rid: 'f', scalabilityMode: 'L1T3' }],
    }), {
      codec: 'video/H264', clockRate: 90000, parameters: { 'profile-level-id': '42e01f', 'packetization-mode': 1 },
      layers: 3, rids: ['q', 'h', 'f'], scalabilityMode: 'L1T3',
    });
    assert.equal(describeIngestTrack('audio', { codecs: [] }), null);
  });

  it('folds simulcast layers: bitrate and counters summed, worst loss / jitter / score', () => {
    const s = summarizeProducerStats([
      { bitrate: 100_000, packetCount: 100, packetsLost: 1, fractionLost: 64, jitter: 90, score: 10, nackCount: 1, pliCount: 0, firCount: 0 },
      { bitrate: 900_000, packetCount: 900, packetsLost: 0, fractionLost: 0, jitter: 1800, score: 7, nackCount: 2, pliCount: 1, firCount: 1, roundTripTime: 42 },
    ], 90000);
    assert.deepEqual(s, {
      bitrateBps: 1_000_000, packetsReceived: 1000, packetsLost: 1, packetLossFraction: 0.25,
      jitterMs: 20, score: 7, nackCount: 3, pliCount: 1, firCount: 1, roundTripTimeMs: 42, streams: 2,
    });
    assert.equal(summarizeProducerStats([], 90000), null);
  });
});
