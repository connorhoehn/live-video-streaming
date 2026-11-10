'use strict';

/**
 * Stream sessions (AWS IVS ListStreamSessions / GetStreamSession) and ingest
 * health (the IVS GetStream health fields an SFU can actually measure).
 *
 * A stream session is one continuous period during which a channel has at
 * least one publisher track on the pod that owns it: it opens when the first
 * publisher producer starts (the same point the `stream.started` webhook
 * fires, in the WHIP handler) and ends when the last one closes. On a stage
 * with several publishers that is "first publisher in → last publisher out";
 * each publisher is a sub-record (`publishers[]`, joinedAt / leftAt / its own
 * negotiated ingest) inside the one session, so a participant joining or
 * leaving never starts a new session. A publisher that leaves and the channel
 * goes empty ends the session; the next publish starts a new one (as in IVS,
 * where an encoder reconnect is a new stream session). An encoder reconnect
 * on a single-publisher channel replaces the old publisher before it closes
 * (MED-2), so that one stays in the same session.
 *
 * Persistence (Redis, so any pod can read history):
 *   streamsession:{<arn>}:index            ZSET  streamId scored by start ms
 *   streamsession:{<arn>}:current          STRING streamId of the open session
 *   streamsession:{<arn>}:s:<id>           HASH  record fields
 *   streamsession:{<arn>}:s:<id>:events    LIST  JSON events, newest kept
 *   streamsession:{<arn>}:s:<id>:pubs      HASH  participantId → JSON sub-record
 * The per-channel history is capped (LVS_STREAM_SESSIONS_MAX, default 100,
 * 1..1000); the oldest sessions are deleted when a new one opens. Events are
 * capped at MAX_EVENTS per session (newest kept, `eventsTruncated` says so).
 * Stream health transitions (`stream.health.degraded` / `.recovered`, from
 * StreamHealthMonitor) are events too, at most MAX_HEALTH_EVENTS per session
 * so a flapping stream cannot push the track and recording events out; a
 * degraded entry is only written with room left for its recovery, and a
 * recovery only after a recorded degradation. Past the cap the session says
 * `healthEventsTruncated: true`.
 * Channel deletion purges everything (purgeStreamSessions, called from
 * ChannelStore.delete).
 *
 * Live state (this pod only): which producers feed the open session, a
 * low-rate stats sampler (every SAMPLE_INTERVAL_MS) that keeps a bitrate /
 * loss summary on the record and doubles as a heartbeat (`lastSeenAt`), and
 * an on-demand ingest-health read for GetStream cached for HEALTH_CACHE_MS
 * so polling cannot hammer the mediasoup worker.
 *
 * Crash handling: a pod that dies leaves its session open in Redis. Such a
 * session is closed with endReason 'owner_lost' and endTime = its last
 * heartbeat (a) when the next session for the channel opens, and (b) when it
 * is read and its pod no longer holds the channel: the channel's owner lease
 * (ChannelRouter.getOwnerNodeId) names another pod or nobody, the pod is not
 * in the cluster's alive set, or the pod is this one but this process does
 * not have it open (a restart under the same NODE_ID).
 *
 * What ingest health deliberately does not contain: resolution, frame rate
 * and keyframe interval. mediasoup forwards RTP without decoding it, and an
 * inbound RTP stream's getStats() (mediasoup 3.20: RtpStreamRecvStats) has
 * no frame counters, so the SFU does not know them. Nor does the session's
 * `ingest` carry width / height / target fps: the negotiated RTP parameters
 * do not include them.
 */

const crypto = require('crypto');
const log = require('../log').child({ subsystem: 'stream-sessions' });

const DEFAULT_MAX_SESSIONS = 100;
const MAX_MAX_SESSIONS = 1000;
const MAX_EVENTS = 200;
const MAX_PUBLISHERS = 100;
const MAX_HEALTH_EVENTS = 40;
const SAMPLE_INTERVAL_MS = 30_000;
const HEALTH_CACHE_MS = 2_000;
const RECENT_SESSION_MS = 120_000;
const STREAM_ID_RE = /^st-[0-9a-f]{24}$/;

const keyBase = (arn) => `streamsession:{${arn}}`;
const indexKey = (arn) => `${keyBase(arn)}:index`;
const currentKey = (arn) => `${keyBase(arn)}:current`;
const sessionKey = (arn, id) => `${keyBase(arn)}:s:${id}`;
const eventsKey = (arn, id) => `${sessionKey(arn, id)}:events`;
const pubsKey = (arn, id) => `${sessionKey(arn, id)}:pubs`;

/** LVS_STREAM_SESSIONS_MAX: sessions kept per channel, 1..1000 (default 100). */
function readMaxSessions(env = process.env) {
  const raw = env.LVS_STREAM_SESSIONS_MAX;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_MAX_SESSIONS;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 1) {
    log.warn({ value: raw, defaultValue: DEFAULT_MAX_SESSIONS }, 'invalid LVS_STREAM_SESSIONS_MAX; using default');
    return DEFAULT_MAX_SESSIONS;
  }
  return Math.min(n, MAX_MAX_SESSIONS);
}

