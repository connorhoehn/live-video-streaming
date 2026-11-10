/**
 * RedisMeshState keeps ONE client object for the life of the process.
 *
 * A pod that boots while Redis is unreachable used to keep a dead client:
 * connect() rejected, a retry loop built a NEW client and gave up after 30
 * tries, and every holder of the original reference (ChannelRouter's lease
 * stores) stayed on the closed one. These tests run node-redis against a
 * minimal in-process RESP server on a port that starts closed:
 *   - connect() returns within its bounded wait with connected === false
 *   - when the server appears, the SAME client object becomes ready and
 *     serves commands — including commands issued while it was down
 *   - after a mid-life drop it reconnects, again on the same object
 *   - disconnect() stops the reconnect loop
 *
 * Run: node --test test/services/redis-mesh-state-reconnect.test.js
 */

'use strict';

const assert = require('assert');
const net = require('net');
const { describe, it } = require('node:test');
const RedisMeshState = require('../../src/services/redis-mesh-state');

/** Parse complete RESP arrays out of `buf`; returns [commands, rest]. */
function parseCommands(buf) {
  const cmds = [];
  let i = 0;
  for (;;) {
    if (buf[i] !== '*') break;
    const nl = buf.indexOf('\r\n', i);
    if (nl === -1) break;
    const n = parseInt(buf.slice(i + 1, nl), 10);
    let j = nl + 2;
    const args = [];
    let complete = true;
    for (let k = 0; k < n; k++) {
      const l = buf.indexOf('\r\n', j);
      if (l === -1 || buf[j] !== '$') { complete = false; break; }
      const len = parseInt(buf.slice(j + 1, l), 10);
      if (buf.length < l + 2 + len + 2) { complete = false; break; }
      args.push(buf.slice(l + 2, l + 2 + len));
      j = l + 2 + len + 2;
    }
    if (!complete) break;
    cmds.push(args);
    i = j;
  }
  return [cmds, buf.slice(i)];
}

/** Minimal RESP server: PING → PONG, GET → stored value, SET → OK, else OK. */
function startFakeRedis(port, store = new Map()) {
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let pending = '';
    sock.on('data', (d) => {
      pending += d.toString('latin1');
      const [cmds, rest] = parseCommands(pending);
      pending = rest;
      for (const [name, ...args] of cmds) {
        const cmd = String(name).toUpperCase();
        if (cmd === 'PING') sock.write('+PONG\r\n');
        else if (cmd === 'SET') { store.set(args[0], args[1]); sock.write('+OK\r\n'); }
        else if (cmd === 'GET') {
          const v = store.get(args[0]);
          sock.write(v == null ? '$-1\r\n' : `$${Buffer.byteLength(v)}\r\n${v}\r\n`);
        } else sock.write('+OK\r\n');
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({
      store,
      stop: () => new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
    }));
  });
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitUntil(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('RedisMeshState reconnect', () => {
  it('boots without Redis, then recovers on the same client object', async () => {
    const port = await freePort();
    const mesh = new RedisMeshState({
      nodeId: 'reconnect-test',
      redisUrl: `redis://127.0.0.1:${port}`,
      initialConnectWaitMs: 300,
    });

    const started = Date.now();
    await mesh.connect(); // must not reject or hang
    assert.ok(Date.now() - started < 2000, 'connect() returns after its bounded wait');
    assert.strictEqual(mesh.connected, false);
    const held = mesh.client; // what ChannelRouter captures at boot
    assert.ok(held, 'client exists even though Redis is down');

    // A command issued while Redis is down waits for the reconnect.
    const queuedSet = held.set('k', 'v');

    const fake = await startFakeRedis(port);
    try {
      await waitUntil(() => mesh.connected, 8000, 'first ready');
      assert.strictEqual(mesh.client, held, 'same client object after recovery');
      await queuedSet;
      assert.strictEqual(fake.store.get('k'), 'v');
      assert.strictEqual(await held.ping(), 'PONG');

      // Mid-life drop: the same object reconnects again.
      await fake.stop();
      await waitUntil(() => !mesh.connected, 5000, 'disconnect noticed');
      const fake2 = await startFakeRedis(port, fake.store);
      try {
        await waitUntil(() => mesh.connected, 8000, 'second ready');
        assert.strictEqual(mesh.client, held, 'same client object after a mid-life drop');
        assert.strictEqual(await held.get('k'), 'v');
      } finally {
        await mesh.disconnect();
        await fake2.stop();
      }
    } finally {
      if (mesh.client && mesh.client.isOpen) await mesh.disconnect();
      await fake.stop().catch(() => {});
    }
  });

  it('disconnect() during the outage stops the reconnect loop', async () => {
    const port = await freePort();
    const mesh = new RedisMeshState({
      nodeId: 'reconnect-stop', redisUrl: `redis://127.0.0.1:${port}`, initialConnectWaitMs: 100,
    });
    await mesh.connect();
    assert.strictEqual(mesh.connected, false);
    await mesh.disconnect();
    assert.strictEqual(mesh.client.isOpen, false);
    // If the loop were still running, node:test would report this file as
    // hanging; nothing else to assert.
  });

  it('backoff is capped and never gives up', () => {
    const d = RedisMeshState.reconnectDelayMs;
    assert.strictEqual(d(0), 250);
    assert.strictEqual(d(1), 500);
    assert.strictEqual(d(5), 5000);
    assert.strictEqual(d(1000), 5000);
    assert.strictEqual(typeof d(1e6), 'number');
  });
});
