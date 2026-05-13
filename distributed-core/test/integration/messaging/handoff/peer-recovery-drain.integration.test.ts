/**
 * Integration tests for the hinted-handoff queue (Phase F4 / v0.9.0).
 *
 * Verifies the brief's primary acceptance scenarios:
 *   1. Kill a peer; messages are durably hinted instead of dropped.
 *   2. On peer recovery, all hints drain to the recovered peer.
 *   3. Producer crash + restart preserves all queued hints (durability).
 */

import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import { Transport } from '../../../../src/transport/Transport';
import { Message, MessageType, NodeId } from '../../../../src/types';
import { PeerMessaging } from '../../../../src/messaging/peer/PeerMessaging';
import { HintedHandoffQueue } from '../../../../src/messaging/handoff';

// ---------------------------------------------------------------------------
// Test rig — a tiny in-memory wire fabric backed by a shared registry, plus
// a mock cluster manager. This mirrors the pattern used in the PeerMessaging
// unit tests but exercises 3 nodes simultaneously and supports kill/restart.
// ---------------------------------------------------------------------------

interface MockMember {
  id: string;
  status: string;
  metadata?: { address?: string; port?: number };
}

class MockMembership extends EventEmitter {
  private members = new Map<string, MockMember>();
  add(m: MockMember): void { this.members.set(m.id, m); }
  setStatus(id: string, status: string): void {
    const m = this.members.get(id);
    if (m) m.status = status;
  }
  getMember(id: string): MockMember | undefined { return this.members.get(id); }
  getAllMembers(): MockMember[] { return Array.from(this.members.values()); }
}

class MockClusterManager extends EventEmitter {
  public membership = new MockMembership();
}

class MockTransport extends Transport {
  private msgListeners: Array<(m: Message) => void> = [];
  /** Shared wire fabric. */
  private fabric: Map<string, MockTransport>;
  private nodeId: NodeId;
  /** When true, sends from this transport throw. */
  public deliveryEnabled = true;

  constructor(nodeId: NodeId, fabric: Map<string, MockTransport>) {
    super();
    this.nodeId = nodeId;
    this.fabric = fabric;
    this.fabric.set(nodeId.id, this);
  }
  async start(): Promise<void> { /* noop */ }
  async stop(): Promise<void> { /* noop */ }
  async send(message: Message, target: NodeId): Promise<void> {
    if (!this.deliveryEnabled) throw new Error('mock-send-failed');
    const dest = this.fabric.get(target.id);
    if (!dest) throw new Error(`no-route: ${target.id}`);
    if (!dest.deliveryEnabled) throw new Error('peer-down');
    process.nextTick(() => dest._receive(message));
  }
  onMessage(cb: (m: Message) => void): void { this.msgListeners.push(cb); }
  removeMessageListener(cb: (m: Message) => void): void {
    const i = this.msgListeners.indexOf(cb);
    if (i !== -1) this.msgListeners.splice(i, 1);
  }
  getConnectedNodes(): NodeId[] { return []; }
  getLocalNodeInfo(): NodeId { return this.nodeId; }
  _receive(message: Message): void {
    for (const l of [...this.msgListeners]) l(message);
  }
  /** Detach from the fabric, simulating shutdown. */
  detach(): void { this.fabric.delete(this.nodeId.id); }
}

interface NodeRig {
  id: string;
  cluster: MockClusterManager;
  transport: MockTransport;
  peer: PeerMessaging;
  handoff: HintedHandoffQueue;
  received: Array<{ topic: string; payload: any; from: string }>;
}

async function buildNode(id: string, fabric: Map<string, MockTransport>, dataDir: string, allIds: string[]): Promise<NodeRig> {
  const cluster = new MockClusterManager();
  for (const peerId of allIds) {
    cluster.membership.add({ id: peerId, status: 'ALIVE', metadata: { address: '127.0.0.1', port: 0 } });
  }
  const transport = new MockTransport({ id, address: '127.0.0.1', port: 0 }, fabric);
  const handoff = new HintedHandoffQueue({ dataDir: path.join(dataDir, id) });
  await handoff.start();
  const peer = new PeerMessaging(id, transport as any, cluster as any, {
    maxQueueSize: 200,
    defaultTimeoutMs: 200,
    hintedHandoff: handoff,
  });
  peer.start();

  const received: NodeRig['received'] = [];
  peer.onPeerMessage<any>('hh.test', (ctx) => {
    received.push({ topic: ctx.topic, payload: ctx.payload, from: ctx.from });
  });

  return { id, cluster, transport, peer, handoff, received };
}

/**
 * Drain pending hints for `targetId` and replay them through PeerMessaging.
 * Mirrors the trivial "wire it up on 'node-recovered'" sketch from the brief
 * — we don't bake it into PeerMessaging itself because the brief explicitly
 * says F4 ships the primitive only.
 */
async function drainAndReplay(rig: NodeRig, targetId: string): Promise<void> {
  for await (const hint of rig.handoff.drain(targetId)) {
    try {
      const wrapped: { topic: string; payload: unknown } = JSON.parse(hint.payload.toString('utf8'));
      await rig.peer.sendToPeer(targetId, wrapped.topic, wrapped.payload);
      await rig.handoff.ack(hint.id);
    } catch {
      await rig.handoff.nack(hint.id);
    }
  }
}