function isStreamId(v) {
  return typeof v === 'string' && STREAM_ID_RE.test(v);
}

function parseJson(s, fallback = null) {
  if (typeof s !== 'string' || s === '') return fallback;
  try { return JSON.parse(s); } catch (_) { return fallback; }
}

/** How the publisher authenticated, from the WHIP request's authMode. */
function credentialKind(authMode) {
  switch (authMode) {
    case 'streamKey': return 'streamKey';
    case 'jwt': return 'participantToken';
    case 'admin': return 'admin';
    default: return 'unknown';
  }
}

// ── What the negotiated RTP parameters say about the ingest ────────────────

function primaryCodec(rtpParameters) {
  const codecs = (rtpParameters && Array.isArray(rtpParameters.codecs)) ? rtpParameters.codecs : [];
  return codecs.find((c) => c && typeof c.mimeType === 'string' && !/\/(rtx|red|ulpfec|flexfec)$/i.test(c.mimeType))
    || null;
}

/**
 * The ingest description for one track: only what negotiation fixed.
 *   video: { codec, clockRate, parameters?, layers, rids?, scalabilityMode? }
 *   audio: { codec, clockRate, channels?, parameters? }
 * `channels` is the negotiated value (Opus always negotiates 2, whatever the
 * encoder sends); `clockRate` is the RTP clock, not an encoder sample rate.
 */
function describeIngestTrack(kind, rtpParameters) {
  const codec = primaryCodec(rtpParameters);
  if (!codec) return null;
  const out = { codec: codec.mimeType, clockRate: codec.clockRate };
  if (codec.parameters && typeof codec.parameters === 'object' && Object.keys(codec.parameters).length) {
    out.parameters = { ...codec.parameters };
  }
  if (kind === 'audio') {
    if (Number.isInteger(codec.channels)) out.channels = codec.channels;
    return out;
  }
  const encodings = Array.isArray(rtpParameters.encodings) ? rtpParameters.encodings : [];
  out.layers = Math.max(1, encodings.length);
  const rids = encodings.map((e) => e && e.rid).filter((r) => typeof r === 'string');
  if (rids.length) out.rids = rids;
  const sm = encodings.find((e) => e && typeof e.scalabilityMode === 'string');
  if (sm) out.scalabilityMode = sm.scalabilityMode;
  return out;
}

// ── What producer.getStats() says about the ingest right now ───────────────

/**
 * Fold one producer's getStats() entries (one per received RTP stream: a
 * simulcast producer has one per layer) into a health sample.
 * mediasoup units: bitrate in bps; fractionLost is 8-bit fixed point
 * (lost/expected × 256) so it is divided by 256; jitter is in RTP timestamp
 * units, so it is converted to ms with the codec clock rate; roundTripTime
 * is ms.
 */
function summarizeProducerStats(stats, clockRate) {
  const entries = Array.isArray(stats) ? stats.filter((s) => s && typeof s === 'object') : [];
  if (!entries.length) return null;
  const out = {
    bitrateBps: 0,
    packetsReceived: 0,
    packetsLost: 0,
    packetLossFraction: 0,
    jitterMs: null,
    score: null,
    nackCount: 0,
    pliCount: 0,
    firCount: 0,
    roundTripTimeMs: null,
    streams: entries.length,
  };
  for (const s of entries) {
    out.bitrateBps += Number(s.bitrate) || 0;
    out.packetsReceived += Number(s.packetCount) || 0;
    out.packetsLost += Math.max(0, Number(s.packetsLost) || 0);
    out.packetLossFraction = Math.max(out.packetLossFraction, (Number(s.fractionLost) || 0) / 256);
    if (Number.isFinite(s.jitter) && clockRate > 0) {
      const ms = (s.jitter / clockRate) * 1000;
      out.jitterMs = out.jitterMs === null ? ms : Math.max(out.jitterMs, ms);
    }
    if (Number.isFinite(s.score)) out.score = out.score === null ? s.score : Math.min(out.score, s.score);
    out.nackCount += Number(s.nackCount) || 0;
    out.pliCount += Number(s.pliCount) || 0;
    out.firCount += Number(s.firCount) || 0;
    if (Number.isFinite(s.roundTripTime) && s.roundTripTime > 0) {
      out.roundTripTimeMs = out.roundTripTimeMs === null ? s.roundTripTime : Math.max(out.roundTripTimeMs, s.roundTripTime);
    }
  }
  out.packetLossFraction = round(out.packetLossFraction, 4);
  if (out.jitterMs !== null) out.jitterMs = round(out.jitterMs, 2);
  return out;
}

function round(n, digits) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** Per-kind totals across producers: bitrate and counters summed, loss / jitter worst, score worst. */
function foldKind(samples) {
  if (!samples.length) return null;
  const out = {
    bitrateBps: 0, packetsReceived: 0, packetsLost: 0, packetLossFraction: 0,
    jitterMs: null, score: null, nackCount: 0, pliCount: 0, firCount: 0, producers: samples.length,
  };
  for (const s of samples) {
    out.bitrateBps += s.bitrateBps;
    out.packetsReceived += s.packetsReceived;
    out.packetsLost += s.packetsLost;
    out.packetLossFraction = Math.max(out.packetLossFraction, s.packetLossFraction);
    if (s.jitterMs !== null) out.jitterMs = out.jitterMs === null ? s.jitterMs : Math.max(out.jitterMs, s.jitterMs);
    if (s.score !== null) out.score = out.score === null ? s.score : Math.min(out.score, s.score);
    out.nackCount += s.nackCount;
    out.pliCount += s.pliCount;
    out.firCount += s.firCount;
  }
  return out;
}

