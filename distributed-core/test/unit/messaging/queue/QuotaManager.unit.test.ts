/**
 * Unit tests for the per-identity quota manager (T14 / library-expansion-3).
 *
 * Coverage:
 *   - setQuota / clearQuota / getQuota / listQuotas
 *   - checkProduce: unknown identity → allow; no produce limit → allow;
 *     under capacity → consume + allow; over capacity → deny with retryAfterMs
 *   - checkConsume: symmetrical to checkProduce
 *   - count > burst → deny with retryAfterMs (request bigger than bucket)
 *   - refill over time honors injected clock
 *   - per-identity buckets isolate (one over-quota doesn't affect another)
 *   - recordStorage: no limit → allow + track; under limit → allow + track;
 *     over limit → deny + counter unchanged
 *   - releaseStorage: floors at 0; ignores unknown identity
 *   - getUsage: tokens reflect refill; storageBytes reflects records
 *   - setQuota validation (msgsPerSec > 0; burst > 0)
 *   - recordStorage rejects negative delta
 */

import {
  InMemoryQuotaManager,
  type QuotaManager,
} from '../../../../src/messaging/queue';

describe('InMemoryQuotaManager (T14) — setQuota / clearQuota / get / list', () => {
  it('setQuota stores limits; getQuota returns them', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('tenant-a', { produceMsgsPerSec: 100, storageBytes: 1_024 });
    expect(await qm.getQuota('tenant-a')).toEqual({
      produceMsgsPerSec: 100,
      storageBytes: 1_024,
    });
  });

  it('getQuota returns null for unknown identity', async () => {
    const qm = new InMemoryQuotaManager();
    expect(await qm.getQuota('ghost')).toBeNull();
  });

  it('setQuota replaces prior limits and resets buckets', async () => {
    let now = 0;
    const qm = new InMemoryQuotaManager({ now: () => now });
    await qm.setQuota('a', { produceMsgsPerSec: 10 });
    // Drain the bucket.
    await qm.checkProduce('a', 10);
    // Reset by setQuota — fresh full bucket.
    await qm.setQuota('a', { produceMsgsPerSec: 5 });
    const usage = await qm.getUsage('a');
    expect(usage?.produceTokensAvailable).toBe(5);
  });

  it('clearQuota removes the identity entirely', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { produceMsgsPerSec: 10 });
    await qm.clearQuota('a');
    expect(await qm.getQuota('a')).toBeNull();
    // After clear, checkProduce on unknown → allow.
    expect((await qm.checkProduce('a', 1)).allowed).toBe(true);
  });

  it('listQuotas returns all rows', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { produceMsgsPerSec: 10 });
    await qm.setQuota('b', { storageBytes: 2_048 });
    const rows = await qm.listQuotas();
    expect(rows.map((r) => r.identity).sort()).toEqual(['a', 'b']);
  });

  it('rejects msgsPerSec <= 0', async () => {
    const qm = new InMemoryQuotaManager();
    await expect(qm.setQuota('a', { produceMsgsPerSec: 0 })).rejects.toThrow();
    await expect(qm.setQuota('a', { produceMsgsPerSec: -10 })).rejects.toThrow();
  });

  it('rejects burst <= 0', async () => {
    const qm = new InMemoryQuotaManager();
    await expect(
      qm.setQuota('a', { produceMsgsPerSec: 10, produceBurst: 0 }),
    ).rejects.toThrow();
  });
});

describe('InMemoryQuotaManager (T14) — checkProduce / checkConsume', () => {
  it('unknown identity → allow', async () => {
    const qm = new InMemoryQuotaManager();
    expect((await qm.checkProduce('ghost', 5)).allowed).toBe(true);
    expect((await qm.checkConsume('ghost', 5)).allowed).toBe(true);
  });

  it('no limit on dimension → allow', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { storageBytes: 100 }); // no rate limits
    expect((await qm.checkProduce('a', 1_000)).allowed).toBe(true);
    expect((await qm.checkConsume('a', 1_000)).allowed).toBe(true);
  });

  it('under-capacity → allow + consumes tokens', async () => {
    let now = 0;
    const qm = new InMemoryQuotaManager({ now: () => now });
    await qm.setQuota('a', { produceMsgsPerSec: 10 });
    expect((await qm.checkProduce('a', 5)).allowed).toBe(true);
    const usage = await qm.getUsage('a');
    expect(usage?.produceTokensAvailable).toBe(5);
  });

  it('over-capacity → deny with retryAfterMs', async () => {
    let now = 0;
    const qm = new InMemoryQuotaManager({ now: () => now });
    await qm.setQuota('a', { produceMsgsPerSec: 10 });
    // Drain the bucket.
    await qm.checkProduce('a', 10);
    const result = await qm.checkProduce('a', 5);
    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBeGreaterThan(0);
    // 5 tokens at 10/sec = 500ms.
    expect(result.retryAfterMs).toBe(500);
  });

  it('count > burst → deny with theoretical retryAfter', async () => {
    let now = 0;
    const qm = new InMemoryQuotaManager({ now: () => now });
    await qm.setQuota('a', { produceMsgsPerSec: 10 }); // burst defaults to 10
    const result = await qm.checkProduce('a', 50);
    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBeDefined();
  });

  it('refill restores tokens with injected clock advance', async () => {
    let now = 0;
    const qm = new InMemoryQuotaManager({ now: () => now });
    await qm.setQuota('a', { produceMsgsPerSec: 10 });
    await qm.checkProduce('a', 10); // drain
    expect((await qm.checkProduce('a', 1)).allowed).toBe(false);
    now = 1_000; // 1 second later → bucket fully refilled
    expect((await qm.checkProduce('a', 10)).allowed).toBe(true);
  });

  it('per-identity isolation: tenant A draining does not block tenant B', async () => {
    let now = 0;
    const qm = new InMemoryQuotaManager({ now: () => now });
    await qm.setQuota('a', { produceMsgsPerSec: 5 });
    await qm.setQuota('b', { produceMsgsPerSec: 5 });
    await qm.checkProduce('a', 5); // drain a
    expect((await qm.checkProduce('a', 1)).allowed).toBe(false);
    expect((await qm.checkProduce('b', 5)).allowed).toBe(true);
  });

  it('checkProduce and checkConsume use SEPARATE buckets', async () => {
    let now = 0;
    const qm = new InMemoryQuotaManager({ now: () => now });
    await qm.setQuota('a', { produceMsgsPerSec: 10, consumeMsgsPerSec: 10 });
    await qm.checkProduce('a', 10); // drain produce
    expect((await qm.checkConsume('a', 10)).allowed).toBe(true);
  });

  it('explicit produceBurst > rate enables larger bursts', async () => {
    let now = 0;
    const qm = new InMemoryQuotaManager({ now: () => now });
    await qm.setQuota('a', { produceMsgsPerSec: 10, produceBurst: 50 });
    const result = await qm.checkProduce('a', 50);
    expect(result.allowed).toBe(true);
  });

  it('rejects count <= 0', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { produceMsgsPerSec: 10 });
    await expect(qm.checkProduce('a', 0)).rejects.toThrow();
    await expect(qm.checkProduce('a', -1)).rejects.toThrow();
  });
});

