/**
 * Audit fix verification — M6 from docs/audits/2026-04-27-v0.3.3.md (v0.3.3).
 *
 * Internal ID generators must:
 *   1. Use crypto.randomUUID() instead of Math.random().substr/.toString(36).
 *   2. Embed a valid RFC-4122 v4 UUID in every generated ID.
 *   3. Produce unique IDs across many rapid invocations (no collisions
 *      under busy-ms-bucket workloads).
 *
 * We exercise three representative classes:
 *   - MessageBatcher   (batcher message IDs + batch IDs)
 *   - RetryManager     (operation IDs)
 *   - GossipMessage    (gossip message IDs)
 */
import { MessageBatcher } from '../../../src/transport/MessageBatcher';
import { RetryManager } from '../../../src/transport/RetryManager';
import { GossipMessage, MessageType } from '../../../src/gossip/transport/GossipMessage';

// RFC-4122 v4 UUID regex (matches the format produced by crypto.randomUUID).
const UUID_V4 =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

const ITERATIONS = 1000;

describe('M6 — IDs use crypto.randomUUID() (audit M6)', () => {
  describe('MessageBatcher.generateMessageId', () => {
    let batcher: MessageBatcher;

    beforeEach(() => {
      batcher = new MessageBatcher({ enableLogging: false });
    });

    afterEach(async () => {
      await batcher.stop();
    });

    test('addMessage returns IDs that embed a v4 UUID and are unique across 1000 calls', () => {
      const ids = new Set<string>();
      for (let i = 0; i < ITERATIONS; i++) {
        const id = batcher.addMessage('dest', `payload-${i}`);
        expect(id).toMatch(/^msg-\d+-/);
        expect(id).toMatch(UUID_V4);
        ids.add(id);
      }
      expect(ids.size).toBe(ITERATIONS);
    });

    test('private generateBatchId yields a v4 UUID and is unique across 1000 calls', () => {
      const gen = (batcher as any).generateBatchId.bind(batcher) as () => string;
      const ids = new Set<string>();
      for (let i = 0; i < ITERATIONS; i++) {
        const id = gen();
        expect(id).toMatch(/^batch-\d+-/);
        expect(id).toMatch(UUID_V4);
        ids.add(id);
      }
      expect(ids.size).toBe(ITERATIONS);
    });
  });

  describe('RetryManager.generateOperationId', () => {
    let retry: RetryManager;

    beforeEach(() => {
      retry = new RetryManager({ enableLogging: false });
    });

    afterEach(() => {
      retry.destroy();
    });

    test('private generateOperationId yields v4 UUIDs and is unique across 1000 calls', () => {
      const gen = (retry as any).generateOperationId.bind(retry) as () => string;
      const ids = new Set<string>();
      for (let i = 0; i < ITERATIONS; i++) {
        const id = gen();
        expect(id).toMatch(/^op-\d+-/);
        expect(id).toMatch(UUID_V4);
        ids.add(id);
      }
      expect(ids.size).toBe(ITERATIONS);
    });
  });

  describe('GossipMessage.header.id', () => {
    test('every constructed message carries a v4-UUID-bearing id and 1000 are unique', () => {
      const sender = { id: 'node-A', address: '127.0.0.1', port: 9000 };
      const ids = new Set<string>();
      for (let i = 0; i < ITERATIONS; i++) {
        const m = new GossipMessage(MessageType.DATA, sender, { i });
        expect(m.header.id).toMatch(/^msg_/);
        expect(m.header.id).toMatch(UUID_V4);
        ids.add(m.header.id);
      }
      expect(ids.size).toBe(ITERATIONS);
    });
  });
});