async function sampleProducer(producer) {
  if (!producer || producer.closed || typeof producer.getStats !== 'function') return null;
  const codec = primaryCodec(producer.rtpParameters);
  try {
    return summarizeProducerStats(await producer.getStats(), codec ? codec.clockRate : 0);
  } catch (_) {
    return null; // closed between the check and the call
  }
}

// ── Redis persistence ───────────────────────────────────────────────────────

class StreamSessionStore {
  /**
   * @param {object} opts
   * @param {() => object|null} opts.getClient  node-redis client, or null when Redis is unavailable
   * @param {number} [opts.maxSessions]
   * @param {number} [opts.maxEvents]
   */
  constructor({ getClient, maxSessions = readMaxSessions(), maxEvents = MAX_EVENTS } = {}) {
    this._getClient = typeof getClient === 'function' ? getClient : () => null;
    this.maxSessions = maxSessions;
    this.maxEvents = maxEvents;
  }

  client() {
    try { return this._getClient() || null; } catch (_) { return null; }
  }

  get available() { return Boolean(this.client()); }

  async current(arn) {
    const c = this.client();
    if (!c) return null;
    return (await c.get(currentKey(arn))) || null;
  }

  /** Create the record, make it current, enforce the per-channel cap. */
  async open(arn, { streamId, nodeId, startMs, publisher }) {
    const c = this.client();
    if (!c) return false;
    const startTime = new Date(startMs).toISOString();
    await c.multi()
      .hSet(sessionKey(arn, streamId), {
        streamId,
        channelArn: arn,
        nodeId,
        startTime,
        startMs: String(startMs),
        lastSeenAt: startTime,
        publisher: JSON.stringify(publisher),
        eventCount: '0',
      })
      .zAdd(indexKey(arn), { score: startMs, value: streamId })
      .set(currentKey(arn), streamId)
      .exec();
    await this._enforceCap(arn, streamId);
    return true;
  }

  async _enforceCap(arn, keepId) {
    const c = this.client();
    const n = await c.zCard(indexKey(arn));
    if (n <= this.maxSessions) return;
    const victims = (await c.zRange(indexKey(arn), 0, n - this.maxSessions - 1)).filter((id) => id !== keepId);
    if (!victims.length) return;
    const m = c.multi();
    for (const id of victims) m.del([sessionKey(arn, id), eventsKey(arn, id), pubsKey(arn, id)]);
    m.zRem(indexKey(arn), victims);
    await m.exec();
  }

  async _exists(c, arn, streamId) {
    return Number(await c.exists(sessionKey(arn, streamId))) === 1;
  }

