import { ClusterManager } from '../../../src/cluster/ClusterManager';
import { BootstrapConfig } from '../../../src/config/BootstrapConfig';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';

/**
 * Audit fix C4 — ClusterManager previously registered listeners on the upstream
 * MembershipTable (in the constructor) and Transport (in start()) using inline
 * arrows. stop() called this.removeAllListeners(), which only clears listeners
 * registered ON the ClusterManager itself — it left the outbound subscriptions
 * to MembershipTable / Transport leaking across start()/stop()/start() cycles.
 *
 * The fix stores bound handlers as readonly fields, attaches the membership
 * bridge listeners in the constructor (preserving existing dual-emit behavior
 * for callers that subscribe before start()), attaches the transport listener
 * in start(), and unregisters all of them in stop().
 *
 * These tests assert that across repeated start/stop cycles the upstream
 * emitters never accumulate duplicate listeners from the same instance.
 */

const MEMBERSHIP_EVENTS = [
  'member:joined',
  'member:left',
  'member:updated',
  'membership:updated',
] as const;

function makeManager() {
  const nodeIdObj = { id: 'leak-node', address: '127.0.0.1', port: 4000 };
  const transport = new InMemoryAdapter(nodeIdObj);
  const config = new BootstrapConfig([], 5000, 1000, false);
  const mgr = new ClusterManager('leak-node', transport, config, 100);
  return { mgr, transport };
}

/** Reach into the InMemoryAdapter's private message emitter for listener counts. */
function transportMessageListenerCount(transport: InMemoryAdapter): number {
  const ee = (transport as any).eventEmitter as { listenerCount: (e: string) => number };
  return ee.listenerCount('message');
}

describe('ClusterManager — listener leak (audit C4)', () => {
  it('after construction, exactly one membership listener per event; transport not yet attached', () => {
    const { mgr, transport } = makeManager();
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(mgr.membership.listenerCount(ev)).toBe(1);
    }
    expect(transportMessageListenerCount(transport)).toBe(0);
    return mgr.stop();
  });

  it('start() attaches one transport listener; stop() removes both transport and membership listeners', async () => {
    const { mgr, transport } = makeManager();

    await mgr.start();
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(mgr.membership.listenerCount(ev)).toBe(1);
    }
    // ClusterManager registers one transport listener and the FailureDetector
    // (started transitively by lifecycle.start) registers a second.
    expect(transportMessageListenerCount(transport)).toBe(2);

    await mgr.stop();
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(mgr.membership.listenerCount(ev)).toBe(0);
    }
    expect(transportMessageListenerCount(transport)).toBe(0);
  });

  it('5 start/stop/start cycles leave only ONE listener per event from the instance', async () => {
    const { mgr, transport } = makeManager();

    for (let i = 0; i < 5; i++) {
      await mgr.start();
      await mgr.stop();
    }
    // Final stop() detached everything.
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(mgr.membership.listenerCount(ev)).toBe(0);
    }
    expect(transportMessageListenerCount(transport)).toBe(0);

    // Final start() — exactly one listener per event.
    await mgr.start();
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(mgr.membership.listenerCount(ev)).toBe(1);
    }
    // ClusterManager registers one transport listener and the FailureDetector
    // (started transitively by lifecycle.start) registers a second.
    expect(transportMessageListenerCount(transport)).toBe(2);

    await mgr.stop();
  });

  it('redundant start() calls do not double-register listeners', async () => {
    const { mgr, transport } = makeManager();

    await mgr.start();
    await mgr.start(); // guarded — no-op
    await mgr.start();

    for (const ev of MEMBERSHIP_EVENTS) {
      expect(mgr.membership.listenerCount(ev)).toBe(1);
    }
    // ClusterManager registers one transport listener and the FailureDetector
    // (started transitively by lifecycle.start) registers a second.
    expect(transportMessageListenerCount(transport)).toBe(2);

    await mgr.stop();
  });

  it('redundant stop() calls do not throw and keep listener counts at zero', async () => {
    const { mgr, transport } = makeManager();

    await mgr.start();
    await mgr.stop();
    await mgr.stop(); // guarded — no-op
    await mgr.stop();

    for (const ev of MEMBERSHIP_EVENTS) {
      expect(mgr.membership.listenerCount(ev)).toBe(0);
    }
    expect(transportMessageListenerCount(transport)).toBe(0);
  });
});
