'use strict';

/**
 * Unit tests for src/services/agentParticipant.js (hub#1235)
 *   - create(): shape, custom/auto agentId
 *   - join(): presence:update/active broadcast, idempotency
 *   - leave(): presence:update/left broadcast, timer cleanup, idempotency
 */

const assert = require('assert');
const { create } = require('../src/services/agentParticipant');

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

function makeChatHub() {
  const sent = [];
  return {
    sent,
    sendMessage: async (opts) => { sent.push(opts); return {}; },
  };
}

async function main() {
  const results = [];

  results.push(await run('create: returns expected shape with default displayName', () => {
    const hub = makeChatHub();
    const ap = create(hub, 'arn:1', {});
    assert.ok(ap.id, 'has id');
    assert.strictEqual(ap.displayName, 'AI Assistant');
    assert.strictEqual(ap.type, 'agent');
    assert.strictEqual(typeof ap.join, 'function');
    assert.strictEqual(typeof ap.leave, 'function');
  }));

  results.push(await run('create: uses custom agentId when provided', () => {
    const hub = makeChatHub();
    const ap = create(hub, 'arn:1', { agentId: 'my-bot', displayName: 'My Bot' });
    assert.strictEqual(ap.id, 'my-bot');
    assert.strictEqual(ap.displayName, 'My Bot');
  }));

  results.push(await run('create: auto-generates id when agentId omitted', () => {
    const hub = makeChatHub();
    const ap1 = create(hub, 'arn:1', {});
    const ap2 = create(hub, 'arn:1', {});
    assert.ok(ap1.id.startsWith('agent-'), `expected agent- prefix, got ${ap1.id}`);
    assert.notStrictEqual(ap1.id, ap2.id, 'ids should be unique');
  }));

  results.push(await run('join: sends presence:update with status=active', async () => {
    const hub = makeChatHub();
    const ap = create(hub, 'arn:chan', { agentId: 'bot-1', displayName: 'Bot' });
    await ap.join();
    await ap.leave(); // cleanup timer
    assert.strictEqual(hub.sent.length, 2); // join + leave
    const joinMsg = hub.sent[0];
    assert.strictEqual(joinMsg.arn, 'arn:chan');
    assert.strictEqual(joinMsg.userInfo.userId, 'bot-1');
    assert.strictEqual(joinMsg.userInfo.attributes.role, 'agent');
    assert.strictEqual(joinMsg.userInfo.attributes.type, 'agent');
    assert.strictEqual(joinMsg.attributes.event, 'presence:update');
    assert.strictEqual(joinMsg.attributes.status, 'active');
  }));

  results.push(await run('join: is idempotent — second call is no-op', async () => {
    const hub = makeChatHub();
    const ap = create(hub, 'arn:2', { agentId: 'bot-2' });
    await ap.join();
    await ap.join(); // should be no-op
    await ap.leave();
    // Only 1 join presence message + 1 leave
    assert.strictEqual(hub.sent.filter(m => m.attributes.status === 'active').length, 1);
  }));

  results.push(await run('leave: sends presence:update with status=left', async () => {
    const hub = makeChatHub();
    const ap = create(hub, 'arn:3', { agentId: 'bot-3' });
    await ap.join();
    await ap.leave();
    const leaveMsg = hub.sent[hub.sent.length - 1];
    assert.strictEqual(leaveMsg.attributes.status, 'left');
  }));

  results.push(await run('leave: is idempotent when not joined', async () => {
    const hub = makeChatHub();
    const ap = create(hub, 'arn:4', { agentId: 'bot-4' });
    await ap.leave(); // no-op, not joined
    assert.strictEqual(hub.sent.length, 0, 'no messages when not joined');
  }));

  results.push(await run('leave: clears heartbeat timer (process can exit)', async () => {
    const hub = makeChatHub();
    const ap = create(hub, 'arn:5', { agentId: 'bot-5' });
    await ap.join();
    await ap.leave();
    // If the timer were not cleared the process would hang. This test passes
    // only if the timer is properly cleared (Node exits cleanly after main()).
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