  /** Merge scalar fields into an open or closed record (never recreates a purged one). */
  async update(arn, streamId, fields) {
    const c = this.client();
    if (!c || !(await this._exists(c, arn, streamId))) return false;
    const flat = {};
    for (const [k, v] of Object.entries(fields)) {
      flat[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }
    await c.hSet(sessionKey(arn, streamId), flat);
    return true;
  }

  async setPublisher(arn, streamId, sub) {
    const c = this.client();
    if (!c || !(await this._exists(c, arn, streamId))) return false;
    const key = pubsKey(arn, streamId);
    if (!(await c.hExists(key, sub.participantId)) && Number(await c.hLen(key)) >= MAX_PUBLISHERS) {
      await c.hSet(sessionKey(arn, streamId), { publishersTruncated: '1' });
      return false;
    }
    await c.hSet(key, sub.participantId, JSON.stringify(sub));
    return true;
  }

  /** Note that health transitions were left out of the session's events. */
  async markHealthEventsTruncated(arn, streamId) {
    const c = this.client();
    if (!c || !(await this._exists(c, arn, streamId))) return false;
    await c.hSet(sessionKey(arn, streamId), { healthEventsTruncated: '1' });
    return true;
  }

  async appendEvent(arn, streamId, event) {
    const c = this.client();
    if (!c || !(await this._exists(c, arn, streamId))) return false;
    await c.multi()
      .rPush(eventsKey(arn, streamId), JSON.stringify(event))
      .lTrim(eventsKey(arn, streamId), -this.maxEvents, -1)
      .hIncrBy(sessionKey(arn, streamId), 'eventCount', 1)
      .exec();
    return true;
  }

  /**
   * End a session once: the first close wins (HSETNX on endTime), so a
   * normal close and an owner_lost close racing each other cannot both
   * write. Clears the current pointer when it still names this session.
   * @returns {Promise<boolean>} true when this call closed it
   */
  async close(arn, streamId, { endTime, endReason, fields = {} }) {
    const c = this.client();
    if (!c || !(await this._exists(c, arn, streamId))) return false;
    const won = await c.hSetNX(sessionKey(arn, streamId), 'endTime', endTime);
    if (!(won === true || Number(won) === 1)) return false;
    const flat = { endReason };
    for (const [k, v] of Object.entries(fields)) flat[k] = typeof v === 'string' ? v : JSON.stringify(v);
    await c.hSet(sessionKey(arn, streamId), flat);
    if ((await c.get(currentKey(arn))) === streamId) await c.del(currentKey(arn));
    return true;
  }

  /** The stored record (raw, before reconciliation), or null. */
  async get(arn, streamId) {
    const c = this.client();
    if (!c) return null;
    const [h, events, pubs] = await c.multi()
      .hGetAll(sessionKey(arn, streamId))
      .lRange(eventsKey(arn, streamId), 0, -1)
      .hGetAll(pubsKey(arn, streamId))
      .exec();
    if (!h || !h.streamId) return null;
    return {
      ...h,
      events: (events || []).map((e) => parseJson(e)).filter(Boolean),
      publishers: Object.values(pubs || {}).map((p) => parseJson(p)).filter(Boolean),
    };
  }

  /** Index entries, newest first: [{ streamId, startMs }]. */
  async listIndex(arn) {
    const c = this.client();
    if (!c) return null;
    const rows = await c.zRangeWithScores(indexKey(arn), 0, -1);
    return rows
      .map((r) => ({ streamId: r.value, startMs: Number(r.score) }))
      .sort((a, b) => (b.startMs - a.startMs) || (a.streamId < b.streamId ? 1 : a.streamId > b.streamId ? -1 : 0));
  }

  async getHeaders(arn, streamIds) {
    const c = this.client();
    if (!c || !streamIds.length) return [];
    const m = c.multi();
    for (const id of streamIds) m.hGetAll(sessionKey(arn, id));
    return m.exec();
  }

  async purge(arn) {
    return purgeStreamSessions(this.client(), arn);
  }
}

/** Delete every stream session record of `arn`. Used by ChannelStore.delete. */
async function purgeStreamSessions(client, arn) {
  if (!client || !arn) return 0;
  const ids = await client.zRange(indexKey(arn), 0, -1);
  const keys = [indexKey(arn), currentKey(arn)];
  for (const id of ids) keys.push(sessionKey(arn, id), eventsKey(arn, id), pubsKey(arn, id));
  // The current pointer can name a session missing from the index only if
  // the index was trimmed past it; delete its keys too.
  const cur = await client.get(currentKey(arn));
  if (cur && !ids.includes(cur)) keys.push(sessionKey(arn, cur), eventsKey(arn, cur), pubsKey(arn, cur));
  await client.del(keys);
  return ids.length;
}

// ── Record → API view ───────────────────────────────────────────────────────

function sessionView(rec) {
  const publisher = parseJson(rec.publisher, null);
  const eventCount = Number(rec.eventCount) || 0;
  const view = {
    streamId: rec.streamId,
    channelArn: rec.channelArn,
    startTime: rec.startTime,
    endTime: rec.endTime || null,
    endReason: rec.endReason || null,
    nodeId: rec.nodeId || null,
    lastSeenAt: rec.lastSeenAt || null,
    publisher,
    publishers: (rec.publishers || []).slice().sort((a, b) => String(a.joinedAt).localeCompare(String(b.joinedAt))),
    ingest: parseJson(rec.ingest, null),
    ingestSummary: parseJson(rec.summary, null),
    events: rec.events || [],
    eventsTruncated: eventCount > (rec.events || []).length,
  };
  if (rec.publishersTruncated === '1') view.publishersTruncated = true;
  if (rec.healthEventsTruncated === '1') view.healthEventsTruncated = true;
  if (rec.peakViewers !== undefined) view.peakViewers = Number(rec.peakViewers);
  return view;
}

function sessionSummaryView(rec) {
  return {
    streamId: rec.streamId,
    channelArn: rec.channelArn,
    startTime: rec.startTime,
    endTime: rec.endTime || null,
    endReason: rec.endReason || null,
    publisher: parseJson(rec.publisher, null),
  };
}

// ── Per-pod live tracking ───────────────────────────────────────────────────

function emptySummary(intervalMs) {
  return {
    sampleIntervalSeconds: intervalMs / 1000,
    samples: 0,
    video: null,
    audio: null,
    packetsReceived: 0,
    packetsLost: 0,
    lossFraction: 0,
    lastSampleAt: null,
  };
}

function foldBitrate(prev, bps) {
  if (!prev) return { minBitrateBps: bps, maxBitrateBps: bps, avgBitrateBps: bps, samples: 1 };
  const samples = prev.samples + 1;
  return {
    minBitrateBps: Math.min(prev.minBitrateBps, bps),
    maxBitrateBps: Math.max(prev.maxBitrateBps, bps),
    avgBitrateBps: Math.round(prev.avgBitrateBps + (bps - prev.avgBitrateBps) / samples),
    samples,
  };
}

class StreamSessionTracker {
  /**
   * @param {object} opts
   * @param {StreamSessionStore} opts.store
   * @param {object} opts.deps   the API dependency bag (channelRouter,
   *   _clusterAdapter, roomManager, transportManager, streamEventsHub are
   *   read from it at call time, since some are wired after construction)
   * @param {number} [opts.sampleIntervalMs]
   * @param {number} [opts.healthCacheMs]
   * @param {number} [opts.maxHealthEvents] health transitions kept per session
   * @param {() => number} [opts.now]
   */
  constructor({
    store, deps = {}, sampleIntervalMs = SAMPLE_INTERVAL_MS, healthCacheMs = HEALTH_CACHE_MS,
    maxHealthEvents = MAX_HEALTH_EVENTS, now = Date.now,
  } = {}) {
    this.store = store;
    this.maxHealthEvents = maxHealthEvents;
    this.deps = deps;
    this.sampleIntervalMs = sampleIntervalMs;
    this.healthCacheMs = healthCacheMs;
    this._now = now;
    // arn → { streamId, owner, startMs, producers, publishers, summary,
    //         lastCounters, timer, chain, endReason, closing }
    this.entries = new Map();
    this._health = new Map(); // arn → { at, promise }
    // arn → { streamId, until }: a session that just ended on this pod. The
    // recording usually finalizes after the last track closes; its
    // recording.ended still belongs to that session.
    this._recent = new Map();
    this._chains = new Map(); // arn → the latest queued write (flush)
    this._hubUnsubscribe = null;
    this._ensureHubSubscription();
  }