describe('InMemoryQuotaManager (T14) — recordStorage / releaseStorage', () => {
  it('no storageBytes limit → allow + track', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { produceMsgsPerSec: 10 });
    const result = await qm.recordStorage('a', 100);
    expect(result.allowed).toBe(true);
    expect(result.bytesAfter).toBe(100);
  });

  it('unknown identity → allow + bytesAfter=0', async () => {
    const qm = new InMemoryQuotaManager();
    const result = await qm.recordStorage('ghost', 100);
    expect(result.allowed).toBe(true);
    expect(result.bytesAfter).toBe(0);
  });

  it('under storageBytes limit → allow + advance counter', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { storageBytes: 1_000 });
    const r1 = await qm.recordStorage('a', 400);
    expect(r1.allowed).toBe(true);
    expect(r1.bytesAfter).toBe(400);
    const r2 = await qm.recordStorage('a', 500);
    expect(r2.allowed).toBe(true);
    expect(r2.bytesAfter).toBe(900);
  });

  it('over storageBytes limit → deny + counter unchanged', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { storageBytes: 1_000 });
    await qm.recordStorage('a', 800);
    const denied = await qm.recordStorage('a', 500);
    expect(denied.allowed).toBe(false);
    expect(denied.bytesAfter).toBe(800);
  });

  it('rejects negative delta', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { storageBytes: 1_000 });
    await expect(qm.recordStorage('a', -100)).rejects.toThrow();
  });

  it('releaseStorage decrements but never below 0', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { storageBytes: 1_000 });
    await qm.recordStorage('a', 100);
    await qm.releaseStorage('a', 50);
    expect((await qm.getUsage('a'))?.storageBytes).toBe(50);
    await qm.releaseStorage('a', 999);
    expect((await qm.getUsage('a'))?.storageBytes).toBe(0);
  });

  it('releaseStorage on unknown identity is a no-op', async () => {
    const qm = new InMemoryQuotaManager();
    await expect(qm.releaseStorage('ghost', 10)).resolves.toBeUndefined();
  });

  it('release allows a previously-blocked record to succeed', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { storageBytes: 1_000 });
    await qm.recordStorage('a', 800);
    expect((await qm.recordStorage('a', 500)).allowed).toBe(false);
    await qm.releaseStorage('a', 400);
    expect((await qm.recordStorage('a', 500)).allowed).toBe(true);
  });
});

describe('InMemoryQuotaManager (T14) — getUsage', () => {
  it('returns null for unknown identity', async () => {
    const qm = new InMemoryQuotaManager();
    expect(await qm.getUsage('ghost')).toBeNull();
  });

  it('reflects refill at the queried clock', async () => {
    let now = 0;
    const qm = new InMemoryQuotaManager({ now: () => now });
    await qm.setQuota('a', { produceMsgsPerSec: 10 });
    await qm.checkProduce('a', 10);
    expect((await qm.getUsage('a'))?.produceTokensAvailable).toBe(0);
    now = 500; // half-second → 5 tokens refilled
    expect((await qm.getUsage('a'))?.produceTokensAvailable).toBe(5);
  });

  it('null fields for un-configured limits', async () => {
    const qm = new InMemoryQuotaManager();
    await qm.setQuota('a', { storageBytes: 100 });
    const usage = await qm.getUsage('a');
    expect(usage?.produceTokensAvailable).toBeNull();
    expect(usage?.consumeTokensAvailable).toBeNull();
    expect(usage?.storageBytes).toBe(0);
  });
});

describe('InMemoryQuotaManager (T14) — interface conformance', () => {
  it('reference impl satisfies QuotaManager', () => {
    const qm: QuotaManager = new InMemoryQuotaManager();
    expect(qm).toBeDefined();
  });
});
