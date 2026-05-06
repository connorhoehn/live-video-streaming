'use strict';

/**
 * Unit tests for src/chat/emojiResolver.js
 *   - resolveEmojis() returns text unchanged when redis is null
 *   - resolveEmojis() returns text unchanged when arn is null/undefined
 *   - resolveEmojis() returns text unchanged when text has no colon characters
 *   - resolveEmojis() returns text unchanged when text has no :word: tokens
 *   - resolveEmojis() returns text unchanged when manifest is empty
 *   - resolveEmojis() replaces :name: with an <img> tag when manifest has the name
 *   - resolveEmojis() replaces multiple tokens in one string
 *   - resolveEmojis() leaves unresolved tokens unchanged
 *   - getManifest() fetches from Redis and caches the result
 *   - getManifest() returns cached result within TTL (avoids second Redis call)
 *   - getManifest() returns empty object on Redis error
 */

const assert = require('assert');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function loadEmojiResolver() {
  const modPath = require.resolve('../src/chat/emojiResolver');
  delete require.cache[modPath];
  return require('../src/chat/emojiResolver');
}

function makeRedis(manifest = {}, { throwOnGet = false } = {}) {
  return {
    hGetAll: async () => {
      if (throwOnGet) throw new Error('redis error');
      return manifest;
    },
    _manifest: manifest,
  };
}

async function main() {
  const results = [];

  results.push(await run('resolveEmojis() returns text unchanged when redis is null', async () => {
    const { resolveEmojis } = loadEmojiResolver();
    const result = await resolveEmojis(null, 'arn:test', 'hello :wave:');
    assert.strictEqual(result, 'hello :wave:');
  }));

  results.push(await run('resolveEmojis() returns text unchanged when arn is null', async () => {
    const { resolveEmojis } = loadEmojiResolver();
    const result = await resolveEmojis(makeRedis({ wave: 'https://cdn/wave.png' }), null, 'hello :wave:');
    assert.strictEqual(result, 'hello :wave:');
  }));

  results.push(await run('resolveEmojis() returns text unchanged when text has no colon characters', async () => {
    const { resolveEmojis } = loadEmojiResolver();
    const redis = makeRedis({ wave: 'https://cdn/wave.png' });
    const result = await resolveEmojis(redis, 'arn:test', 'hello world');
    assert.strictEqual(result, 'hello world');
  }));

  results.push(await run('resolveEmojis() returns text unchanged when text has no :word: tokens', async () => {
    const { resolveEmojis } = loadEmojiResolver();
    const redis = makeRedis({ wave: 'https://cdn/wave.png' });
    // Has a colon but not the :word: token pattern
    const result = await resolveEmojis(redis, 'arn:test', '10:30 AM');
    assert.strictEqual(result, '10:30 AM');
  }));

  results.push(await run('resolveEmojis() returns text unchanged when manifest is empty', async () => {
    const { resolveEmojis } = loadEmojiResolver();
    const redis = makeRedis({});
    const result = await resolveEmojis(redis, 'arn:test', 'hello :wave:');
    assert.strictEqual(result, 'hello :wave:');
  }));

  results.push(await run('resolveEmojis() replaces :name: with img tag when manifest has the name', async () => {
    const { resolveEmojis } = loadEmojiResolver();
    const redis = makeRedis({ wave: 'https://cdn/wave.png' });
    const result = await resolveEmojis(redis, 'arn:test', 'hello :wave:');
    assert.ok(result.includes('<img'), 'should contain an img tag');
    assert.ok(result.includes('https://cdn/wave.png'), 'should contain the emoji URL');
    assert.ok(result.includes('alt=":wave:"'), 'should include the original token as alt text');
    assert.ok(result.includes('class="chat-emoji"'), 'should have the chat-emoji class');
    assert.ok(!result.includes(':wave: ') && !result.startsWith(':wave:'), 'original token should be replaced');
  }));

  results.push(await run('resolveEmojis() replaces multiple tokens in one string', async () => {
    const { resolveEmojis } = loadEmojiResolver();
    const redis = makeRedis({ fire: 'https://cdn/fire.png', cool: 'https://cdn/cool.png' });
    const result = await resolveEmojis(redis, 'arn:test', ':fire: this is :cool:');
    assert.ok(result.includes('cdn/fire.png'), 'fire emoji should be resolved');
    assert.ok(result.includes('cdn/cool.png'), 'cool emoji should be resolved');
    // Token appears in alt attribute after replacement — verify it's wrapped in an img tag
    assert.ok(result.includes('class="chat-emoji"'), 'img tag should be present');
    // The raw text should not contain a bare ":fire: this" segment anymore
    assert.ok(!result.startsWith(':fire:'), 'text should not start with raw token');
  }));

  results.push(await run('resolveEmojis() leaves unresolved tokens unchanged', async () => {
    const { resolveEmojis } = loadEmojiResolver();
    const redis = makeRedis({ wave: 'https://cdn/wave.png' });
    const result = await resolveEmojis(redis, 'arn:test', ':wave: and :unknown:');
    assert.ok(result.includes('cdn/wave.png'), 'wave should be resolved');
    assert.ok(result.includes(':unknown:'), 'unknown token should remain as-is');
  }));

  results.push(await run('getManifest() fetches from Redis and caches the result', async () => {
    const { getManifest } = loadEmojiResolver();
    let callCount = 0;
    const redis = {
      hGetAll: async () => { callCount++; return { party: 'https://cdn/party.gif' }; },
    };
    const manifest = await getManifest(redis, 'arn:cached');
    assert.deepStrictEqual(manifest, { party: 'https://cdn/party.gif' });
    assert.strictEqual(callCount, 1);
    // Second call should use cache
    const manifest2 = await getManifest(redis, 'arn:cached');
    assert.deepStrictEqual(manifest2, { party: 'https://cdn/party.gif' });
    assert.strictEqual(callCount, 1, 'second call should use cache, not Redis');
  }));

  results.push(await run('getManifest() returns empty object on Redis error', async () => {
    const { getManifest } = loadEmojiResolver();
    const redis = makeRedis({}, { throwOnGet: true });
    const manifest = await getManifest(redis, 'arn:error');
    assert.deepStrictEqual(manifest, {});
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