  nodeId() {
    const r = this.deps.channelRouter;
    return (r && r.nodeId) || process.env.NODE_ID || 'local';
  }

  _ensureHubSubscription() {
    if (this._hubUnsubscribe) return;
    const hub = this.deps.streamEventsHub;
    if (!hub || typeof hub.subscribeAll !== 'function') return;
    this._hubUnsubscribe = hub.subscribeAll({
      _isInternal: true,
      emit: (name, msg) => {
        if (name === 'stream-event') this._onStreamEvent(msg);
      },
    });
  }

  // Recording start / end, as the RecordingManager announces them on the
  // stream-events bus. Only this pod's own emits (a wildcard subscriber also
  // hears peers' over cluster pubsub) and only for a session this pod owns.
  _onStreamEvent(msg) {
    if (!msg || msg.type !== 'recording.state.changed' || !msg.channelArn) return;
    if (msg.sourceNodeId && msg.sourceNodeId !== this.nodeId()) return;
    const d = msg.data || {};
    const event = {
      name: d.isRecording ? 'recording.started' : 'recording.ended',
      eventTime: msg.occurredAt || new Date(this._now()).toISOString(),
      recordingId: d.recordingId,
    };
    if (d.pruned) { event.pruned = true; event.reason = d.reason; }
    this.recordEvent(msg.channelArn, event);
  }

  _queue(entry, what, fn) {
    entry.chain = entry.chain.then(fn).catch((err) => {
      log.warn({ arn: entry.arn, streamId: entry.streamId, err: err && err.message }, `stream session ${what} failed`);
    });
    this._chains.set(entry.arn, entry.chain);
    return entry.chain;
  }

  /** Append an event to the channel's open session on this pod, if any. */
  recordEvent(arn, event) {
    const entry = this.entries.get(arn);
    if (entry) {
      if (!entry.owner || entry.forgotten) return;
      this._queue(entry, 'event', () => this.store.appendEvent(arn, entry.streamId, event));
      return;
    }
    const recent = this._recent.get(arn);
    if (!recent) return;
    if (this._now() > recent.until) { this._recent.delete(arn); return; }
    this.store.appendEvent(arn, recent.streamId, event).catch((err) => {
      log.warn({ arn, streamId: recent.streamId, err: err && err.message }, 'stream session event failed');
    });
  }

  /**
   * A publisher track started on this pod (WHIP, next to the stream.started
   * webhook). Opens the session when it is the channel's first.
   */
  trackStarted({ arn, participantId, authMode, producer, producerId, kind }) {
    this._ensureHubSubscription();
    if (!arn || !producerId) return;
    const nowMs = this._now();
    const eventTime = new Date(nowMs).toISOString();
    let entry = this.entries.get(arn);
    if (!entry || entry.closing) {
      const previous = entry;
      entry = {
        arn,
        streamId: `st-${crypto.randomBytes(12).toString('hex')}`,
        owner: true,
        startMs: nowMs,
        producers: new Map(),
        publishers: new Map(),
        summary: emptySummary(this.sampleIntervalMs),
        lastCounters: new Map(),
        doneCounters: { packetsReceived: 0, packetsLost: 0 },
        timer: null,
        // After the previous session's close is written, so the open below
        // never sees that session still open and mistakes it for a stale one.
        chain: previous ? previous.chain : Promise.resolve(),
        endReason: null,
        closing: false,
        forgotten: false,
        firstPublisher: participantId,
        // Health transitions written to this session: how many, and the
        // last one ('degraded' | 'recovered' | null).
        health: { count: 0, last: null, truncated: false },
      };
      this.entries.set(arn, entry);
      this._recent.delete(arn);
      const publisher = { participantId, credential: credentialKind(authMode) };
      this._queue(entry, 'open', () => this._open(entry, publisher));
    }
    entry.producers.set(producerId, { producer, kind, participantId });
    let pub = entry.publishers.get(participantId);
    if (!pub) {
      pub = {
        participantId,
        credential: credentialKind(authMode),
        joinedAt: eventTime,
        leftAt: null,
        ingest: { video: null, audio: null },
        live: new Set(),
      };
      entry.publishers.set(participantId, pub);
    } else {
      pub.leftAt = null;
    }
    pub.live.add(producerId);
    const track = producer ? describeIngestTrack(kind, producer.rtpParameters) : null;
    if (track && (kind === 'video' || kind === 'audio')) pub.ingest[kind] = track;
    const sub = publisherRecord(pub);
    this._queue(entry, 'track start', async () => {
      if (entry.forgotten) return;
      await this.store.setPublisher(arn, entry.streamId, sub);
      if (entry.owner && participantId === entry.firstPublisher) {
        await this.store.update(arn, entry.streamId, { ingest: sub.ingest });
      }
      await this.store.appendEvent(arn, entry.streamId, {
        name: 'stream.started', eventTime, participantId, kind, producerId,
      });
    });
  }

