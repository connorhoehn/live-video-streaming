/**
 * Coverage-gap tests for FailureDetector.
 * Targets paths not reached by the three existing test suites:
 *   - message handling (HEARTBEAT / PING / PONG) via transport
 *   - recordNodeActivity recovery path (SUSPECT/DEAD → ALIVE)
 *   - getNodeHealthStatus / getStatus public accessors
 *   - markNodeFailed guard (local node, already-dead)
 *   - handlePingTimeout → missed-ping accumulation + DEAD transition
 *   - isStarted() accessor
 *   - enableLogging emit paths
 *   - constructor config defaults derived from heartbeatInterval/failureTimeout
 *   - start() picks up existing members
 */

import { FailureDetector, FailureDetectorConfig } from '../../../src/monitoring/FailureDetector';
import { MembershipTable } from '../../../src/cluster/membership/MembershipTable';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import { MessageType, NodeId } from '../../../src/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const LOCAL_ID = 'local';
const LOCAL_NODE: NodeId = { id: LOCAL_ID, address: '127.0.0.1', port: 9000 };

function makeDetector(cfg: Partial<FailureDetectorConfig> = {}) {
  const transport = new InMemoryAdapter(LOCAL_NODE);
  // Prevent "Adapter not started" in unit tests — broadcastHeartbeat fires on
  // start() and would throw when the adapter hasn't been started via start().
  jest.spyOn(transport, 'send').mockResolvedValue(undefined);
  const membership = new MembershipTable(LOCAL_ID);

  const detector = new FailureDetector(
    LOCAL_ID,
    LOCAL_NODE,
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
      ...cfg,
    },
  );
  return { detector, transport, membership };
}

function addLiveMember(membership: MembershipTable, nodeId: string, port = 9100) {
  membership.addMember({
    id: nodeId,
    status: 'ALIVE',
    lastSeen: Date.now(),
    version: 1,
    metadata: { address: '127.0.0.1', port },
  });
}

/** Deliver a FAILURE_DETECTION message directly to the transport's listeners. */
function deliverMessage(transport: InMemoryAdapter, msg: object) {
  const ee = (transport as any).eventEmitter as NodeJS.EventEmitter;
  ee.emit('message', msg);
}

function heartbeatMsg(senderId: string, seq: number) {
  return {
    id: `hb-${seq}`,
    type: MessageType.FAILURE_DETECTION,
    data: { type: 'HEARTBEAT', sequenceNumber: seq },
    sender: { id: senderId, address: '127.0.0.1', port: 9100 },
    timestamp: Date.now(),
  };
}

function pingMsg(senderId: string, targetId: string, seq: number) {
  return {
    id: `ping-${seq}`,
    type: MessageType.FAILURE_DETECTION,
    data: { type: 'PING', targetNodeId: targetId, sequenceNumber: seq },
    sender: { id: senderId, address: '127.0.0.1', port: 9100 },
    timestamp: Date.now(),
  };
}

