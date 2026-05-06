'use strict';

/**
 * Unit tests for src/ws/streamEvents.js (StreamEventsHub)
 *
 *   - subscribe() adds socket to the arn subscriber set
 *   - subscribe() creates a new set when arn not yet tracked
 *   - subscribe() is a no-op when arn is falsy
 *   - subscribe() is a no-op when socket is falsy
 *   - unsubscribe() removes socket from set
 *   - unsubscribe() deletes the arn entry when set becomes empty
 *   - unsubscribe() is a no-op when arn has no subscribers
 *   - unsubscribeAll() removes a socket from every subscribed channel
 *   - unsubscribeAll() cleans up empty sets
 *   - emit() calls socket.emit() with the correct message shape
 *   - emit() is a no-op when no subscribers for the arn
 *   - emit() catches socket.emit() errors silently
 *   - emit() emits to multiple sockets for the same arn
 *   - subscriberCount() returns the number of subscribers for an arn
 *   - subscriberCount() returns 0 for an unknown arn
 */

const assert = require('assert');
const StreamEventsHub = require('../src/ws/streamEvents');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function makeSocket() {
  const emitted = [];
  return {
    emit: (event, data) => { emitted.push({ event, data }); },
    _emitted: emitted,
  };
}

function makeThrowingSocket() {
  return {
    emit: () => { throw new Error('socket disconnected'); },
  };
}

async function main() {
  const results = [];

  results.push(await run('subscribe() adds socket to arn subscriber set', async () => {
    const hub = new StreamEventsHub();
    const sock = makeSocket();
    hub.subscribe('arn:test', sock);
    assert.strictEqual(hub.subscriberCount('arn:test'), 1);
  }));

  results.push(await run('subscribe() creates new set when arn not yet tracked', async () => {
    const hub = new StreamEventsHub();
    assert.strictEqual(hub.subscriberCount('arn:new'), 0);
    hub.subscribe('arn:new', makeSocket());
    assert.strictEqual(hub.subscriberCount('arn:new'), 1);
  }));

  results.push(await run('subscribe() is a no-op when arn is falsy', async () => {
    const hub = new StreamEventsHub();
    hub.subscribe(null, makeSocket()); // should not throw
    hub.subscribe('', makeSocket());
    assert.strictEqual(hub.subs.size, 0, 'no entries should be created for falsy arn');
  }));

  results.push(await run('subscribe() is a no-op when socket is falsy', async () => {
    const hub = new StreamEventsHub();
    hub.subscribe('arn:test', null); // should not throw
    assert.strictEqual(hub.subscriberCount('arn:test'), 0);
  }));

  results.push(await run('unsubscribe() removes socket from set', async () => {
    const hub = new StreamEventsHub();
    const sock = makeSocket();
    hub.subscribe('arn:test', sock);
    const other = makeSocket();
    hub.subscribe('arn:test', other);
    hub.unsubscribe('arn:test', sock);
    assert.strictEqual(hub.subscriberCount('arn:test'), 1);
  }));

  results.push(await run('unsubscribe() deletes arn entry when set becomes empty', async () => {
    const hub = new StreamEventsHub();
    const sock = makeSocket();
    hub.subscribe('arn:solo', sock);
    hub.unsubscribe('arn:solo', sock);
    assert.strictEqual(hub.subs.has('arn:solo'), false, 'empty set should be removed');
    assert.strictEqual(hub.subscriberCount('arn:solo'), 0);
  }));

  results.push(await run('unsubscribe() is a no-op when arn has no subscribers', async () => {
    const hub = new StreamEventsHub();
    hub.unsubscribe('arn:unknown', makeSocket()); // should not throw
  }));

  results.push(await run('unsubscribeAll() removes socket from every subscribed channel', async () => {
    const hub = new StreamEventsHub();
    const sock = makeSocket();
    hub.subscribe('arn:a', sock);
    hub.subscribe('arn:b', sock);
    hub.subscribe('arn:c', sock);
    const bystander = makeSocket();
    hub.subscribe('arn:a', bystander);
    hub.unsubscribeAll(sock);
    assert.strictEqual(hub.subscriberCount('arn:a'), 1, 'bystander should remain');
    assert.strictEqual(hub.subscriberCount('arn:b'), 0);
    assert.strictEqual(hub.subscriberCount('arn:c'), 0);
  }));

  results.push(await run('unsubscribeAll() removes empty sets from the map', async () => {
    const hub = new StreamEventsHub();
    const sock = makeSocket();
    hub.subscribe('arn:only', sock);
    hub.unsubscribeAll(sock);
    assert.strictEqual(hub.subs.has('arn:only'), false, 'empty sets should be cleaned up');
  }));

  results.push(await run('emit() calls socket.emit with correct message shape', async () => {
    const hub = new StreamEventsHub();
    const sock = makeSocket();
    hub.subscribe('arn:chan', sock);
    hub.emit('arn:chan', 'producer.added', { producerId: 'p-1' });
    assert.strictEqual(sock._emitted.length, 1);
    const { event, data } = sock._emitted[0];
    assert.strictEqual(event, 'stream-event');
    assert.strictEqual(data.type, 'producer.added');
    assert.strictEqual(data.channelArn, 'arn:chan');
    assert.deepStrictEqual(data.data, { producerId: 'p-1' });
    assert.ok(typeof data.occurredAt === 'string', 'occurredAt should be an ISO string');
  }));

  results.push(await run('emit() is a no-op when no subscribers for the arn', async () => {
    const hub = new StreamEventsHub();
    hub.emit('arn:empty', 'participant.joined', {}); // should not throw
  }));

  results.push(await run('emit() catches socket.emit() errors silently', async () => {
    const hub = new StreamEventsHub();
    hub.subscribe('arn:err', makeThrowingSocket());
    hub.emit('arn:err', 'participant.left', {}); // should not throw
  }));

  results.push(await run('emit() sends to all sockets subscribed to the arn', async () => {
    const hub = new StreamEventsHub();
    const sock1 = makeSocket();
    const sock2 = makeSocket();
    const sock3 = makeSocket();
    hub.subscribe('arn:multi', sock1);
    hub.subscribe('arn:multi', sock2);
    hub.subscribe('arn:multi', sock3);
    hub.emit('arn:multi', 'participant.joined', { userId: 'u-1' });
    assert.strictEqual(sock1._emitted.length, 1);
    assert.strictEqual(sock2._emitted.length, 1);
    assert.strictEqual(sock3._emitted.length, 1);
  }));

  results.push(await run('emit() uses empty object as data when payload is not provided', async () => {
    const hub = new StreamEventsHub();
    const sock = makeSocket();
    hub.subscribe('arn:data', sock);
    hub.emit('arn:data', 'producer.removed');
    assert.deepStrictEqual(sock._emitted[0].data.data, {});
  }));

  results.push(await run('subscriberCount() returns correct count', async () => {
    const hub = new StreamEventsHub();
    hub.subscribe('arn:cnt', makeSocket());
    hub.subscribe('arn:cnt', makeSocket());
    hub.subscribe('arn:cnt', makeSocket());
    assert.strictEqual(hub.subscriberCount('arn:cnt'), 3);
  }));

  results.push(await run('subscriberCount() returns 0 for unknown arn', async () => {
    const hub = new StreamEventsHub();
    assert.strictEqual(hub.subscriberCount('arn:unknown'), 0);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