  async _open(entry, publisher) {
    const { arn } = entry;
    if (entry.forgotten || !this.store.available) return;
    // A session already open for this channel: stale (its pod is gone or
    // restarted) → close it as owner_lost; live on another pod (publishers
    // split across pods, only through the owner-routing fallthroughs) →
    // join it as a publisher, without owning its lifecycle.
    const curId = await this.store.current(arn);
    if (curId) {
      const cur = await this.store.get(arn, curId);
      if (cur && !cur.endTime) {
        if (await this._orphaned(cur)) {
          await this._closeOwnerLost(arn, cur);
        } else if (cur.nodeId !== this.nodeId()) {
          entry.owner = false;
          entry.streamId = curId;
          log.info({ arn, streamId: curId, ownerPod: cur.nodeId }, 'joining a stream session opened on another pod');
          return;
        }
      }
    }
    await this.store.open(arn, { streamId: entry.streamId, nodeId: this.nodeId(), startMs: entry.startMs, publisher });
    log.info({ arn, streamId: entry.streamId }, 'stream session started');
    if (this.sampleIntervalMs > 0 && !entry.forgotten && !entry.closing) {
      entry.timer = setInterval(() => {
        this._queue(entry, 'sample', () => this._sample(entry));
      }, this.sampleIntervalMs);
      if (entry.timer.unref) entry.timer.unref();
    }
  }

  /** A publisher track on this pod closed (next to the stream.ended webhook). */
  trackEnded({ arn, producerId }) {
    const entry = this.entries.get(arn);
    if (!entry || !entry.producers.has(producerId)) return;
    const { participantId, kind } = entry.producers.get(producerId);
    entry.producers.delete(producerId);
    const last = entry.lastCounters.get(producerId);
    if (last) {
      entry.doneCounters.packetsReceived += last.packetsReceived;
      entry.doneCounters.packetsLost += last.packetsLost;
      entry.lastCounters.delete(producerId);
    }
    const nowMs = this._now();
    const eventTime = new Date(nowMs).toISOString();
    const pub = entry.publishers.get(participantId);
    let sub = null;
    if (pub) {
      pub.live.delete(producerId);
      if (pub.live.size === 0) pub.leftAt = eventTime;
      sub = publisherRecord(pub);
    }
    const closing = entry.producers.size === 0;
    if (closing) {
      entry.closing = true;
      if (entry.timer) { clearInterval(entry.timer); entry.timer = null; }
    }
    this._queue(entry, 'track end', async () => {
      if (entry.forgotten) return;
      if (sub) await this.store.setPublisher(arn, entry.streamId, sub);
      await this.store.appendEvent(arn, entry.streamId, {
        name: 'stream.ended', eventTime, participantId, kind, producerId,
      });
      if (closing && entry.owner) {
        const closed = await this.store.close(arn, entry.streamId, {
          endTime: eventTime,
          endReason: entry.endReason || 'publisher_left',
          fields: { summary: this._finalSummary(entry), lastSeenAt: eventTime },
        });
        if (closed) log.info({ arn, streamId: entry.streamId, endReason: entry.endReason || 'publisher_left' }, 'stream session ended');
      }
    });
    if (closing) {
      // Drop the live entry once its writes are done, unless a new session
      // has replaced it in the meantime.
      entry.chain.then(() => {
        if (this.entries.get(arn) !== entry) return;
        this.entries.delete(arn);
        if (this._chains.get(arn) === entry.chain) this._chains.delete(arn);
        if (entry.owner && !entry.forgotten) {
          this._recent.set(arn, { streamId: entry.streamId, until: this._now() + RECENT_SESSION_MS });
        }
      });
    }
  }