function pongMsg(senderId: string, seq: number) {
  return {
    id: `pong-${seq}`,
    type: MessageType.FAILURE_DETECTION,
    data: { type: 'PONG', sequenceNumber: seq },
    sender: { id: senderId, address: '127.0.0.1', port: 9100 },
    timestamp: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// isStarted()
// ---------------------------------------------------------------------------

describe('FailureDetector — isStarted()', () => {
  it('returns false before start()', async () => {
    const { detector } = makeDetector();
    expect(detector.isStarted()).toBe(false);
    await detector.stop();
  });

  it('returns true after start() and false after stop()', async () => {
    const { detector } = makeDetector();
    await detector.start();
    expect(detector.isStarted()).toBe(true);
    await detector.stop();
    expect(detector.isStarted()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// constructor — config defaults derived from heartbeatInterval / failureTimeout
// ---------------------------------------------------------------------------

describe('FailureDetector — constructor config defaults', () => {
  it('derives zoneFailureWindowMs from heartbeatInterval when not supplied', () => {
    const { detector } = makeDetector({ heartbeatInterval: 2_000 });
    const status = detector.getStatus();
    expect(status.config.zoneFailureWindowMs).toBe(4_000); // 2 * heartbeatInterval
  });

  it('derives zoneFailureGraceMs from failureTimeout when not supplied', () => {
    const { detector } = makeDetector({ failureTimeout: 2_000 });
    const status = detector.getStatus();
    expect(status.config.zoneFailureGraceMs).toBe(6_000); // 3 * failureTimeout
  });

  it('honours explicit zoneFailureWindowMs override', () => {
    const { detector } = makeDetector({ heartbeatInterval: 2_000, zoneFailureWindowMs: 999 });
    expect(detector.getStatus().config.zoneFailureWindowMs).toBe(999);
  });

  it('honours explicit zoneFailureGraceMs override', () => {
    const { detector } = makeDetector({ failureTimeout: 2_000, zoneFailureGraceMs: 888 });
    expect(detector.getStatus().config.zoneFailureGraceMs).toBe(888);
  });
});

// ---------------------------------------------------------------------------
// start() picks up existing membership members
// ---------------------------------------------------------------------------

describe('FailureDetector — start() seeds from existing members', () => {
  it('starts monitoring members that joined before start()', async () => {
    const { detector, membership } = makeDetector();
    addLiveMember(membership, 'peer-1');
    addLiveMember(membership, 'peer-2');

    await detector.start();
    const status = detector.getStatus();
    expect(status.monitoredNodes).toContain('peer-1');
    expect(status.monitoredNodes).toContain('peer-2');
    await detector.stop();
  });

  it('does not add local node to monitored set', async () => {
    const { detector } = makeDetector();
    await detector.start();
    const status = detector.getStatus();
    expect(status.monitoredNodes).not.toContain(LOCAL_ID);
    await detector.stop();
  });
});

// ---------------------------------------------------------------------------
// getStatus()
// ---------------------------------------------------------------------------

describe('FailureDetector — getStatus()', () => {
  it('returns isRunning=false before start()', () => {
    const { detector } = makeDetector();
    const s = detector.getStatus();
    expect(s.isRunning).toBe(false);
    expect(s.monitoredNodes).toHaveLength(0);
    expect(s.pendingPings).toHaveLength(0);
    expect(s.localSequenceNumber).toBe(0);
  });

  it('reflects running state after start()', async () => {
    const { detector } = makeDetector();
    await detector.start();
    expect(detector.getStatus().isRunning).toBe(true);
    await detector.stop();
  });

  it('includes config in status', () => {
    const { detector } = makeDetector({ heartbeatInterval: 500 });
    expect(detector.getStatus().config.heartbeatInterval).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// getNodeHealthStatus()
// ---------------------------------------------------------------------------

describe('FailureDetector — getNodeHealthStatus()', () => {
  it('returns null for the local node', () => {
    const { detector } = makeDetector();
    expect(detector.getNodeHealthStatus(LOCAL_ID)).toBeNull();
  });

  it('returns null for a node not being monitored', () => {
    const { detector } = makeDetector();
    expect(detector.getNodeHealthStatus('unknown')).toBeNull();
  });

  it('returns a health record for a monitored node', async () => {
    const { detector, membership } = makeDetector();
    addLiveMember(membership, 'peer-a');
    await detector.start();

    const health = detector.getNodeHealthStatus('peer-a');
    expect(health).not.toBeNull();
    expect(health!.nodeId).toBe('peer-a');
    expect(health!.status).toBe('ALIVE');
    expect(health!.isResponsive).toBe(true);
    expect(health!.missedHeartbeats).toBe(0);
    await detector.stop();
  });

  it('includes RTT when a pong has been received', async () => {
    const { detector, membership } = makeDetector();
    addLiveMember(membership, 'peer-b');
    await detector.start();

    (detector as any).roundTripTimes.set('peer-b', 42);
    const health = detector.getNodeHealthStatus('peer-b');
    expect(health!.roundTripTime).toBe(42);
    await detector.stop();
  });

  it('shows isResponsive=false when a pending ping exists', async () => {
    const { detector, membership } = makeDetector();
    addLiveMember(membership, 'peer-c');
    await detector.start();

    (detector as any).pendingPings.set('peer-c', { timestamp: Date.now(), sequenceNumber: 1 });
    const health = detector.getNodeHealthStatus('peer-c');
    expect(health!.isResponsive).toBe(false);

    (detector as any).pendingPings.delete('peer-c');
    await detector.stop();
  });
});

// ---------------------------------------------------------------------------
// HEARTBEAT message handling
// ---------------------------------------------------------------------------

describe('FailureDetector — HEARTBEAT message handling', () => {
  it('records node activity when a HEARTBEAT arrives from a known peer', async () => {
    const { detector, transport, membership } = makeDetector();
    addLiveMember(membership, 'sender-1');
    await detector.start();

    const before = (detector as any).lastSeenTimestamps.get('sender-1') as number;
    await new Promise(r => setTimeout(r, 5)); // tiny gap so timestamps differ
    deliverMessage(transport, heartbeatMsg('sender-1', 1));

    const after = (detector as any).lastSeenTimestamps.get('sender-1') as number;
    expect(after).toBeGreaterThanOrEqual(before);
    await detector.stop();
  });

  it('updates sequence number from HEARTBEAT', async () => {
    const { detector, transport, membership } = makeDetector();
    addLiveMember(membership, 'sender-2');
    await detector.start();

    deliverMessage(transport, heartbeatMsg('sender-2', 77));
    expect((detector as any).sequenceNumbers.get('sender-2')).toBe(77);
    await detector.stop();
  });

  it('ignores HEARTBEAT from local node', async () => {
    const { detector, transport } = makeDetector();
    await detector.start();

    const msg = { ...heartbeatMsg(LOCAL_ID, 1) };
    // Should not throw or do anything
    expect(() => deliverMessage(transport, msg)).not.toThrow();
    await detector.stop();
  });

  it('ignores non-FAILURE_DETECTION message types', async () => {
    const { detector, transport } = makeDetector();
    await detector.start();

    const otherMsg = {
      id: 'other-1',
      type: MessageType.GOSSIP,
      data: { type: 'HEARTBEAT', sequenceNumber: 1 },
      sender: { id: 'peer-x', address: '127.0.0.1', port: 9100 },
      timestamp: Date.now(),
    };
    expect(() => deliverMessage(transport, otherMsg)).not.toThrow();
    // No state change for peer-x
    expect((detector as any).lastSeenTimestamps.has('peer-x')).toBe(false);
    await detector.stop();
  });
});

// ---------------------------------------------------------------------------
// PING message handling
// ---------------------------------------------------------------------------

describe('FailureDetector — PING message handling', () => {
  it('responds with PONG when targeted ping matches local node', async () => {
    const { detector, transport, membership } = makeDetector();
    addLiveMember(membership, 'sender-p');
    await detector.start();

    const sent: any[] = [];
    (transport as any).send = (_msg: any, _target: any) => { sent.push(_msg); };

    deliverMessage(transport, pingMsg('sender-p', LOCAL_ID, 5));
    // transport.send should have been called with a PONG
    expect(sent.some(m => m.data?.type === 'PONG' && m.data?.sequenceNumber === 5)).toBe(true);
    await detector.stop();
  });

  it('does not respond with PONG for a ping targeted to another node', async () => {
    const { detector, transport, membership } = makeDetector();
    addLiveMember(membership, 'sender-q');
    await detector.start();

    const sent: any[] = [];
    (transport as any).send = (_msg: any, _target: any) => { sent.push(_msg); };

    deliverMessage(transport, pingMsg('sender-q', 'other-node', 6));
    expect(sent.filter(m => m.data?.type === 'PONG')).toHaveLength(0);
    await detector.stop();
  });

  it('records node activity even for pings not targeted at us', async () => {
    const { detector, transport, membership } = makeDetector();
    addLiveMember(membership, 'sender-r');
    await detector.start();

    deliverMessage(transport, pingMsg('sender-r', 'other-node', 7));
    expect((detector as any).lastSeenTimestamps.has('sender-r')).toBe(true);
    await detector.stop();
  });

  it('does not send PONG when sender is not found in membership', async () => {
    // Peer not in membership table → findNodeById returns null → no send
    const { detector, transport } = makeDetector();
    await detector.start();

    const sent: any[] = [];
    (transport as any).send = (_msg: any, _target: any) => { sent.push(_msg); };

    deliverMessage(transport, pingMsg('unknown-sender', LOCAL_ID, 3));
    expect(sent.filter(m => m.data?.type === 'PONG')).toHaveLength(0);
    await detector.stop();
  });
});

// ---------------------------------------------------------------------------
// PONG message handling
// ---------------------------------------------------------------------------

describe('FailureDetector — PONG message handling', () => {
  it('records RTT when pong matches pending ping sequence number', async () => {
    const { detector, transport, membership } = makeDetector();
    addLiveMember(membership, 'ponger');
    await detector.start();

    const pingAt = Date.now() - 50;
    (detector as any).pendingPings.set('ponger', { timestamp: pingAt, sequenceNumber: 10 });

    deliverMessage(transport, pongMsg('ponger', 10));

    expect((detector as any).roundTripTimes.has('ponger')).toBe(true);
    expect((detector as any).roundTripTimes.get('ponger')).toBeGreaterThanOrEqual(50);
    expect((detector as any).pendingPings.has('ponger')).toBe(false);
    await detector.stop();
  });

  it('does not record RTT when sequence number does not match', async () => {
    const { detector, transport, membership } = makeDetector();
    addLiveMember(membership, 'ponger2');
    await detector.start();

    (detector as any).pendingPings.set('ponger2', { timestamp: Date.now(), sequenceNumber: 99 });
    deliverMessage(transport, pongMsg('ponger2', 1)); // wrong seq

    expect((detector as any).roundTripTimes.has('ponger2')).toBe(false);
    expect((detector as any).pendingPings.has('ponger2')).toBe(true);

    (detector as any).pendingPings.delete('ponger2');
    await detector.stop();
  });

  it('still updates lastPongTimestamps even without matching pending ping', async () => {
    const { detector, transport, membership } = makeDetector();
    addLiveMember(membership, 'ponger3');
    await detector.start();

    deliverMessage(transport, pongMsg('ponger3', 55));
    expect((detector as any).lastPongTimestamps.has('ponger3')).toBe(true);
    await detector.stop();
  });
});

// ---------------------------------------------------------------------------
// recordNodeActivity — recovery path
// ---------------------------------------------------------------------------

describe('FailureDetector — recordNodeActivity recovery', () => {
  it('marks a SUSPECT node back to ALIVE and emits node-recovered', async () => {
    const { detector, membership } = makeDetector();
    addLiveMember(membership, 'suspect-node');
    await detector.start();

    // Manually mark as suspect
    membership.markSuspect('suspect-node', 5_000);
    expect(membership.getMember('suspect-node')?.status).toBe('SUSPECT');

    const recovered: string[] = [];
    detector.on('node-recovered', (id) => recovered.push(id));

    detector.recordNodeActivity('suspect-node');

    expect(membership.getMember('suspect-node')?.status).toBe('ALIVE');
    expect(recovered).toContain('suspect-node');
    await detector.stop();
  });

  it('no-ops for the local node id', async () => {
    const { detector } = makeDetector();
    await detector.start();
    // Should not throw
    expect(() => detector.recordNodeActivity(LOCAL_ID)).not.toThrow();
    await detector.stop();
  });

  it('does not emit node-recovered when node is already ALIVE', async () => {
    const { detector, membership } = makeDetector();
    addLiveMember(membership, 'alive-node');
    await detector.start();

    const recovered: string[] = [];
    detector.on('node-recovered', (id) => recovered.push(id));

    detector.recordNodeActivity('alive-node');
    expect(recovered).toHaveLength(0);
    await detector.stop();
  });
});

// ---------------------------------------------------------------------------
// markNodeFailed() guards
// ---------------------------------------------------------------------------

describe('FailureDetector — markNodeFailed()', () => {
  it('returns false when nodeId is local node', () => {
    const { detector } = makeDetector();
    expect(detector.markNodeFailed(LOCAL_ID)).toBe(false);
  });

  it('returns false when node is not in the membership table', async () => {
    const { detector } = makeDetector();
    await detector.start();
    // 'ghost' was never added to membership → markDead returns false
    expect(detector.markNodeFailed('ghost', 'test')).toBe(false);
    await detector.stop();
  });

  it('emits node-failed when node transitions to DEAD', async () => {
    const { detector, membership } = makeDetector();
    addLiveMember(membership, 'target-2');
    await detector.start();

    const failed: string[] = [];
    detector.on('node-failed', (id) => failed.push(id));
    detector.markNodeFailed('target-2', 'explicit');
    expect(failed).toContain('target-2');
    await detector.stop();
  });
});

// ---------------------------------------------------------------------------
// handlePingTimeout → missed pings accumulation and DEAD transition
// ---------------------------------------------------------------------------

describe('FailureDetector — handlePingTimeout()', () => {
  it('increments missedPings on timeout', async () => {
    const { detector, membership } = makeDetector({ maxMissedPings: 3 });
    addLiveMember(membership, 'slow-node');
    await detector.start();

    (detector as any).pendingPings.set('slow-node', { timestamp: Date.now(), sequenceNumber: 1 });
    (detector as any).handlePingTimeout('slow-node', 1);

    expect((detector as any).missedPings.get('slow-node')).toBe(1);
    expect((detector as any).pendingPings.has('slow-node')).toBe(false);
    await detector.stop();
  });

  it('marks node DEAD when missedPings reaches maxMissedPings', async () => {
    const { detector, membership } = makeDetector({ maxMissedPings: 2 });
    addLiveMember(membership, 'slow-node-2');
    await detector.start();

    const failed: string[] = [];
    detector.on('node-failed', (id) => failed.push(id));

    (detector as any).missedPings.set('slow-node-2', 1); // already 1 miss
    (detector as any).pendingPings.set('slow-node-2', { timestamp: Date.now(), sequenceNumber: 5 });
    (detector as any).handlePingTimeout('slow-node-2', 5);

    expect(failed).toContain('slow-node-2');
    await detector.stop();
  });

  it('no-ops when pending ping sequence number does not match', async () => {
    const { detector, membership } = makeDetector({ maxMissedPings: 2 });
    addLiveMember(membership, 'slow-node-3');
    await detector.start();

    (detector as any).pendingPings.set('slow-node-3', { timestamp: Date.now(), sequenceNumber: 10 });
    (detector as any).handlePingTimeout('slow-node-3', 99); // wrong seq

    expect((detector as any).missedPings.get('slow-node-3')).toBe(0);
    // Pending ping should still be there since seq didn't match
    // (but pingTimers.cancel is called regardless)
    (detector as any).pendingPings.delete('slow-node-3');
    await detector.stop();
  });
});

// ---------------------------------------------------------------------------
// membership events wired through start()
// ---------------------------------------------------------------------------

describe('FailureDetector — member-joined / member-left events', () => {
  it('starts monitoring a node when member-joined fires', async () => {
    const { detector, membership } = makeDetector();
    await detector.start();

    membership.addMember({ id: 'new-peer', status: 'ALIVE', lastSeen: Date.now(), version: 1, metadata: { address: '127.0.0.1', port: 9200 } });
    // member-joined is emitted by addMember
    expect((detector as any).lastSeenTimestamps.has('new-peer')).toBe(true);
    await detector.stop();
  });

  it('stops monitoring a node when member-left fires', async () => {
    const { detector, membership } = makeDetector();
    addLiveMember(membership, 'leaving-peer');
    await detector.start();

    expect((detector as any).lastSeenTimestamps.has('leaving-peer')).toBe(true);

    membership.removeMember('leaving-peer');
    expect((detector as any).lastSeenTimestamps.has('leaving-peer')).toBe(false);
    await detector.stop();
  });
});

// ---------------------------------------------------------------------------
// enableLogging paths
// ---------------------------------------------------------------------------

describe('FailureDetector — enableLogging', () => {
  it('emits log events during start and stop with enableLogging=true', async () => {
    const { detector } = makeDetector({ enableLogging: true });
    const logs: string[] = [];
    detector.on('log', ({ message }) => logs.push(message));

    await detector.start();
    await detector.stop();

    expect(logs.some(m => m.includes('starting failure detection'))).toBe(true);
    expect(logs.some(m => m.includes('stopping failure detection'))).toBe(true);
  });

  it('emits log event when a HEARTBEAT is received with enableLogging=true', async () => {
    const { detector, transport, membership } = makeDetector({ enableLogging: true });
    addLiveMember(membership, 'log-peer');
    await detector.start();

    const logs: string[] = [];
    detector.on('log', ({ message }) => logs.push(message));

    deliverMessage(transport, heartbeatMsg('log-peer', 1));
    expect(logs.some(m => m.includes('received heartbeat from log-peer'))).toBe(true);
    await detector.stop();
  });

  it('emits log event when ping times out with enableLogging=true', async () => {
    const { detector, membership } = makeDetector({ enableLogging: true, maxMissedPings: 5 });
    addLiveMember(membership, 'log-peer-2');
    await detector.start();

    const logs: string[] = [];
    detector.on('log', ({ message }) => logs.push(message));

    (detector as any).pendingPings.set('log-peer-2', { timestamp: Date.now(), sequenceNumber: 1 });
    (detector as any).handlePingTimeout('log-peer-2', 1);
    expect(logs.some(m => m.includes('ping timeout for log-peer-2'))).toBe(true);
    await detector.stop();
  });
});
