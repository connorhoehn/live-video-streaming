/**
 * Unit tests for the queue admin primitive (T15 / library-expansion-3).
 *
 * Coverage:
 *   - create: stores descriptor; idempotent (existed=true on duplicate)
 *   - create: createdAtMs / updatedAtMs from injected clock
 *   - create: triggers onCreate lifecycle hook
 *   - delete: removes descriptor; existed=false on missing
 *   - delete: purge mode skips drain
 *   - delete: drain mode invokes drain hook with timeout
 *   - delete: drain mode without drain hook → silently treats as purge
 *   - delete: drain mode requires drainTimeoutMs (throws otherwise)
 *   - delete: triggers onDelete with the requested mode
 *   - list / describe: read-only
 *   - alter: shallow merge; undefined leaves existing value alone;
 *     updatedAtMs bumps; null on missing queue; triggers onAlter
 *   - lifecycle is optional (works with no callbacks)
 */

import {
  InMemoryQueueAdmin,
  type QueueAdmin,
  type QueueConfig,
  type QueueDescriptor,
  type QueueLifecycle,
} from '../../../../src/messaging/queue';

describe('InMemoryQueueAdmin (T15) — create', () => {
  it('stores a fresh descriptor on first create', async () => {
    const admin = new InMemoryQueueAdmin({ now: () => 1_000 });
    const result = await admin.create('q1', { visibilityTimeoutMs: 30_000 });
    expect(result).toEqual({ existed: false });
    const descriptor = await admin.describe('q1');
    expect(descriptor?.name).toBe('q1');
    expect(descriptor?.config.visibilityTimeoutMs).toBe(30_000);
    expect(descriptor?.createdAtMs).toBe(1_000);
    expect(descriptor?.updatedAtMs).toBe(1_000);
  });

  it('returns existed=true on duplicate create; does NOT update config', async () => {
    const admin = new InMemoryQueueAdmin({ now: () => 1_000 });
    await admin.create('q1', { visibilityTimeoutMs: 30_000 });
    const result = await admin.create('q1', { visibilityTimeoutMs: 60_000 });
    expect(result).toEqual({ existed: true });
    const descriptor = await admin.describe('q1');
    expect(descriptor?.config.visibilityTimeoutMs).toBe(30_000); // unchanged
  });

  it('clones config to prevent caller mutation leaking in', async () => {
    const admin = new InMemoryQueueAdmin();
    const config: QueueConfig = { visibilityTimeoutMs: 30_000 };
    await admin.create('q1', config);
    config.visibilityTimeoutMs = 99_999;
    const descriptor = await admin.describe('q1');
    expect(descriptor?.config.visibilityTimeoutMs).toBe(30_000);
  });

  it('triggers onCreate lifecycle hook', async () => {
    const calls: Array<{ name: string; config: QueueConfig }> = [];
    const admin = new InMemoryQueueAdmin({
      lifecycle: {
        onCreate: async (name, config) => {
          calls.push({ name, config });
        },
      },
    });
    await admin.create('q1', { fifo: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ name: 'q1', config: { fifo: true } });
  });

  it('does NOT fire onCreate when create is idempotent (existed=true)', async () => {
    let calls = 0;
    const admin = new InMemoryQueueAdmin({
      lifecycle: {
        onCreate: async () => {
          calls++;
        },
      },
    });
    await admin.create('q1', {});
    await admin.create('q1', {});
    expect(calls).toBe(1);
  });
});

describe('InMemoryQueueAdmin (T15) — delete', () => {
  it('returns existed=false when name unknown', async () => {
    const admin = new InMemoryQueueAdmin();
    const result = await admin.delete('ghost', { mode: 'purge' });
    expect(result).toEqual({ existed: false, drainOutcome: null });
  });

  it("removes descriptor on mode='purge'", async () => {
    const admin = new InMemoryQueueAdmin();
    await admin.create('q1', {});
    const result = await admin.delete('q1', { mode: 'purge' });
    expect(result.existed).toBe(true);
    expect(result.drainOutcome).toBeNull();
    expect(await admin.describe('q1')).toBeNull();
  });

  it("drain mode invokes lifecycle.drain with timeout", async () => {
    const drainCalls: Array<{ name: string; timeoutMs: number }> = [];
    const lifecycle: QueueLifecycle = {
      drain: async (name, timeoutMs) => {
        drainCalls.push({ name, timeoutMs });
        return 'drained';
      },
    };
    const admin = new InMemoryQueueAdmin({ lifecycle });
    await admin.create('q1', {});
    const result = await admin.delete('q1', { mode: 'drain', drainTimeoutMs: 30_000 });
    expect(drainCalls).toEqual([{ name: 'q1', timeoutMs: 30_000 }]);
    expect(result.drainOutcome).toBe('drained');
    expect(result.existed).toBe(true);
    expect(await admin.describe('q1')).toBeNull();
  });

  it("drain returning 'timed-out' propagates to delete result; descriptor still removed", async () => {
    const lifecycle: QueueLifecycle = {
      drain: async () => 'timed-out',
    };
    const admin = new InMemoryQueueAdmin({ lifecycle });
    await admin.create('q1', {});
    const result = await admin.delete('q1', { mode: 'drain', drainTimeoutMs: 100 });
    expect(result.drainOutcome).toBe('timed-out');
    expect(await admin.describe('q1')).toBeNull();
  });

  it("drain mode without lifecycle.drain hook silently degrades to purge", async () => {
    const admin = new InMemoryQueueAdmin();
    await admin.create('q1', {});
    const result = await admin.delete('q1', { mode: 'drain', drainTimeoutMs: 100 });
    expect(result.drainOutcome).toBeNull();
    expect(await admin.describe('q1')).toBeNull();
  });

  it("drain mode requires drainTimeoutMs when lifecycle.drain is wired", async () => {
    const lifecycle: QueueLifecycle = {
      drain: async () => 'drained',
    };
    const admin = new InMemoryQueueAdmin({ lifecycle });
    await admin.create('q1', {});
    await expect(admin.delete('q1', { mode: 'drain' })).rejects.toThrow(
      /drainTimeoutMs/,
    );
  });

  it('triggers onDelete with the requested mode', async () => {
    const calls: Array<{ name: string; mode: 'purge' | 'drain' }> = [];
    const admin = new InMemoryQueueAdmin({
      lifecycle: {
        onDelete: async (name, mode) => {
          calls.push({ name, mode });
        },
      },
    });
    await admin.create('a', {});
    await admin.create('b', {});
    await admin.delete('a', { mode: 'purge' });
    await admin.delete('b', { mode: 'drain', drainTimeoutMs: 100 });
    expect(calls).toEqual([
      { name: 'a', mode: 'purge' },
      { name: 'b', mode: 'drain' },
    ]);
  });

  it('does NOT fire onDelete when name unknown', async () => {
    let calls = 0;
    const admin = new InMemoryQueueAdmin({
      lifecycle: {
        onDelete: async () => {
          calls++;
        },
      },
    });
    await admin.delete('ghost', { mode: 'purge' });
    expect(calls).toBe(0);
  });
});