async function shutdownNode(rig: NodeRig): Promise<void> {
  rig.peer.stop();
  rig.transport.detach();
  await rig.handoff.stop();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Hinted handoff: peer recovery drain', () => {
  let baseDir: string;
  let fabric: Map<string, MockTransport>;
  let nodes: NodeRig[];

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hh-itest-'));
    fabric = new Map();
    nodes = [];
  });

  afterEach(async () => {
    for (const n of nodes) {
      try { await shutdownNode(n); } catch { /* already gone */ }
    }
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it('queues hints when peer is DEAD and drains them all on recovery', async () => {
    const ids = ['node-0', 'node-1', 'node-2'];
    for (const id of ids) {
      nodes.push(await buildNode(id, fabric, baseDir, ids));
    }
    const node0 = nodes[0];
    const node2 = nodes[2];

    // Kill node-2: detach its transport and mark DEAD in node-0's membership.
    node2.transport.detach();
    node0.cluster.membership.setStatus('node-2', 'DEAD');

    // Send 100 messages from node-0 to node-2. Each goes via hinted-handoff.
    for (let i = 0; i < 100; i++) {
      await node0.peer.sendToPeer('node-2', 'hh.test', { i });
    }
    expect(node0.handoff.sizeFor('node-2')).toBe(100);

    // Restart node-2: re-attach transport, mark ALIVE on node-0.
    fabric.set('node-2', node2.transport); // re-register
    (node2.transport as any).deliveryEnabled = true;
    node0.cluster.membership.setStatus('node-2', 'ALIVE');

    await drainAndReplay(node0, 'node-2');

    // Wait briefly for nextTick deliveries to flush.
    await new Promise((r) => setTimeout(r, 50));

    expect(node0.handoff.sizeFor('node-2')).toBe(0);
    expect(node2.received.length).toBe(100);
    // Verify ordering preserved.
    const indices = node2.received.map((r) => r.payload.i);
    expect(indices).toEqual([...Array(100).keys()]);
  }, 30000);

  it('survives a producer crash with 50 hints in-flight', async () => {
    const ids = ['producer', 'consumer'];
    const dirA = path.join(baseDir, 'producer');

    // Build only the producer; consumer comes online later.
    const cluster = new MockClusterManager();
    for (const id of ids) {
      cluster.membership.add({ id, status: 'ALIVE', metadata: { address: '127.0.0.1', port: 0 } });
    }
    cluster.membership.setStatus('consumer', 'DEAD');
    const transport = new MockTransport({ id: 'producer', address: '127.0.0.1', port: 0 }, fabric);

    const handoff1 = new HintedHandoffQueue({ dataDir: dirA });
    await handoff1.start();
    const peer1 = new PeerMessaging('producer', transport as any, cluster as any, {
      maxQueueSize: 200,
      defaultTimeoutMs: 200,
      hintedHandoff: handoff1,
    });
    peer1.start();

    for (let i = 0; i < 50; i++) {
      await peer1.sendToPeer('consumer', 'hh.test', { i });
    }
    expect(handoff1.sizeFor('consumer')).toBe(50);

    // Simulate a crash: do NOT call peer1.stop(), do NOT call handoff1.stop().
    // (In real life this is SIGKILL.)
    transport.detach();

    // Restart: open the same dataDir.
    const handoff2 = new HintedHandoffQueue({ dataDir: dirA });
    await handoff2.start();
    expect(handoff2.sizeFor('consumer')).toBe(50);

    // Bring the consumer online.
    const consumerCluster = new MockClusterManager();
    for (const id of ids) {
      consumerCluster.membership.add({ id, status: 'ALIVE', metadata: { address: '127.0.0.1', port: 0 } });
    }
    const consumerTransport = new MockTransport({ id: 'consumer', address: '127.0.0.1', port: 0 }, fabric);
    const consumerPeer = new PeerMessaging('consumer', consumerTransport as any, consumerCluster as any, {
      maxQueueSize: 200,
      defaultTimeoutMs: 200,
    });
    consumerPeer.start();
    const seen: any[] = [];
    consumerPeer.onPeerMessage<any>('hh.test', (ctx) => { seen.push(ctx.payload); });

    // Restart the producer side.
    const producerTransport2 = new MockTransport({ id: 'producer', address: '127.0.0.1', port: 0 }, fabric);
    const producerCluster2 = new MockClusterManager();
    for (const id of ids) {
      producerCluster2.membership.add({ id, status: 'ALIVE', metadata: { address: '127.0.0.1', port: 0 } });
    }
    const peer2 = new PeerMessaging('producer', producerTransport2 as any, producerCluster2 as any, {
      maxQueueSize: 200,
      defaultTimeoutMs: 200,
      hintedHandoff: handoff2,
    });
    peer2.start();

    // Drain.
    for await (const hint of handoff2.drain('consumer')) {
      const wrapped: { topic: string; payload: unknown } = JSON.parse(hint.payload.toString('utf8'));
      await peer2.sendToPeer('consumer', wrapped.topic, wrapped.payload);
      await handoff2.ack(hint.id);
    }
    await new Promise((r) => setTimeout(r, 50));

    expect(seen.length).toBe(50);
    expect(handoff2.sizeFor('consumer')).toBe(0);

    // Cleanup
    peer2.stop();
    consumerPeer.stop();
    producerTransport2.detach();
    consumerTransport.detach();
    await handoff2.stop();
    // handoff1 was crashed; close it gracefully now.
    try { await handoff1.stop(); } catch { /* fine */ }
  }, 30000);
});
