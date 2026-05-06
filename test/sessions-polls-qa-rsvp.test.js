'use strict';

/**
 * Unit tests for polls, Q&A, captions, and RSVP services/endpoints (hub#1181, #1184, #1190, #1191, #1198).
 */

const assert = require('assert');
const PollService = require('../src/services/pollService');
const QAService = require('../src/services/qaService');
const RsvpService = require('../src/services/rsvpService');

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
  const store = new Map();
  const sets = new Map();
  const hashes = new Map();
  return {
    connected: true,
    client: {
      async hSet(key, fields) {
        if (!hashes.has(key)) hashes.set(key, {});
        Object.assign(hashes.get(key), fields);
      },
      async hGet(key, field) {
        const h = hashes.get(key);
        if (!h) return null;
        return field in h ? h[field] : null;
      },
      async hGetAll(key) { return hashes.get(key) || {}; },
      async sAdd(key, val) {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key).add(val);
      },
      async sRem(key, val) { if (sets.has(key)) sets.get(key).delete(val); },
      async sMembers(key) { return sets.has(key) ? [...sets.get(key)] : []; },
      async del(key) { store.delete(key); sets.delete(key); hashes.delete(key); },
      async set(key, value, _opts) { store.set(key, value); },
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async rPush() {},
      async lTrim() {},
      _store: store, _sets: sets, _hashes: hashes,
    },
  };
}