describe('InMemoryQueueAdmin (T15) — list / describe', () => {
  it('list returns all descriptors in insertion order', async () => {
    const admin = new InMemoryQueueAdmin();
    await admin.create('a', {});
    await admin.create('b', {});
    await admin.create('c', {});
    const descriptors = await admin.list();
    expect(descriptors.map((d) => d.name)).toEqual(['a', 'b', 'c']);
  });

  it('list returns empty when no queues', async () => {
    const admin = new InMemoryQueueAdmin();
    expect(await admin.list()).toEqual([]);
  });

  it('describe returns null for missing name', async () => {
    const admin = new InMemoryQueueAdmin();
    expect(await admin.describe('ghost')).toBeNull();
  });
});

describe('InMemoryQueueAdmin (T15) — alter', () => {
  it('shallow merges new fields into existing config', async () => {
    let now = 1_000;
    const admin = new InMemoryQueueAdmin({ now: () => now });
    await admin.create('q1', { visibilityTimeoutMs: 30_000, fifo: true });
    now = 2_000;
    const updated = await admin.alter('q1', { visibilityTimeoutMs: 60_000 });
    expect(updated?.config.visibilityTimeoutMs).toBe(60_000);
    expect(updated?.config.fifo).toBe(true); // preserved
    expect(updated?.updatedAtMs).toBe(2_000);
    expect(updated?.createdAtMs).toBe(1_000);
  });

  it('undefined fields leave existing value alone', async () => {
    const admin = new InMemoryQueueAdmin();
    await admin.create('q1', { visibilityTimeoutMs: 30_000, maxAttempts: 5 });
    const updated = await admin.alter('q1', { maxAttempts: undefined });
    expect(updated?.config.maxAttempts).toBe(5);
  });

  it('returns null when name unknown', async () => {
    const admin = new InMemoryQueueAdmin();
    const result = await admin.alter('ghost', { fifo: true });
    expect(result).toBeNull();
  });

  it('triggers onAlter with merged config', async () => {
    const calls: Array<{ name: string; config: QueueConfig }> = [];
    const admin = new InMemoryQueueAdmin({
      lifecycle: {
        onAlter: async (name, config) => {
          calls.push({ name, config });
        },
      },
    });
    await admin.create('q1', { visibilityTimeoutMs: 30_000 });
    await admin.alter('q1', { fifo: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].config).toEqual({ visibilityTimeoutMs: 30_000, fifo: true });
  });

  it('does NOT fire onAlter when name unknown', async () => {
    let calls = 0;
    const admin = new InMemoryQueueAdmin({
      lifecycle: {
        onAlter: async () => {
          calls++;
        },
      },
    });
    await admin.alter('ghost', { fifo: true });
    expect(calls).toBe(0);
  });
});

describe('InMemoryQueueAdmin (T15) — interface conformance', () => {
  it('satisfies QueueAdmin', () => {
    const admin: QueueAdmin = new InMemoryQueueAdmin();
    expect(admin).toBeDefined();
  });

  it('works with no lifecycle hooks', async () => {
    const admin = new InMemoryQueueAdmin();
    await admin.create('q1', { fifo: true });
    const desc: QueueDescriptor | null = await admin.describe('q1');
    expect(desc?.config.fifo).toBe(true);
    await admin.alter('q1', { maxAttempts: 5 });
    await admin.delete('q1', { mode: 'purge' });
    expect(await admin.describe('q1')).toBeNull();
  });
});
