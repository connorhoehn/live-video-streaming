'use strict';

/**
 * Tests for recently-shipped services:
 *   - src/services/auditLog.js
 *   - src/chat/emojiResolver.js
 *   - src/chat/presence.js
 */

const assert = require('assert');
const auditLog = require('../src/services/auditLog');
const { resolveEmojis } = require('../src/chat/emojiResolver');
const presence = require('../src/chat/presence');

async function run(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function mockRedis() {
  const streams = new Map();
  let seq = 1;
  return {
    hGetAll: async (key) => {
      // emoji manifest mock — return empty by default
      return {};
    },
    xAdd: async (streamKey, _id, fields) => {
      let s = streams.get(streamKey);
      if (!s) { s = []; streams.set(streamKey, s); }
      const id = `${Date.now()}-${seq++}`;
      s.push({ id, message: { ...fields, ts: String(Date.now()) } });
      return id;
    },
    xRevRange: async (streamKey, start, end, opts) => {
      const s = streams.get(streamKey) || [];
      const count = (opts && opts.COUNT) || s.length;
      let filtered = [...s].reverse();
      if (start !== '+') {
        const exclusive = start.startsWith('(');
        const startId = exclusive ? start.slice(1) : start;
        filtered = filtered.filter(e => exclusive ? e.id < startId : e.id <= startId);
      }
      return filtered.slice(0, count);
    },
  };
}

function mockEmojiRedis(manifest) {
  return { hGetAll: async () => ({ ...manifest }) };
}

async function main() {
  const results = [];

  // auditLog
  results.push(await run('auditLog: append returns stream id', async () => {
    const redis = mockRedis();
    const id = await auditLog.append(redis, { actorId: 'u1', actionType: 'ban' });
    assert.ok(id, 'returns id');
  }));

  results.push(await run('auditLog: query returns appended entries', async () => {
    const redis = mockRedis();
    await auditLog.append(redis, { actorId: 'u1', actionType: 'ban' });
    await auditLog.append(redis, { actorId: 'u2', actionType: 'dismiss' });
    const { entries } = await auditLog.query(redis, {});
    assert.ok(entries.length >= 2, `expected >=2, got ${entries.length}`);
  }));

  results.push(await run('auditLog: query filters by actorId', async () => {
    const redis = mockRedis();
    await auditLog.append(redis, { actorId: 'alice', actionType: 'ban' });
    await auditLog.append(redis, { actorId: 'bob', actionType: 'dismiss' });
    const { entries } = await auditLog.query(redis, { actorId: 'alice' });
    assert.ok(entries.every(e => e.actorId === 'alice'), 'all entries should be alice');
  }));

  results.push(await run('auditLog: query filters by actionType', async () => {
    const redis = mockRedis();
    await auditLog.append(redis, { actorId: 'u1', actionType: 'ban' });
    await auditLog.append(redis, { actorId: 'u2', actionType: 'dismiss' });
    const { entries } = await auditLog.query(redis, { actionType: 'ban' });
    assert.ok(entries.every(e => e.actionType === 'ban'));
  }));

  results.push(await run('auditLog: nextCursor null when under limit', async () => {
    const redis = mockRedis();
    await auditLog.append(redis, { actorId: 'u1', actionType: 'x' });
    const { nextCursor } = await auditLog.query(redis, { limit: 50 });
    assert.strictEqual(nextCursor, null);
  }));

  results.push(await run('auditLog: null redis returns empty gracefully', async () => {
    const { entries, nextCursor } = await auditLog.query(null, {});
    assert.deepStrictEqual(entries, []);
    assert.strictEqual(nextCursor, null);
  }));

  results.push(await run('auditLog: append null redis returns null', async () => {
    const id = await auditLog.append(null, { actorId: 'x', actionType: 'y' });
    assert.strictEqual(id, null);
  }));

  // emojiResolver — use distinct ARNs per test to avoid 30s cache cross-contamination
  results.push(await run('emojiResolver: no tokens returns text unchanged', async () => {
    const result = await resolveEmojis(mockEmojiRedis({}), 'arn:emoji-1', 'hello world');
    assert.strictEqual(result, 'hello world');
  }));

  results.push(await run('emojiResolver: replaces :token: with img tag', async () => {
    const result = await resolveEmojis(mockEmojiRedis({ wave: 'wave.png' }), 'arn:emoji-2', 'hi :wave:');
    assert.ok(result.includes('<img'), `expected img, got: ${result}`);
    assert.ok(result.includes('wave.png'));
  }));

  results.push(await run('emojiResolver: leaves unknown tokens untouched', async () => {
    const result = await resolveEmojis(mockEmojiRedis({}), 'arn:emoji-3', 'say :nope:');
    assert.strictEqual(result, 'say :nope:');
  }));

  results.push(await run('emojiResolver: multiple tokens replaced', async () => {
    const result = await resolveEmojis(mockEmojiRedis({ a: 'a.png', b: 'b.png' }), 'arn:emoji-4', ':a: :b:');
    assert.ok(result.includes('a.png') && result.includes('b.png'));
  }));

  results.push(await run('emojiResolver: null redis returns text unchanged', async () => {
    const result = await resolveEmojis(null, 'arn:emoji-5', 'hi :wave:');
    assert.strictEqual(result, 'hi :wave:');
  }));

  results.push(await run('emojiResolver: empty text returns empty', async () => {
    const result = await resolveEmojis(mockEmojiRedis({ a: 'a.png' }), 'arn:emoji-6', '');
    assert.strictEqual(result, '');
  }));

  // presence
  results.push(await run('presence: handlePresenceFrame calls chatHub.sendMessage', async () => {
    let sent = null;
    const fakeChatHub = { sendMessage: async (opts) => { sent = opts; return {}; } };
    await presence.handlePresenceFrame(fakeChatHub, 'arn:1',
      { userId: 'u1', attributes: { displayName: 'Alice' } },
      { status: 'active', typing: true }
    );
    assert.ok(sent, 'sendMessage called');
    assert.strictEqual(sent.arn, 'arn:1');
    assert.strictEqual(sent.attributes.userId, 'u1');
    assert.strictEqual(sent.attributes.typing, 'true');
  }));

  results.push(await run('presence: typing=false serialised as string "false"', async () => {
    let sent = null;
    const fakeChatHub = { sendMessage: async (opts) => { sent = opts; return {}; } };
    await presence.handlePresenceFrame(fakeChatHub, 'arn:2',
      { userId: 'u2', attributes: {} }, { status: 'active', typing: false }
    );
    assert.strictEqual(sent.attributes.typing, 'false');
  }));

  results.push(await run('presence: clearPresence no-ops on unknown arn/user', () => {
    presence.clearPresence('arn:unknown', 'nobody');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
