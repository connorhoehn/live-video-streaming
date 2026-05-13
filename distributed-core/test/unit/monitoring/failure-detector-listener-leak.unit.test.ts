import { FailureDetector } from '../../../src/monitoring/FailureDetector';
import { MembershipTable } from '../../../src/cluster/membership/MembershipTable';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';

/**
 * Audit fix C3 — FailureDetector previously registered three listeners on the
 * upstream MembershipTable / Transport using inline arrows in its constructor:
 *
 *   - membership.on('member-joined', <inline arrow>)
 *   - membership.on('member-left',  <inline arrow>)
 *   - transport.onMessage(<inline arrow>)
 *
 * stop() only cleared timers, so cycling start()/stop()/start() against a
 * single instance leaked listeners. The fix stores bound handlers as readonly
 * fields, registers them in start(), and unregisters them in stop().
 *
 * These tests assert that after repeated start/stop cycles, the upstream
 * emitters carry exactly one listener per event from the detector.
 */

const MEMBERSHIP_EVENTS = ['member-joined', 'member-left'] as const;

function makeDetector() {
  const localId = 'local';
  const localNode = { id: localId, address: '127.0.0.1', port: 9000 };
  const transport = new InMemoryAdapter(localNode);
  const membership = new MembershipTable(localId);

  const detector = new FailureDetector(
    localId,
    localNode,
    transport,
    membership,
    {
      heartbeatInterval: 60_000,
      failureTimeout: 1_000,
      deadTimeout: 5_000,
      pingTimeout: 60_000,
      maxMissedHeartbeats: 3,
      maxMissedPings: 2,
      enableActiveProbing: false,
      enableLogging: false,
    },
  );

  return { detector, transport, membership };
}

/** Reach into the InMemoryAdapter's private message emitter for listener counts. */
function transportMessageListenerCount(transport: InMemoryAdapter): number {
  const ee = (transport as any).eventEmitter as { listenerCount: (e: string) => number };
  return ee.listenerCount('message');
}

describe('FailureDetector — listener leak (audit C3)', () => {
  it('registers exactly one upstream listener per event after construction (none yet)', () => {
    const { detector, transport, membership } = makeDetector();

    // Listeners are now attached in start(), not the constructor.
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(membership.listenerCount(ev)).toBe(0);
    }
    expect(transportMessageListenerCount(transport)).toBe(0);

    // Avoid leaking timers between tests.
    return detector.stop();
  });

  it('start() attaches one listener per upstream event; stop() removes them', async () => {
    const { detector, transport, membership } = makeDetector();

    await detector.start();
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(membership.listenerCount(ev)).toBe(1);
    }
    expect(transportMessageListenerCount(transport)).toBe(1);

    await detector.stop();
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(membership.listenerCount(ev)).toBe(0);
    }
    expect(transportMessageListenerCount(transport)).toBe(0);
  });

  it('5 start/stop/start cycles leave only ONE listener per event from the instance', async () => {
    const { detector, transport, membership } = makeDetector();

    for (let i = 0; i < 5; i++) {
      await detector.start();
      await detector.stop();
    }
    // Final state after 5 stop()s: nothing attached.
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(membership.listenerCount(ev)).toBe(0);
    }
    expect(transportMessageListenerCount(transport)).toBe(0);

    // Then a final start() — exactly one listener per event.
    await detector.start();
    for (const ev of MEMBERSHIP_EVENTS) {
      expect(membership.listenerCount(ev)).toBe(1);
    }
    expect(transportMessageListenerCount(transport)).toBe(1);

    await detector.stop();
  });

  it('redundant start() calls do not double-register listeners', async () => {
    const { detector, transport, membership } = makeDetector();

    await detector.start();
    await detector.start(); // guarded — should be a no-op
    await detector.start();

    for (const ev of MEMBERSHIP_EVENTS) {
      expect(membership.listenerCount(ev)).toBe(1);
    }
    expect(transportMessageListenerCount(transport)).toBe(1);

    await detector.stop();
  });

  it('redundant stop() calls do not throw and keep listener count at zero', async () => {
    const { detector, transport, membership } = makeDetector();

    await detector.start();
    await detector.stop();
    await detector.stop(); // guarded — should be a no-op
    await detector.stop();

    for (const ev of MEMBERSHIP_EVENTS) {
      expect(membership.listenerCount(ev)).toBe(0);
    }
    expect(transportMessageListenerCount(transport)).toBe(0);
  });
});
