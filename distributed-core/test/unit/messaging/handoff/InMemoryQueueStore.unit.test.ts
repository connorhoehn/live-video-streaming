/**
 * Unit tests for InMemoryQueueStore — the ephemeral reference implementation
 * of the QueueStore interface. Covers FIFO ordering, ack removal, nack as
 * no-op, and snapshot semantics for drain().
 */

import { InMemoryQueueStore } from '../../../../src/messaging/handoff/InMemoryQueueStore';
import type { Hint } from '../../../../src/messaging/handoff/HintedHandoffStore';
import { newHintId } from '../../../../src/messaging/handoff/HintedHandoffStore';

function makeHint(target: string, body: string, ttlMs = 60_000): Hint {
  const now = Date.now();
  return {
    id: newHintId(),
    targetNodeId: target,
    enqueuedAt: now,
    expiresAt: now + ttlMs,
    payload: Buffer.from(body, 'utf8'),
  };
}

async function drainAll(store: InMemoryQueueStore): Promise<Hint[]> {
  const out: Hint[] = [];
  for await (const h of store.drain()) out.push(h);
  return out;
}

describe('InMemoryQueueStore', () => {
  it('records the targetNodeId for diagnostics', () => {
    const s = new InMemoryQueueStore('node-x');
    expect(s.targetNodeId).toBe('node-x');
  });

  it('returns size 0 when empty', async () => {
    const s = new InMemoryQueueStore('node-x');
    expect(await s.size()).toBe(0);
  });

  it('appends and drains in FIFO order', async () => {
    const s = new InMemoryQueueStore('node-x');
    const a = makeHint('node-x', 'a');
    const b = makeHint('node-x', 'b');
    const c = makeHint('node-x', 'c');
    await s.append(a);
    await s.append(b);
    await s.append(c);

    expect(await s.size()).toBe(3);
    const drained = await drainAll(s);
    expect(drained.map((h) => h.payload.toString('utf8'))).toEqual(['a', 'b', 'c']);
  });

  it('ack removes the hint from the store', async () => {
    const s = new InMemoryQueueStore('node-x');
    const a = makeHint('node-x', 'a');
    const b = makeHint('node-x', 'b');
    await s.append(a);
    await s.append(b);

    await s.ack(a.id);
    expect(await s.size()).toBe(1);

    const remaining = await drainAll(s);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(b.id);
  });

  it('ack on unknown id is a no-op', async () => {
    const s = new InMemoryQueueStore('node-x');
    await s.append(makeHint('node-x', 'a'));
    await s.ack('does-not-exist');
    expect(await s.size()).toBe(1);
  });

  it('nack leaves the hint in the store (re-yielded on next drain)', async () => {
    const s = new InMemoryQueueStore('node-x');
    const a = makeHint('node-x', 'a');
    await s.append(a);

    // First drain sees it.
    const first = await drainAll(s);
    expect(first.map((h) => h.id)).toEqual([a.id]);

    // Nack — should be a no-op, hint still present.
    await s.nack(a.id);
    expect(await s.size()).toBe(1);

    // Second drain still sees it.
    const second = await drainAll(s);
    expect(second.map((h) => h.id)).toEqual([a.id]);
  });

  it('drain() yields a snapshot — appends mid-iteration are not seen', async () => {
    const s = new InMemoryQueueStore('node-x');
    await s.append(makeHint('node-x', 'a'));
    await s.append(makeHint('node-x', 'b'));

    const seen: string[] = [];
    for await (const h of s.drain()) {
      seen.push(h.payload.toString('utf8'));
      // Append while iterating — must not appear in this iteration.
      if (seen.length === 1) {
        await s.append(makeHint('node-x', 'c-late'));
      }
    }
    expect(seen).toEqual(['a', 'b']);

    // The late-append IS visible on a fresh drain, though.
    const fresh = await drainAll(s);
    expect(fresh.map((h) => h.payload.toString('utf8'))).toEqual(['a', 'b', 'c-late']);
  });

  it('preserves FIFO order after interleaved appends and acks', async () => {
    const s = new InMemoryQueueStore('node-x');
    const hints = ['a', 'b', 'c', 'd', 'e'].map((p) => makeHint('node-x', p));
    for (const h of hints) await s.append(h);

    await s.ack(hints[1].id); // remove 'b'
    await s.ack(hints[3].id); // remove 'd'

    const remaining = await drainAll(s);
    expect(remaining.map((h) => h.payload.toString('utf8'))).toEqual(['a', 'c', 'e']);
  });

  it('different targets isolate their queues (separate instances)', async () => {
    const sx = new InMemoryQueueStore('node-x');
    const sy = new InMemoryQueueStore('node-y');
    await sx.append(makeHint('node-x', 'x1'));
    await sy.append(makeHint('node-y', 'y1'));

    expect(await sx.size()).toBe(1);
    expect(await sy.size()).toBe(1);

    await sx.ack((await drainAll(sx))[0].id);
    expect(await sx.size()).toBe(0);
    expect(await sy.size()).toBe(1);
  });
});