  /**
   * A stream health transition (StreamHealthMonitor) on the channel's open
   * session on this pod: appended as a `stream.health.degraded` /
   * `stream.health.recovered` event, within the per-session cap (see the
   * file header). No open session here: nothing to record.
   * @param {string} arn
   * @param {{ state: 'degraded'|'recovered', reasons?: string[], bitrateBps?: number, packetLossPct?: number|null }} change
   */
  recordHealthChange(arn, { state, reasons, bitrateBps, packetLossPct } = {}) {
    const entry = this.entries.get(arn);
    if (!entry || entry.closing || !entry.owner || entry.forgotten) return;
    if (state !== 'degraded' && state !== 'recovered') return;
    const h = entry.health;
    if (state === 'recovered') {
      if (h.last !== 'degraded') return; // its degradation was not recorded
    } else if (h.count + 2 > this.maxHealthEvents) {
      if (!h.truncated) {
        h.truncated = true;
        this._queue(entry, 'health truncation', () => this.store.markHealthEventsTruncated(arn, entry.streamId));
      }
      return;
    }
    h.count += 1;
    h.last = state;
    const event = { name: `stream.health.${state}`, eventTime: new Date(this._now()).toISOString() };
    if (state === 'degraded' && Array.isArray(reasons)) event.reasons = reasons.slice(0, 8);
    if (Number.isFinite(bitrateBps)) event.bitrateBps = Math.round(bitrateBps);
    if (Number.isFinite(packetLossPct)) event.packetLossPct = round(packetLossPct, 2);
    this.recordEvent(arn, event);
  }

  /** The reason the channel's current session will end with (StopStream → 'stopped'). */
  setEndReason(arn, endReason) {
    const entry = this.entries.get(arn);
    if (entry) entry.endReason = endReason;
  }

  /**
   * Stop recording anything for `arn` on this pod (channel teardown runs
   * this before closing transports, so the closes that follow cannot write
   * into history that is being purged).
   */
  forgetChannel(arn) {
    const entry = this.entries.get(arn);
    if (!entry) return;
    entry.forgotten = true;
    if (entry.timer) { clearInterval(entry.timer); entry.timer = null; }
    this.entries.delete(arn);
    this._health.delete(arn);
    this._recent.delete(arn);
    this._chains.delete(arn);
  }

  /** Wait for queued writes for `arn` (tests, teardown). */
  async flush(arn) {
    for (;;) {
      const chain = this._chains.get(arn);
      if (!chain) return;
      await chain;
      await new Promise((r) => setImmediate(r));
      if (this._chains.get(arn) === chain) return;
    }
  }

  async _sample(entry) {
    if (entry.forgotten || entry.closing || !entry.owner) return;
    const perKind = { video: 0, audio: 0 };
    const seen = { video: false, audio: false };
    for (const [producerId, p] of entry.producers) {
      const s = await sampleProducer(p.producer);
      if (!s) continue;
      if (p.kind in perKind) { perKind[p.kind] += s.bitrateBps; seen[p.kind] = true; }
      entry.lastCounters.set(producerId, { packetsReceived: s.packetsReceived, packetsLost: s.packetsLost });
    }
    if (!seen.video && !seen.audio) return;
    const at = new Date(this._now()).toISOString();
    const sum = entry.summary;
    sum.samples += 1;
    if (seen.video) sum.video = foldBitrate(sum.video, perKind.video);
    if (seen.audio) sum.audio = foldBitrate(sum.audio, perKind.audio);
    sum.lastSampleAt = at;
    await this.store.update(entry.arn, entry.streamId, { summary: this._finalSummary(entry), lastSeenAt: at });
  }

  _finalSummary(entry) {
    const sum = { ...entry.summary };
    let received = entry.doneCounters.packetsReceived;
    let lost = entry.doneCounters.packetsLost;
    for (const c of entry.lastCounters.values()) { received += c.packetsReceived; lost += c.packetsLost; }
    sum.packetsReceived = received;
    sum.packetsLost = lost;
    sum.lossFraction = received + lost > 0 ? round(lost / (received + lost), 4) : 0;
    return sum;
  }

  // ── Reads ──────────────────────────────────────────────────────────────

  /** Is this open record's pod gone? (see the header comment) */
  async _orphaned(rec) {
    const arn = rec.channelArn;
    const local = this.entries.get(arn);
    if (local && local.streamId === rec.streamId) return false;
    if (rec.nodeId === this.nodeId()) return true;
    const router = this.deps.channelRouter;
    if (router && typeof router.getOwnerNodeId === 'function') {
      let owner;
      try { owner = await router.getOwnerNodeId(arn); } catch (_) { return false; }
      if (owner !== rec.nodeId) return true;
    }
    const ca = this.deps._clusterAdapter;
    if (ca && typeof ca.aliveIdSet === 'function') return !ca.aliveIdSet().has(rec.nodeId);
    if (ca && typeof ca.getAliveNodes === 'function') {
      return !ca.getAliveNodes().some((n) => (n.id || n.nodeId) === rec.nodeId);
    }
    return false;
  }

  async _closeOwnerLost(arn, rec) {
    const endTime = rec.lastSeenAt || rec.startTime;
    const closed = await this.store.close(arn, rec.streamId, { endTime, endReason: 'owner_lost' });
    if (closed) log.warn({ arn, streamId: rec.streamId, pod: rec.nodeId }, 'stream session closed: owner lost');
    rec.endTime = rec.endTime || endTime;
    rec.endReason = rec.endReason || 'owner_lost';
    return rec;
  }