async function main() {
  const results = [];

  // ── PollService ──

  results.push(await run('polls: create with question + options', async () => {
    const redisMesh = mockRedis();
    const svc = new PollService({ redisMesh });
    const poll = await svc.create({ sessionId: 'ses_1', question: 'Favourite color?', options: ['Red', 'Blue', 'Green'] });
    assert.ok(poll.id.startsWith('poll_'));
    assert.strictEqual(poll.question, 'Favourite color?');
    assert.strictEqual(poll.options.length, 3);
    assert.strictEqual(poll.status, 'active');
    assert.strictEqual(poll.tally, null);
  }));

  results.push(await run('polls: rejects fewer than 2 options', async () => {
    const redisMesh = mockRedis();
    const svc = new PollService({ redisMesh });
    await assert.rejects(
      () => svc.create({ sessionId: 'ses_1', question: 'Q?', options: ['Only one'] }),
      /2–6/
    );
  }));

  results.push(await run('polls: cast vote records choice', async () => {
    const redisMesh = mockRedis();
    const svc = new PollService({ redisMesh });
    const poll = await svc.create({ sessionId: 'ses_1', question: 'Vote?', options: ['Yes', 'No'] });
    const result = await svc.vote({ pollId: poll.id, userId: 'u1', optionId: '0' });
    assert.strictEqual(result.optionId, '0');
  }));

  results.push(await run('polls: prevents double voting', async () => {
    const redisMesh = mockRedis();
    const svc = new PollService({ redisMesh });
    const poll = await svc.create({ sessionId: 'ses_1', question: 'Vote?', options: ['Yes', 'No'] });
    await svc.vote({ pollId: poll.id, userId: 'u1', optionId: '0' });
    await assert.rejects(
      () => svc.vote({ pollId: poll.id, userId: 'u1', optionId: '1' }),
      /already voted/
    );
  }));

  results.push(await run('polls: close returns tally', async () => {
    const redisMesh = mockRedis();
    const svc = new PollService({ redisMesh });
    const poll = await svc.create({ sessionId: 'ses_1', question: 'Vote?', options: ['A', 'B'] });
    await svc.vote({ pollId: poll.id, userId: 'u1', optionId: '0' });
    await svc.vote({ pollId: poll.id, userId: 'u2', optionId: '0' });
    await svc.vote({ pollId: poll.id, userId: 'u3', optionId: '1' });
    const closed = await svc.close(poll.id);
    assert.strictEqual(closed.status, 'closed');
    const tallyById = Object.fromEntries(closed.tally.map(t => [t.id, t.votes]));
    assert.strictEqual(tallyById['0'], 2);
    assert.strictEqual(tallyById['1'], 1);
  }));

  results.push(await run('polls: cannot close an already-closed poll', async () => {
    const redisMesh = mockRedis();
    const svc = new PollService({ redisMesh });
    const poll = await svc.create({ sessionId: 'ses_1', question: 'Vote?', options: ['A', 'B'] });
    await svc.close(poll.id);
    await assert.rejects(() => svc.close(poll.id), /already closed/);
  }));

  results.push(await run('polls: listBySession returns all polls', async () => {
    const redisMesh = mockRedis();
    const svc = new PollService({ redisMesh });
    await svc.create({ sessionId: 'ses_1', question: 'Q1?', options: ['A', 'B'] });
    await svc.create({ sessionId: 'ses_1', question: 'Q2?', options: ['X', 'Y'] });
    const polls = await svc.listBySession('ses_1');
    assert.strictEqual(polls.length, 2);
  }));

  // ── QAService ──

  results.push(await run('qa: submit question creates record', async () => {
    const redisMesh = mockRedis();
    const svc = new QAService({ redisMesh });
    const q = await svc.submit({ sessionId: 'ses_2', userId: 'u1', text: 'What is the plan?' });
    assert.ok(q.id.startsWith('q_'));
    assert.strictEqual(q.status, 'PENDING');
    assert.strictEqual(q.text, 'What is the plan?');
  }));

  results.push(await run('qa: rejects text over 500 chars', async () => {
    const redisMesh = mockRedis();
    const svc = new QAService({ redisMesh });
    await assert.rejects(
      () => svc.submit({ sessionId: 'ses_2', userId: 'u1', text: 'x'.repeat(501) }),
      /500 chars/
    );
  }));

  results.push(await run('qa: rate limit blocks second question within 30s', async () => {
    const redisMesh = mockRedis();
    const svc = new QAService({ redisMesh });
    await svc.submit({ sessionId: 'ses_2', userId: 'u1', text: 'First question' });
    await assert.rejects(
      () => svc.submit({ sessionId: 'ses_2', userId: 'u1', text: 'Second question too fast' }),
      /rate limit/
    );
  }));

  results.push(await run('qa: updateStatus transitions correctly', async () => {
    const redisMesh = mockRedis();
    const svc = new QAService({ redisMesh });
    const q = await svc.submit({ sessionId: 'ses_2', userId: 'u1', text: 'Will you answer this?' });
    const updated = await svc.updateStatus('ses_2', q.id, 'ANSWERING');
    assert.strictEqual(updated.status, 'ANSWERING');
    const answered = await svc.updateStatus('ses_2', q.id, 'ANSWERED');
    assert.strictEqual(answered.status, 'ANSWERED');
  }));

  results.push(await run('qa: rejects invalid status', async () => {
    const redisMesh = mockRedis();
    const svc = new QAService({ redisMesh });
    const q = await svc.submit({ sessionId: 'ses_2', userId: 'u1', text: 'Test question' });
    await assert.rejects(
      () => svc.updateStatus('ses_2', q.id, 'INVALID'),
      /invalid status/
    );
  }));

  results.push(await run('qa: list returns all questions for session', async () => {
    const redisMesh = mockRedis();
    const svc = new QAService({ redisMesh });
    await svc.submit({ sessionId: 'ses_2', userId: 'u1', text: 'Q1' });
    // u2 does NOT hit rate limit (different user)
    await svc.submit({ sessionId: 'ses_2', userId: 'u2', text: 'Q2' });
    const list = await svc.list('ses_2');
    assert.strictEqual(list.length, 2);
  }));

  results.push(await run('qa: list filters by status', async () => {
    const redisMesh = mockRedis();
    const svc = new QAService({ redisMesh });
    const q = await svc.submit({ sessionId: 'ses_2', userId: 'u1', text: 'Q1' });
    await svc.updateStatus('ses_2', q.id, 'ANSWERED');
    const pending = await svc.list('ses_2', 'PENDING');
    const answered = await svc.list('ses_2', 'ANSWERED');
    assert.strictEqual(pending.length, 0);
    assert.strictEqual(answered.length, 1);
  }));

  // ── RsvpService ──

  results.push(await run('rsvp: upsert creates record with going status', async () => {
    const redisMesh = mockRedis();
    const svc = new RsvpService({ redisMesh });
    const r = await svc.upsert({ sessionId: 'ses_3', userId: 'u1', status: 'going' });
    assert.strictEqual(r.status, 'going');
    assert.strictEqual(r.userId, 'u1');
  }));

  results.push(await run('rsvp: upsert is idempotent (updates existing)', async () => {
    const redisMesh = mockRedis();
    const svc = new RsvpService({ redisMesh });
    await svc.upsert({ sessionId: 'ses_3', userId: 'u1', status: 'going' });
    const r2 = await svc.upsert({ sessionId: 'ses_3', userId: 'u1', status: 'interested' });
    assert.strictEqual(r2.status, 'interested');
    const list = await svc.list('ses_3');
    assert.strictEqual(list.length, 1);
  }));

  results.push(await run('rsvp: rejects invalid status', async () => {
    const redisMesh = mockRedis();
    const svc = new RsvpService({ redisMesh });
    await assert.rejects(
      () => svc.upsert({ sessionId: 'ses_3', userId: 'u1', status: 'maybe' }),
      /invalid status/
    );
  }));

  results.push(await run('rsvp: remove deletes record from index', async () => {
    const redisMesh = mockRedis();
    const svc = new RsvpService({ redisMesh });
    await svc.upsert({ sessionId: 'ses_3', userId: 'u1', status: 'going' });
    await svc.remove('ses_3', 'u1');
    const list = await svc.list('ses_3');
    assert.strictEqual(list.length, 0);
  }));

  results.push(await run('rsvp: list returns multiple attendees', async () => {
    const redisMesh = mockRedis();
    const svc = new RsvpService({ redisMesh });
    await svc.upsert({ sessionId: 'ses_3', userId: 'u1', status: 'going' });
    await svc.upsert({ sessionId: 'ses_3', userId: 'u2', status: 'interested' });
    await svc.upsert({ sessionId: 'ses_3', userId: 'u3', status: 'going' });
    const list = await svc.list('ses_3');
    assert.strictEqual(list.length, 3);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
