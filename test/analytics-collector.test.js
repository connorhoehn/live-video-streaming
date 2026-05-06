'use strict';

/**
 * Unit tests for src/services/analyticsCollector.js
 *   - recordJoin() writes join event, pfAdd for userId, hIncrBy for country
 *   - recordJoin() uses 'anon' when userId is absent; skips pfAdd/hIncrBy
 *   - recordLeave() writes leave event with watchMs
 *   - recordChatMessage() writes chat event
 *   - recordReaction() writes reaction event
 *   - recordPollVote() writes poll_vote event
 *   - computeSummary() returns cached summary when available
 *   - computeSummary() calculates peak concurrent viewers correctly
 *   - computeSummary() calculates avgWatchTimeSec correctly
 *   - computeSummary() counts chatVolume, reactionCount, pollVotes
 *   - computeSummary() includes geoByCountry (parsed integers)
 *   - computeSummary() includes totalUnique from pfCount
 *   - computeSummary() returns zeros/empty for an empty stream
 *   - cacheSummary() stores computed summary as JSON with EX=30*86400
 */

const assert = require('assert');
const {
  recordJoin, recordLeave, recordChatMessage, recordReaction, recordPollVote,
  computeSummary, cacheSummary,
} = require('../src/services/analyticsCollector');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

let _streamSeq = 0;
function makeRedis() {
  const streams = {};   // key -> [{id, message}]
  const kv = {};        // key -> string
  const hlls = {};      // key -> Set (approximates HyperLogLog)
  const hashes = {};    // key -> {field: stringValue}
  let _setOpts = {};

  return {
    xAdd: async (key, id, fields) => {
      const entryId = `${Date.now()}-${++_streamSeq}`;
      (streams[key] = streams[key] || []).push({ id: entryId, message: { ...fields } });
      return entryId;
    },
    xRange: async (key) => streams[key] || [],
    get:    async (key) => kv[key] || null,
    set:    async (key, val, opts) => { kv[key] = val; _setOpts[key] = opts; },
    pfAdd:  async (key, val) => { (hlls[key] = hlls[key] || new Set()).add(val); },
    pfCount: async (key) => (hlls[key] ? hlls[key].size : 0),
    hIncrBy: async (key, field, n) => {
      if (!hashes[key]) hashes[key] = {};
      hashes[key][field] = String((parseInt(hashes[key][field] || '0', 10)) + n);
      return parseInt(hashes[key][field], 10);
    },
    hGetAll: async (key) => hashes[key] ? { ...hashes[key] } : {},
    _streams: streams,
    _kv: kv,
    _hlls: hlls,
    _hashes: hashes,
    _setOpts,
  };
}

