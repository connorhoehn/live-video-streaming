/**
 * Integration test: peer-addressed delivery end-to-end on a 3-node
 * in-memory cluster (v0.4.3).
 *
 * Verifies acceptance criteria #1, #2, and #3 from the v0.4.3 task:
 *   - sendToPeer + onPeerMessage round-trip
 *   - requestPeer round-trip
 *   - LEAVING peer rejection / allowLeaving opt-out
 */

import { createCluster } from '../../../src/frontdoor/createCluster';
import { ClusterHandle } from '../../../src/frontdoor/ClusterHandle';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import { PeerNotAliveError } from '../../../src/common/errors';

describe('Peer-addressed delivery (in-memory)', () => {
  let cluster: ClusterHandle | null = null;

  afterEach(async () => {
    if (cluster) {
      await cluster.stop();
      cluster = null;
    }
    InMemoryAdapter.clearRegistry();
  }, 60000);

  it('sendToPeer delivers to the matching onPeerMessage handler', async () => {
    cluster = await createCluster({ size: 3, transport: 'in-memory', autoStart: true });
    expect(await cluster.waitForConvergence(15000)).toBe(true);

    const node0 = cluster.getNode(0);
    const node1 = cluster.getNode(1);

    const received: Array<{ from: string; payload: any }> = [];
    node1.onPeerMessage<{ hi: boolean }>('app.test', (ctx) => {
      received.push({ from: ctx.from, payload: ctx.payload });
    });

    await node0.sendToPeer(node1.id, 'app.test', { hi: true });

    // Allow next-tick delivery + handler to run.
    await new Promise((r) => setTimeout(r, 50));

    expect(received.length).toBe(1);
    expect(received[0].from).toBe(node0.id);
    expect(received[0].payload).toEqual({ hi: true });
  }, 30000);

  it('requestPeer round-trips through onPeerRequest', async () => {
    cluster = await createCluster({ size: 3, transport: 'in-memory', autoStart: true });
    expect(await cluster.waitForConvergence(15000)).toBe(true);

    const node0 = cluster.getNode(0);
    const node1 = cluster.getNode(1);

    node1.onPeerRequest<{ x: number }, { y: number }>('app.double', async (ctx) => {
      return { y: ctx.payload.x * 2 };
    });

    const reply = await node0.requestPeer<{ x: number }, { y: number }>(
      node1.id,
      'app.double',
      { x: 21 },
      { timeoutMs: 2000 },
    );
    expect(reply).toEqual({ y: 42 });
  }, 30000);

  it('rejects sends to a LEAVING peer with PeerNotAliveError', async () => {
    cluster = await createCluster({ size: 3, transport: 'in-memory', autoStart: true });
    expect(await cluster.waitForConvergence(15000)).toBe(true);

    const node0 = cluster.getNode(0);
    const node1 = cluster.getNode(1);

    // Mark node1 as LEAVING in node0's membership table directly.
    const member = node0.getCluster().membership.getMember(node1.id);
    expect(member).toBeDefined();
    member!.status = 'LEAVING' as any;

    await expect(node0.sendToPeer(node1.id, 'app.x', {})).rejects.toBeInstanceOf(PeerNotAliveError);

    // Opt-out lets it through.
    await expect(
      node0.sendToPeer(node1.id, 'app.x', {}, { allowLeaving: true }),
    ).resolves.toBeUndefined();
  }, 30000);
});
