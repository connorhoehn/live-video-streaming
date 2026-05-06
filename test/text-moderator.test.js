'use strict';

/**
 * Unit tests for src/chat/textModerator.js
 *   - classify(): backend=none, backend=local-keyword
 *   - moderate(): allow/block, strike counter, auto-ban at threshold
 */

const assert = require('assert');
const origBackend = process.env.TEXT_MODERATION_BACKEND;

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

function loadModerator(backend) {
  const key = require.resolve('../src/chat/textModerator');
  delete require.cache[key];
  process.env.TEXT_MODERATION_BACKEND = backend;
  return require('../src/chat/textModerator');
}

function makeRedis({ incrReturn = 1 } = {}) {
  const banned = new Set();
  return {
    incr: async () => incrReturn,
    expire: async () => {},
    sAdd: async (key, val) => { banned.add(`${key}|${val}`); },
    hSet: async () => {},
    _banned: banned,
  };
}

function makeChatHub({ onDisconnect } = {}) {
  const disconnected = [];
  return {
    sendSystemMessage: async () => {},
    disconnectUser: async (opts) => {
      disconnected.push(opts);
      if (onDisconnect) onDisconnect(opts);
    },
    _disconnected: disconnected,
  };
}

async function main() {
  const results = [];

  // --- classify() ---

  results.push(await run('classify: BACKEND=none → non-toxic, score 0', async () => {
    const { classify } = loadModerator('none');
    const r = await classify('fuck you');
    assert.strictEqual(r.toxic, false);
    assert.strictEqual(r.score, 0);
  }));

  results.push(await run('classify: local-keyword — clean text passes', async () => {
    const { classify } = loadModerator('local-keyword');
    const r = await classify('great stream tonight');
    assert.strictEqual(r.toxic, false);
  }));

  results.push(await run('classify: local-keyword — "fuck" is toxic', async () => {
    const { classify } = loadModerator('local-keyword');
    const r = await classify('what the fuck');
    assert.strictEqual(r.toxic, true);
    assert.strictEqual(r.score, 1);
  }));

  results.push(await run('classify: local-keyword — "shit" is toxic', async () => {
    const { classify } = loadModerator('local-keyword');
    const r = await classify('this is shit');
    assert.strictEqual(r.toxic, true);
  }));

  results.push(await run('classify: local-keyword — "kill yourself" is toxic', async () => {
    const { classify } = loadModerator('local-keyword');
    const r = await classify('just kill yourself');
    assert.strictEqual(r.toxic, true);
  }));

  results.push(await run('classify: local-keyword — "die now" is toxic', async () => {
    const { classify } = loadModerator('local-keyword');
    const r = await classify('you should die now');
    assert.strictEqual(r.toxic, true);
  }));

  results.push(await run('classify: local-keyword — "die hard" is NOT toxic', async () => {
    const { classify } = loadModerator('local-keyword');
    const r = await classify('watching die hard tonight');
    assert.strictEqual(r.toxic, false);
  }));

  // --- moderate() ---

  results.push(await run('moderate: BACKEND=none → allow regardless of content', async () => {
    const { moderate } = loadModerator('none');
    const r = await moderate(null, { arn: 'arn:1', userId: 'u1', content: 'kill yourself', messageId: null, chatHub: null });
    assert.strictEqual(r.allow, true);
  }));

  results.push(await run('moderate: empty content → allow', async () => {
    const { moderate } = loadModerator('local-keyword');
    const r = await moderate(null, { arn: 'arn:1', userId: 'u1', content: '', messageId: null, chatHub: null });
    assert.strictEqual(r.allow, true);
  }));

  results.push(await run('moderate: clean text → allow', async () => {
    const { moderate } = loadModerator('local-keyword');
    const r = await moderate(makeRedis(), { arn: 'arn:a', userId: 'u1', content: 'hello chat', messageId: null, chatHub: null });
    assert.strictEqual(r.allow, true);
  }));

  results.push(await run('moderate: toxic text → block, strike recorded', async () => {
    const { moderate } = loadModerator('local-keyword');
    const r = await moderate(makeRedis({ incrReturn: 1 }), { arn: 'arn:b', userId: 'u1', content: 'fuck you', messageId: 'mid1', chatHub: null });
    assert.strictEqual(r.allow, false);
    assert.strictEqual(r.reason, 'content_moderated');
    assert.ok(r.strikes >= 1);
  }));

  results.push(await run('moderate: strike < 3 → block but no ban or disconnect', async () => {
    const { moderate } = loadModerator('local-keyword');
    const redis = makeRedis({ incrReturn: 2 });
    const hub = makeChatHub();
    const r = await moderate(redis, { arn: 'arn:c', userId: 'u_warn', content: 'shit', messageId: null, chatHub: hub });
    assert.strictEqual(r.allow, false);
    assert.ok(redis._banned.size === 0, 'no ban on 2 strikes');
    assert.ok(hub._disconnected.length === 0, 'no disconnect on 2 strikes');
  }));

  results.push(await run('moderate: 3 strikes → banUserDirect + disconnectUser called', async () => {
    const { moderate } = loadModerator('local-keyword');
    const redis = makeRedis({ incrReturn: 3 });
    const hub = makeChatHub();
    const r = await moderate(redis, { arn: 'arn:ban', userId: 'bad_user', content: 'kill yourself', messageId: null, chatHub: hub });
    assert.strictEqual(r.allow, false);
    assert.ok(
      [...redis._banned].some(k => k === 'chatbans:arn:ban|bad_user'),
      `ban set not populated; got: ${[...redis._banned].join(', ')}`
    );
    assert.ok(hub._disconnected.length > 0, 'disconnectUser not called');
    assert.strictEqual(hub._disconnected[0].userId, 'bad_user');
    assert.strictEqual(hub._disconnected[0].reason, 'moderation_auto_ban');
  }));

  // Restore env and module cache
  if (origBackend == null) {
    delete process.env.TEXT_MODERATION_BACKEND;
  } else {
    process.env.TEXT_MODERATION_BACKEND = origBackend;
  }
  delete require.cache[require.resolve('../src/chat/textModerator')];

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