  /** Close `rec` as owner_lost when it is open and its pod is gone; returns it. */
  async reconcile(arn, rec) {
    if (!rec || rec.endTime) return rec;
    if (await this._orphaned(rec)) {
      await this._closeOwnerLost(arn, rec);
      // Another pod may have closed it first; reread so the view is the stored one.
      return (await this.store.get(arn, rec.streamId)) || rec;
    }
    return rec;
  }

  /** True when this pod owns the open session `streamId` of `arn`. */
  ownsOpenSession(arn, streamId) {
    const e = this.entries.get(arn);
    return Boolean(e && e.owner && !e.closing && e.streamId === streamId);
  }

  /** The channel's open session on this pod: { streamId, startTime } or null. */
  liveSession(arn) {
    const e = this.entries.get(arn);
    if (!e || e.closing || e.forgotten) return null;
    return { streamId: e.streamId, startTime: new Date(e.startMs).toISOString(), owner: e.owner };
  }

  /**
   * Current ingest health of `arn`'s publisher tracks on this pod, from
   * producer.getStats(), cached for healthCacheMs. null when no publisher
   * track of the channel is on this pod.
   */
  ingestHealth(arn) {
    const now = this._now();
    const hit = this._health.get(arn);
    if (hit && now - hit.at < this.healthCacheMs) return hit.promise;
    for (const [k, v] of this._health) if (now - v.at >= this.healthCacheMs) this._health.delete(k);
    const promise = this._measure(arn);
    this._health.set(arn, { at: now, promise });
    return promise;
  }

  async _measure(arn) {
    const tracks = localPublisherTracks(this.deps, arn);
    if (!tracks.length) return null;
    const producers = [];
    for (const t of tracks) {
      const s = await sampleProducer(t.producer);
      if (!s) continue;
      const codec = primaryCodec(t.producer.rtpParameters);
      producers.push({
        producerId: t.producer.id,
        participantId: t.participantId,
        kind: t.producer.kind,
        codec: codec ? codec.mimeType : null,
        ...s,
      });
    }
    if (!producers.length) return null;
    return {
      sampledAt: new Date(this._now()).toISOString(),
      video: foldKind(producers.filter((p) => p.kind === 'video')),
      audio: foldKind(producers.filter((p) => p.kind === 'audio')),
      producers,
    };
  }

  stop() {
    for (const e of this.entries.values()) if (e.timer) clearInterval(e.timer);
    if (this._hubUnsubscribe) { this._hubUnsubscribe(); this._hubUnsubscribe = null; }
  }
}

function publisherRecord(pub) {
  return {
    participantId: pub.participantId,
    credential: pub.credential,
    joinedAt: pub.joinedAt,
    leftAt: pub.leftAt,
    ingest: { video: pub.ingest.video, audio: pub.ingest.audio },
  };
}

/** This pod's open publisher producers for `arn` (room roster → live producers). */
function localPublisherTracks(deps, arn) {
  const { roomManager, transportManager } = deps;
  const room = roomManager && typeof roomManager.getRoom === 'function' ? roomManager.getRoom(arn) : null;
  if (!room || !room.participants || !transportManager || typeof transportManager.getProducer !== 'function') return [];
  const out = [];
  for (const [participantId, part] of room.participants) {
    if (!part || !part.producers) continue;
    for (const [producerId] of part.producers) {
      const producer = transportManager.getProducer(producerId);
      if (producer && !producer.closed) out.push({ participantId, producer });
    }
  }
  return out;
}

// One tracker per dependency bag (the channels router and GetStream share it).
const _trackers = new WeakMap();

/**
 * The tracker for `deps`, built on first use. Redis is the channel store's
 * client (deps.channelRedis), else deps.redisMesh's, read per call so a
 * connection that comes up later is used. On a clustered pod
 * deps.redisMesh is replaced by the entity-registry adapter, which has no
 * Redis client, so it cannot be the only source.
 */
function streamSessionsFor(deps) {
  if (deps.streamSessions) return deps.streamSessions;
  let t = _trackers.get(deps);
  if (!t) {
    const store = new StreamSessionStore({
      getClient: () => {
        for (const mesh of [deps.channelRedis, deps.redisMesh]) {
          if (mesh && mesh.client && mesh.connected !== false) return mesh.client;
        }
        return null;
      },
    });
    t = new StreamSessionTracker({ store, deps });
    _trackers.set(deps, t);
  }
  return t;
}

module.exports = {
  StreamSessionStore,
  StreamSessionTracker,
  streamSessionsFor,
  purgeStreamSessions,
  readMaxSessions,
  isStreamId,
  sessionView,
  sessionSummaryView,
  describeIngestTrack,
  summarizeProducerStats,
  credentialKind,
  keys: { indexKey, currentKey, sessionKey, eventsKey, pubsKey },
  DEFAULT_MAX_SESSIONS,
  MAX_EVENTS,
  MAX_HEALTH_EVENTS,
  SAMPLE_INTERVAL_MS,
  HEALTH_CACHE_MS,
};