async function main() {
  const results = [];

  // ---- recordJoin ----

  results.push(await run('recordJoin() writes a join event to the stream', async () => {
    const redis = makeRedis();
    await recordJoin(redis, 'sess-1', { userId: 'u-1', country: null });
    const events = redis._streams['analytics:sess-1'];
    assert.ok(events && events.length === 1, 'one event should be in the stream');
    assert.strictEqual(events[0].message.event, 'join');
    assert.strictEqual(events[0].message.userId, 'u-1');
    assert.ok(events[0].message.ts, 'ts should be present');
  }));

  results.push(await run('recordJoin() calls pfAdd for unique tracking when userId present', async () => {
    const redis = makeRedis();
    await recordJoin(redis, 'sess-2', { userId: 'u-2', country: null });
    assert.ok(redis._hlls['analytics:sess-2:uniques'] && redis._hlls['analytics:sess-2:uniques'].has('u-2'));
  }));

  results.push(await run('recordJoin() calls hIncrBy for geo when country present', async () => {
    const redis = makeRedis();
    await recordJoin(redis, 'sess-3', { userId: 'u-3', country: 'US' });
    assert.strictEqual(redis._hashes['analytics:sess-3:geo']['US'], '1');
  }));

  results.push(await run('recordJoin() uses "anon" when userId is absent', async () => {
    const redis = makeRedis();
    await recordJoin(redis, 'sess-4', { userId: null, country: null });
    const events = redis._streams['analytics:sess-4'];
    assert.strictEqual(events[0].message.userId, 'anon');
    assert.strictEqual(redis._hlls['analytics:sess-4:uniques'], undefined, 'pfAdd should be skipped for anon');
  }));

  results.push(await run('recordJoin() skips hIncrBy when country is absent', async () => {
    const redis = makeRedis();
    await recordJoin(redis, 'sess-5', { userId: 'u-5', country: null });
    assert.strictEqual(redis._hashes['analytics:sess-5:geo'], undefined);
  }));

  // ---- recordLeave ----

  results.push(await run('recordLeave() writes a leave event with watchMs', async () => {
    const redis = makeRedis();
    await recordLeave(redis, 'sess-6', { userId: 'u-6', watchMs: 30000 });
    const events = redis._streams['analytics:sess-6'];
    assert.ok(events && events.length === 1);
    assert.strictEqual(events[0].message.event, 'leave');
    assert.strictEqual(events[0].message.userId, 'u-6');
    assert.strictEqual(events[0].message.watchMs, '30000');
  }));

  results.push(await run('recordLeave() defaults watchMs to "0" when not provided', async () => {
    const redis = makeRedis();
    await recordLeave(redis, 'sess-7', { userId: 'u-7' });
    assert.strictEqual(redis._streams['analytics:sess-7'][0].message.watchMs, '0');
  }));

  // ---- recordChatMessage / recordReaction / recordPollVote ----

  results.push(await run('recordChatMessage() writes a chat event', async () => {
    const redis = makeRedis();
    await recordChatMessage(redis, 'sess-8');
    const events = redis._streams['analytics:sess-8'];
    assert.strictEqual(events[0].message.event, 'chat');
  }));

  results.push(await run('recordReaction() writes a reaction event', async () => {
    const redis = makeRedis();
    await recordReaction(redis, 'sess-9');
    assert.strictEqual(redis._streams['analytics:sess-9'][0].message.event, 'reaction');
  }));

  results.push(await run('recordPollVote() writes a poll_vote event', async () => {
    const redis = makeRedis();
    await recordPollVote(redis, 'sess-10');
    assert.strictEqual(redis._streams['analytics:sess-10'][0].message.event, 'poll_vote');
  }));

  // ---- computeSummary ----

  results.push(await run('computeSummary() returns cached summary when available', async () => {
    const redis = makeRedis();
    const cached = { sessionId: 'sess-11', peak: 42, cached: true };
    redis._kv['analytics:sess-11:summary'] = JSON.stringify(cached);
    const result = await computeSummary(redis, 'sess-11');
    assert.deepStrictEqual(result, cached);
  }));

  results.push(await run('computeSummary() returns zeros/empty for an empty stream', async () => {
    const redis = makeRedis();
    const result = await computeSummary(redis, 'sess-12');
    assert.strictEqual(result.peak, 0);
    assert.strictEqual(result.totalUnique, 0);
    assert.strictEqual(result.avgWatchTimeSec, 0);
    assert.strictEqual(result.chatVolume, 0);
    assert.strictEqual(result.reactionCount, 0);
    assert.strictEqual(result.pollVotes, 0);
    assert.deepStrictEqual(result.joinSeries, []);
    assert.deepStrictEqual(result.geoByCountry, {});
  }));

  results.push(await run('computeSummary() calculates peak concurrent viewers', async () => {
    const redis = makeRedis();
    const sid = 'sess-13';
    await recordJoin(redis, sid, { userId: 'a' });
    await recordJoin(redis, sid, { userId: 'b' });
    await recordJoin(redis, sid, { userId: 'c' });
    await recordLeave(redis, sid, { userId: 'a', watchMs: 1000 });
    const result = await computeSummary(redis, sid);
    assert.strictEqual(result.peak, 3);
  }));

  results.push(await run('computeSummary() calculates avgWatchTimeSec correctly', async () => {
    const redis = makeRedis();
    const sid = 'sess-14';
    await recordJoin(redis, sid, { userId: 'x' });
    await recordLeave(redis, sid, { userId: 'x', watchMs: 30000 }); // 30s
    await recordJoin(redis, sid, { userId: 'y' });
    await recordLeave(redis, sid, { userId: 'y', watchMs: 90000 }); // 90s → avg = 60s
    const result = await computeSummary(redis, sid);
    assert.strictEqual(result.avgWatchTimeSec, 60);
  }));

  results.push(await run('computeSummary() counts chatVolume, reactionCount, pollVotes', async () => {
    const redis = makeRedis();
    const sid = 'sess-15';
    await recordChatMessage(redis, sid);
    await recordChatMessage(redis, sid);
    await recordReaction(redis, sid);
    await recordPollVote(redis, sid);
    await recordPollVote(redis, sid);
    await recordPollVote(redis, sid);
    const result = await computeSummary(redis, sid);
    assert.strictEqual(result.chatVolume, 2);
    assert.strictEqual(result.reactionCount, 1);
    assert.strictEqual(result.pollVotes, 3);
  }));

  results.push(await run('computeSummary() includes geoByCountry with parsed integers', async () => {
    const redis = makeRedis();
    const sid = 'sess-16';
    await recordJoin(redis, sid, { userId: 'p', country: 'US' });
    await recordJoin(redis, sid, { userId: 'q', country: 'US' });
    await recordJoin(redis, sid, { userId: 'r', country: 'DE' });
    const result = await computeSummary(redis, sid);
    assert.strictEqual(result.geoByCountry['US'], 2);
    assert.strictEqual(result.geoByCountry['DE'], 1);
  }));

  results.push(await run('computeSummary() includes totalUnique from pfCount', async () => {
    const redis = makeRedis();
    const sid = 'sess-17';
    await recordJoin(redis, sid, { userId: 'u-A' });
    await recordJoin(redis, sid, { userId: 'u-B' });
    await recordJoin(redis, sid, { userId: 'u-A' }); // duplicate
    const result = await computeSummary(redis, sid);
    assert.strictEqual(result.totalUnique, 2);
  }));

  results.push(await run('computeSummary() includes sessionId in the returned object', async () => {
    const redis = makeRedis();
    const result = await computeSummary(redis, 'sess-18');
    assert.strictEqual(result.sessionId, 'sess-18');
    assert.ok(typeof result.computedAt === 'string', 'computedAt should be an ISO string');
  }));

  // ---- cacheSummary ----

  results.push(await run('cacheSummary() stores computed summary as JSON with EX=30*86400', async () => {
    const redis = makeRedis();
    const sid = 'sess-19';
    await recordJoin(redis, sid, { userId: 'v-1' });
    const result = await cacheSummary(redis, sid);
    const stored = redis._kv[`analytics:${sid}:summary`];
    assert.ok(stored, 'summary should be stored in Redis');
    const parsed = JSON.parse(stored);
    assert.strictEqual(parsed.sessionId, sid);
    assert.deepStrictEqual(result, parsed);
    assert.deepStrictEqual(redis._setOpts[`analytics:${sid}:summary`], { EX: 30 * 86400 });
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
