/**
 * Unit tests for `RangeCoordinator` — core public API behaviors.
 *
 * The listener-leak regression is covered by the separate
 * `range-coordinator-listener-leak.unit.test.ts` file.  These tests focus
 * on the functional API:
 *
 *   - sendMessage: guard when not started, queue path for non-owned range
 *   - getOwnedRanges: returns [] before coordinator is initialized
 *   - getClusterStatus: throws before coordinator is initialized
 *   - createCoordinator: throws on unknown coordinator type
 *   - start: idempotent (second call is a no-op)
 *   - event forwarding: range-acquired / range-released / error re-emitted
 */

import { RangeCoordinator } from '../../../src/coordinators/RangeCoordinator';
import type {
  ClusterNodeConfig,
  RangeHandler,
  RangeId,
  ClusterInfo,
  ClusterMessage,
} from '../../../src/coordinators/types';

// ─── Minimal stubs ────────────────────────────────────────────────────────────

class TrackingHandler implements RangeHandler {
  joined: string[] = [];
  messages: ClusterMessage[] = [];
  left: string[] = [];

  async onJoin(rangeId: RangeId, _info: ClusterInfo): Promise<void> {
    this.joined.push(rangeId);
  }
  async onMessage(msg: ClusterMessage): Promise<void> {
    this.messages.push(msg);
  }
  async onLeave(rangeId: RangeId): Promise<void> {
    this.left.push(rangeId);
  }
}

function makeConfig(nodeId: string, handler?: RangeHandler): ClusterNodeConfig {
  return {
    nodeId,
    ringId: 'test-ring',
    coordinator: 'in-memory',
    transport: 'in-memory',
    rangeHandler: handler ?? new TrackingHandler(),
    coordinatorConfig: { testMode: true },
    logging: { enableFrameworkLogs: false, enableCoordinatorLogs: false },
  };
}

function makeMessage(targetRangeId: string): ClusterMessage {
  return {
    id: `msg-${targetRangeId}`,
    type: 'test',
    targetRangeId,
    payload: {},
    sourceNodeId: 'node-1',
    timestamp: Date.now(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('RangeCoordinator', () => {
  let rc: RangeCoordinator;
  let handler: TrackingHandler;

  beforeEach(() => {
    handler = new TrackingHandler();
    rc = new RangeCoordinator(makeConfig('node-1', handler));
  });

  afterEach(async () => {
    if (rc.isStarted()) await rc.stop();
  });

  // ─── pre-start guards ─────────────────────────────────────────────────────

  describe('pre-start guards', () => {
    it('sendMessage throws "not started" before start()', async () => {
      await expect(rc.sendMessage(makeMessage('r1'))).rejects.toThrow('not started');
    });

    it('getOwnedRanges returns [] before coordinator is initialized', async () => {
      expect(await rc.getOwnedRanges()).toEqual([]);
    });

    it('getClusterStatus throws "is not started" before start()', async () => {
      await expect(rc.getClusterStatus()).rejects.toThrow('is not started');
    });
  });

  // ─── start idempotency ────────────────────────────────────────────────────

  describe('start()', () => {
    it('is idempotent — second call is a no-op and isStarted stays true', async () => {
      await rc.start();
      expect(rc.isStarted()).toBe(true);
      await rc.start(); // second call
      expect(rc.isStarted()).toBe(true);
    });
  });

  // ─── sendMessage ──────────────────────────────────────────────────────────

  describe('sendMessage', () => {
    it('queues a message for a range this node does not own', async () => {
      await rc.start();
      // 'unowned-range' is not acquired by this coordinator
      await rc.sendMessage(makeMessage('unowned-range'));
      expect((rc as any).messageQueue).toHaveLength(1);
      expect((rc as any).messageQueue[0].targetRangeId).toBe('unowned-range');
    });
  });

  // ─── getClusterStatus ─────────────────────────────────────────────────────

  describe('getClusterStatus', () => {
    it('returns a ClusterView after start()', async () => {
      await rc.start();
      const view = await rc.getClusterStatus();
      expect(view).toBeDefined();
      expect(typeof view.ringId).toBe('string');
    });
  });

  // ─── createCoordinator ────────────────────────────────────────────────────

  describe('createCoordinator', () => {
    it('throws on an unknown coordinator type', () => {
      const badConfig = { ...makeConfig('node-bad'), coordinator: 'unknown-type' as any };
      const bad = new RangeCoordinator(badConfig);
      expect(() => (bad as any).createCoordinator()).toThrow('Unknown coordinator type');
    });
  });

  // ─── event forwarding ────────────────────────────────────────────────────

  describe('event forwarding', () => {
    it('re-emits range-acquired from the inner coordinator', async () => {
      await rc.start();
      const acquired: string[] = [];
      rc.on('range-acquired', (id) => acquired.push(id));

      const inner = (rc as any).coordinator;
      inner.emit('range-acquired', 'range-x');

      // allow microtasks to settle
      await new Promise(r => setImmediate(r));
      expect(acquired).toContain('range-x');
    });

    it('re-emits range-released from the inner coordinator', async () => {
      await rc.start();
      const released: string[] = [];
      rc.on('range-released', (id) => released.push(id));

      // first acquire so the release has something to remove
      const inner = (rc as any).coordinator;
      inner.emit('range-acquired', 'range-y');
      await new Promise(r => setImmediate(r));

      inner.emit('range-released', 'range-y');
      await new Promise(r => setImmediate(r));
      expect(released).toContain('range-y');
    });

    it('re-emits error from the inner coordinator', async () => {
      await rc.start();
      const errors: Error[] = [];
      rc.on('error', (e) => errors.push(e));

      const inner = (rc as any).coordinator;
      inner.emit('coordinator-error', new Error('boom'));

      await new Promise(r => setImmediate(r));
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toBe('boom');
    });
  });
});
