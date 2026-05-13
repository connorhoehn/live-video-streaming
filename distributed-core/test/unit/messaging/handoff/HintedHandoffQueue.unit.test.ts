/**
 * Unit tests for HintedHandoffQueue (Phase F4 / v0.9.0).
 *
 * Covers in-memory and durable (dataDir) modes, ack/nack semantics, queue-
 * full eviction, expiration, and crash-recovery via re-open.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { HintedHandoffQueue } from '../../../../src/messaging/handoff/HintedHandoffQueue';

async function makeTmpDir(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'hh-queue-'));
}

describe('HintedHandoffQueue (in-memory)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('enqueues and drains a hint in FIFO order', async () => {
    const q = new HintedHandoffQueue();
    await q.start();

    const id1 = await q.enqueue('node-x', 'hello-1');
    const id2 = await q.enqueue('node-x', 'hello-2');

    expect(q.sizeFor('node-x')).toBe(2);
    expect(q.size()).toBe(2);

    const drained: string[] = [];
    for await (const h of q.drain('node-x')) {
      drained.push(h.payload.toString('utf8'));
      await q.ack(h.id);
    }
    expect(drained).toEqual(['hello-1', 'hello-2']);
    expect(q.sizeFor('node-x')).toBe(0);

    // Sanity check — both ids now resolve to nothing.
    await q.ack(id1);
    await q.ack(id2);

    await q.stop();
  });

  it('nack leaves the hint in the queue for retry', async () => {
    const q = new HintedHandoffQueue();
    await q.start();
    const id = await q.enqueue('node-x', 'retry-me');

    const it = q.drain('node-x')[Symbol.asyncIterator]();
    const first = await it.next();
    expect(first.done).toBe(false);
    expect(first.value!.id).toBe(id);

    await q.nack(first.value!.id);
    expect(q.sizeFor('node-x')).toBe(1);

    // Subsequent drain re-yields it.
    const it2 = q.drain('node-x')[Symbol.asyncIterator]();
    const second = await it2.next();
    expect(second.value!.id).toBe(id);

    await q.ack(second.value!.id);
    expect(q.sizeFor('node-x')).toBe(0);

    await q.stop();
  });

  it('drops oldest and emits queue-full when over maxQueueDepth', async () => {
    const q = new HintedHandoffQueue({ maxQueueDepth: 3 });
    await q.start();

    const fired: any[] = [];
    q.on('queue-full', (e) => fired.push(e));

    await q.enqueue('node-x', 'a');
    await q.enqueue('node-x', 'b');
    await q.enqueue('node-x', 'c');
    await q.enqueue('node-x', 'd'); // evicts 'a'

    expect(q.sizeFor('node-x')).toBe(3);
    expect(fired).toHaveLength(1);
    expect(fired[0].targetNodeId).toBe('node-x');
    expect(fired[0].dropped.payload.toString('utf8')).toBe('a');

    await q.stop();
  });

  it('expires hints past retentionMs and emits hint-expired', async () => {
    const q = new HintedHandoffQueue({ retentionMs: 50 });
    await q.start();

    const fired: any[] = [];
    q.on('hint-expired', (h) => fired.push(h));

    await q.enqueue('node-x', 'will-die');
    expect(q.sizeFor('node-x')).toBe(1);

    // Wait past retention + sweep cycle.
    await jest.advanceTimersByTimeAsync(200);

    expect(q.sizeFor('node-x')).toBe(0);
    expect(fired.length).toBeGreaterThanOrEqual(1);
    expect(fired[0].payload.toString('utf8')).toBe('will-die');

    await q.stop();
  }, 5000);

  it('drain skips already-in-flight hints and respects maxInFlightPerTarget', async () => {
    const q = new HintedHandoffQueue({ maxInFlightPerTarget: 2 });
    await q.start();

    await q.enqueue('node-x', 'p1');
    await q.enqueue('node-x', 'p2');
    await q.enqueue('node-x', 'p3');

    const it = q.drain('node-x')[Symbol.asyncIterator]();
    const first = await it.next();
    const second = await it.next();
    expect(first.done).toBe(false);
    expect(second.done).toBe(false);

    // Third call would block — race it against a setTimeout-driven ack.
    const thirdPromise = it.next();
    setTimeout(() => { void q.ack(first.value!.id); }, 20);
    await jest.advanceTimersByTimeAsync(20);
    const third = await thirdPromise;
    expect(third.done).toBe(false);

    await q.ack(second.value!.id);
    await q.ack(third.value!.id);

    await q.stop();
  });

  it('size and sizeFor are zero before enqueue and on unknown target', () => {
    const q = new HintedHandoffQueue();
    expect(q.size()).toBe(0);
    expect(q.sizeFor('nobody')).toBe(0);
  });

  it('throws when enqueue is called before start()', async () => {
    const q = new HintedHandoffQueue();
    await expect(q.enqueue('node-x', 'oops')).rejects.toThrow(/not started/i);
  });
});

describe('HintedHandoffQueue (durable, dataDir)', () => {
  let dir: string;

  beforeEach(async () => {
    jest.useFakeTimers();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hh-q-d-'));
  });

  afterEach(async () => {
    jest.useRealTimers();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('persists enqueued hints across a restart (no stop)', async () => {
    const q1 = new HintedHandoffQueue({ dataDir: dir });
    await q1.start();
    for (let i = 0; i < 5; i++) {
      await q1.enqueue('node-x', `hint-${i}`);
    }
    // Simulate a producer crash: do NOT call stop.

    const q2 = new HintedHandoffQueue({ dataDir: dir });
    await q2.start();
    expect(q2.sizeFor('node-x')).toBe(5);

    const drained: string[] = [];
    for await (const h of q2.drain('node-x')) {
      drained.push(h.payload.toString('utf8'));
      await q2.ack(h.id);
    }
    expect(drained.sort()).toEqual(['hint-0', 'hint-1', 'hint-2', 'hint-3', 'hint-4']);
    expect(q2.sizeFor('node-x')).toBe(0);

    await q2.stop();
  });

  it('ack durably removes the hint (next reload sees fewer)', async () => {
    const q1 = new HintedHandoffQueue({ dataDir: dir });
    await q1.start();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(await q1.enqueue('node-x', `hint-${i}`));
    }
    await q1.ack(ids[1]);
    await q1.stop();

    const q2 = new HintedHandoffQueue({ dataDir: dir });
    await q2.start();
    expect(q2.sizeFor('node-x')).toBe(2);
    const remaining: string[] = [];
    for await (const h of q2.drain('node-x')) {
      remaining.push(h.payload.toString('utf8'));
      await q2.ack(h.id);
    }
    expect(remaining.sort()).toEqual(['hint-0', 'hint-2']);
    await q2.stop();
  });

  it('does not lose hints when the process crashes after enqueue resolves', async () => {
    // The contract is: enqueue() resolves only after fsync. We emulate a
    // crash by simply abandoning the instance (no stop() call).
    const q1 = new HintedHandoffQueue({ dataDir: dir });
    await q1.start();
    await q1.enqueue('node-x', 'crash-survivor');
    // No stop() — simulates SIGKILL.

    const q2 = new HintedHandoffQueue({ dataDir: dir });
    await q2.start();
    expect(q2.sizeFor('node-x')).toBe(1);
    await q2.stop();
  });

  it('ignores files that do not match handoff-*.log', async () => {
    await fs.writeFile(path.join(dir, 'random.txt'), 'not-a-handoff-file');
    const q = new HintedHandoffQueue({ dataDir: dir });
    await q.start();
    expect(q.size()).toBe(0);
    await q.stop();
  });

  it('drops on-disk hints whose expiresAt has passed at recovery time', async () => {
    const q1 = new HintedHandoffQueue({ dataDir: dir, retentionMs: 50 });
    await q1.start();
    await q1.enqueue('node-x', 'will-expire');
    await q1.stop();

    // Wait past retention.
    await jest.advanceTimersByTimeAsync(100);

    const q2 = new HintedHandoffQueue({ dataDir: dir, retentionMs: 50 });
    await q2.start();
    expect(q2.sizeFor('node-x')).toBe(0);
    await q2.stop();
  }, 5000);
});
