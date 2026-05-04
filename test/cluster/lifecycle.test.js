/**
 * Unit tests for cluster/lifecycle graceful shutdown (hub#571).
 *
 * Tests graceful shutdown logic: drain flag, ownership release,
 * recording flush wait, timeout handling, and resilience to failures.
 */

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('assert');
const lifecycle = require('../../src/cluster/lifecycle');

describe('cluster/lifecycle', () => {
  afterEach(() => {
    lifecycle._resetForTests();
  });

  describe('isDraining', () => {
    it('should return false initially', () => {
      assert.strictEqual(lifecycle.isDraining(), false);
    });

    it('should return true after gracefulShutdown starts', async () => {
      const promise = lifecycle.gracefulShutdown({}, { drainTimeoutMs: 100 });
      assert.strictEqual(lifecycle.isDraining(), true);
      await promise;
    });

    it('should stay true after gracefulShutdown completes', async () => {
      await lifecycle.gracefulShutdown({}, { drainTimeoutMs: 100 });
      assert.strictEqual(lifecycle.isDraining(), true);
    });
  });

  describe('_resetForTests', () => {
    it('should reset draining flag to false', async () => {
      await lifecycle.gracefulShutdown({}, { drainTimeoutMs: 100 });
      assert.strictEqual(lifecycle.isDraining(), true);
      lifecycle._resetForTests();
      assert.strictEqual(lifecycle.isDraining(), false);
    });
  });

  describe('gracefulShutdown', () => {
    it('should release all channel ownership claims (happy path)', async () => {
      const released = [];
      const deps = {
        channelOwnership: {
          list: () => ['arn:aws:ivs:us-west-2:123:channel/abc', 'arn:aws:ivs:us-west-2:123:channel/def'],
          release: (arn) => {
            released.push(arn);
            return Promise.resolve();
          },
        },
      };

      const result = await lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 100 });

      assert.strictEqual(result.released, 2);
      assert.strictEqual(result.recordingsRemaining, 0);
      assert.strictEqual(result.timedOut, false);
      assert.deepStrictEqual(released, [
        'arn:aws:ivs:us-west-2:123:channel/abc',
        'arn:aws:ivs:us-west-2:123:channel/def',
      ]);
    });

    it('should wait for recordings to drain (no timeout)', async () => {
      let activeCount = 3;
      const deps = {
        recordingManager: {
          activeCount: () => activeCount,
        },
      };

      const promise = lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 5000, pollIntervalMs: 50 });

      setTimeout(() => { activeCount = 2; }, 100);
      setTimeout(() => { activeCount = 1; }, 200);
      setTimeout(() => { activeCount = 0; }, 300);

      const result = await promise;

      assert.strictEqual(result.recordingsRemaining, 0);
      assert.strictEqual(result.timedOut, false);
    });

    it('should timeout if recordings do not drain in time', async () => {
      const deps = {
        recordingManager: {
          activeCount: () => 5,
        },
      };

      const result = await lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 200, pollIntervalMs: 50 });

      assert.strictEqual(result.recordingsRemaining, 5);
      assert.strictEqual(result.timedOut, true);
    });

    it('should tolerate channelOwnership.list() throwing', async () => {
      const deps = {
        channelOwnership: {
          list: () => { throw new Error('Redis connection failed'); },
          release: () => Promise.resolve(),
        },
      };

      const result = await lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 100 });

      assert.strictEqual(result.released, 0);
      assert.strictEqual(result.recordingsRemaining, 0);
      assert.strictEqual(result.timedOut, false);
    });

    it('should proceed when some ownership.release() calls reject', async () => {
      let releaseCalls = 0;
      const deps = {
        channelOwnership: {
          list: () => ['arn:good', 'arn:bad', 'arn:good2'],
          release: (arn) => {
            releaseCalls++;
            if (arn === 'arn:bad') {
              return Promise.reject(new Error('Redis timeout'));
            }
            return Promise.resolve();
          },
        },
      };

      const result = await lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 100 });

      assert.strictEqual(releaseCalls, 3);
      assert.strictEqual(result.released, 2);
    });

    it('should tolerate recordingManager.activeCount() throwing', async () => {
      const deps = {
        recordingManager: {
          activeCount: () => { throw new Error('ffmpeg crashed'); },
        },
      };

      const result = await lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 100 });

      assert.strictEqual(result.recordingsRemaining, 0);
      assert.strictEqual(result.timedOut, false);
    });

    it('should complete successfully with no deps provided', async () => {
      const result = await lifecycle.gracefulShutdown({}, { drainTimeoutMs: 100 });

      assert.strictEqual(result.released, 0);
      assert.strictEqual(result.recordingsRemaining, 0);
      assert.strictEqual(result.timedOut, false);
    });

    it('should complete successfully with null channelOwnership', async () => {
      const deps = { channelOwnership: null };

      const result = await lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 100 });

      assert.strictEqual(result.released, 0);
      assert.strictEqual(result.recordingsRemaining, 0);
      assert.strictEqual(result.timedOut, false);
    });

    it('should complete successfully with null recordingManager', async () => {
      const deps = { recordingManager: null };

      const result = await lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 100 });

      assert.strictEqual(result.released, 0);
      assert.strictEqual(result.recordingsRemaining, 0);
      assert.strictEqual(result.timedOut, false);
    });

    it('should respect custom drainTimeoutMs option', async () => {
      const deps = {
        recordingManager: {
          activeCount: () => 2,
        },
      };

      const start = Date.now();
      const result = await lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 150, pollIntervalMs: 30 });
      const elapsed = Date.now() - start;

      assert.strictEqual(result.timedOut, true);
      assert.strictEqual(result.recordingsRemaining, 2);
      assert(elapsed >= 150 && elapsed < 300, `Expected ~150ms, got ${elapsed}ms`);
    });

    it('should respect custom pollIntervalMs option', async () => {
      let pollCount = 0;
      const deps = {
        recordingManager: {
          activeCount: () => {
            pollCount++;
            return pollCount < 5 ? 1 : 0;
          },
        },
      };

      await lifecycle.gracefulShutdown(deps, { drainTimeoutMs: 5000, pollIntervalMs: 100 });

      assert.strictEqual(pollCount, 5);
    });
  });
});
