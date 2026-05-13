/**
 * Coverage-gap tests for ChannelManager (src/gateway/channel/ChannelManager.ts).
 * The existing test covers: createChannel, joinChannel, leaveChannel, getMembers,
 * destroyChannel (non-owner), getStats, cleanupEmptyChannels, handleRemoteMessage
 * (create/join/leave/destroy/sync), sendToNode, destroy.
 *
 * This file covers the remaining uncovered lines:
 *   191      broadcastToChannel → sendToCluster
 *   207      destroyChannel → sendToCluster when isOwner
 *   295      handleRemoteMessage 'join' auto-create when channel unknown
 *   317-318  handleRemoteMessage 'broadcast'
 *   351-383  handleMembershipChange (ownership transfer)
 *   434-459  sendToCluster (multiple alive cluster members)
 */

import { EventEmitter } from 'events';
import { ChannelManager } from '../../../../src/gateway/channel/ChannelManager';
import { Message, MessageType } from '../../../../src/types';

// ---------------------------------------------------------------------------
// Helpers (same pattern as existing test)
// ---------------------------------------------------------------------------

class MockTransport extends EventEmitter {
  private _listeners: Array<(msg: Message) => void> = [];
  readonly sent: Array<{ msg: Message; target: any }> = [];

  onMessage(cb: (msg: Message) => void): void { this._listeners.push(cb); }
  removeMessageListener(cb: (msg: Message) => void): void {
    const i = this._listeners.indexOf(cb);
    if (i >= 0) this._listeners.splice(i, 1);
  }
  async send(msg: Message, target: any): Promise<void> { this.sent.push({ msg, target }); }
  getLocalNodeInfo(): any { return { id: 'node-1', address: '127.0.0.1', port: 9000 }; }
  deliver(msg: Message): void { this._listeners.forEach((cb) => cb(msg)); }
}

class MockCluster extends EventEmitter {
  hashRing: { getNode: (key: string) => string };

  constructor(
    private localId = 'node-1',
    private members: Map<string, any> = new Map([
      ['node-1', { id: 'node-1', status: 'ALIVE', metadata: { address: '127.0.0.1', port: 9000 } }],
      ['node-2', { id: 'node-2', status: 'ALIVE', metadata: { address: '127.0.0.1', port: 9001 } }],
    ]),
    ownerFn: (key: string) => string = (k) => (k.startsWith('a') ? 'node-1' : 'node-2'),
  ) {
    super();
    this.hashRing = { getNode: ownerFn };
  }

  getMembership(): Map<string, any> { return this.members; }
}

function customMsg(action: string, extra: Record<string, unknown> = {}): Message {
  return {
    id: `m-${action}`,
    type: MessageType.CUSTOM,
    data: { subsystem: 'channel', action, ...extra },
    sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
    timestamp: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// broadcastToChannel → sendToCluster (lines 191, 434-459)
// ---------------------------------------------------------------------------

describe('ChannelManager.broadcastToChannel', () => {
  it('sends to all alive remote members (lines 191, 434-459)', async () => {
    const transport = new MockTransport();
    const cluster = new MockCluster();
    const mgr = new ChannelManager('node-1', transport as any, cluster as any);
    mgr.createChannel('b-test');

    await mgr.broadcastToChannel('b-test', { hello: 'world' });

    // node-2 is alive and remote — should receive the broadcast message
    expect(transport.sent.length).toBeGreaterThanOrEqual(1);
    const targets = transport.sent.map((s) => s.target.id);
    expect(targets).toContain('node-2');
    expect(targets).not.toContain('node-1'); // self excluded
    mgr.destroy();
  });

  it('skips non-alive members in sendToCluster', async () => {
    const transport = new MockTransport();
    const members = new Map<string, any>([
      ['node-1', { id: 'node-1', status: 'ALIVE', metadata: {} }],
      ['node-2', { id: 'node-2', status: 'DEAD', metadata: {} }],
      ['node-3', { id: 'node-3', status: 'ALIVE', metadata: { address: '10.0.0.3', port: 9003 } }],
    ]);
    const cluster = new MockCluster('node-1', members);
    const mgr = new ChannelManager('node-1', transport as any, cluster as any);

    await mgr.broadcastToChannel('any-ch', 'payload');

    const targets = transport.sent.map((s) => s.target.id);
    expect(targets).not.toContain('node-2'); // DEAD → skipped
    expect(targets).toContain('node-3');
    mgr.destroy();
  });
});

// ---------------------------------------------------------------------------
// destroyChannel → sendToCluster when isOwner (line 207)
// ---------------------------------------------------------------------------

describe('ChannelManager.destroyChannel when owner', () => {
  it('calls sendToCluster when destroying an owned channel (line 207)', async () => {
    const transport = new MockTransport();
    const cluster = new MockCluster('node-1', new Map([
      ['node-1', { id: 'node-1', status: 'ALIVE', metadata: {} }],
      ['node-2', { id: 'node-2', status: 'ALIVE', metadata: { address: '10.0.0.2', port: 4002 } }],
    ]), () => 'node-1'); // local node owns everything

    const mgr = new ChannelManager('node-1', transport as any, cluster as any);
    mgr.createChannel('owned-ch');
    transport.sent.length = 0; // clear the createChannel sendToCluster call

    mgr.destroyChannel('owned-ch');
    // Flush async sendToCluster
    await Promise.resolve();

    const destroyMsgs = transport.sent.filter((s) => s.msg.data?.action === 'destroy');
    expect(destroyMsgs.length).toBeGreaterThanOrEqual(1);
    mgr.destroy();
  });
});

// ---------------------------------------------------------------------------
// handleRemoteMessage — 'join' auto-create (line 295)
// ---------------------------------------------------------------------------

describe('ChannelManager — remote join auto-creates channel (line 295)', () => {
  it('auto-creates the channel when not yet known locally', () => {
    const transport = new MockTransport();
    const cluster = new MockCluster();
    const mgr = new ChannelManager('node-1', transport as any, cluster as any);

    const events: unknown[] = [];
    mgr.on('channel-created', (info) => events.push(info));

    transport.deliver(customMsg('join', { channelId: 'b-unknown', clientId: 'user-1' }));

    const ch = mgr.getChannel('b-unknown');
    expect(ch).toBeDefined();
    expect(events.length).toBeGreaterThanOrEqual(1); // channel-created emitted
    mgr.destroy();
  });
});

// ---------------------------------------------------------------------------
// handleRemoteMessage — 'broadcast' case (lines 317-318)
// ---------------------------------------------------------------------------

describe('ChannelManager — remote broadcast message (lines 317-318)', () => {
  it('emits channel-broadcast with channelId, payload, excludeClientId', () => {
    const transport = new MockTransport();
    const cluster = new MockCluster();
    const mgr = new ChannelManager('node-1', transport as any, cluster as any);
    mgr.createChannel('b-ch');

    const broadcasts: unknown[] = [];
    mgr.on('channel-broadcast', (ev) => broadcasts.push(ev));

    transport.deliver(customMsg('broadcast', {
      channelId: 'b-ch',
      payload: { msg: 'hello' },
      excludeClientId: 'client-99',
    }));

    expect(broadcasts).toHaveLength(1);
    expect((broadcasts[0] as any).channelId).toBe('b-ch');
    expect((broadcasts[0] as any).payload).toEqual({ msg: 'hello' });
    expect((broadcasts[0] as any).excludeClientId).toBe('client-99');
    mgr.destroy();
  });
});

// ---------------------------------------------------------------------------
// handleRemoteMessage — unknown action (default branch, line 351)
// ---------------------------------------------------------------------------

describe('ChannelManager — remote message with unknown action (line 351)', () => {
  it('does not throw for an unknown action', () => {
    const transport = new MockTransport();
    const cluster = new MockCluster();
    const mgr = new ChannelManager('node-1', transport as any, cluster as any);
    expect(() => transport.deliver(customMsg('unknown-action', { channelId: 'x' }))).not.toThrow();
    mgr.destroy();
  });
});

// ---------------------------------------------------------------------------
// handleMembershipChange (lines 351-383)
// ---------------------------------------------------------------------------

describe('ChannelManager.handleMembershipChange', () => {
  it('emits ownership-gained when local node becomes new owner', () => {
    // Initially node-2 owns channels; after membership update, node-1 owns them
    let ownerReturn = 'node-2';
    const cluster = new MockCluster(
      'node-1', new Map([
        ['node-1', { id: 'node-1', status: 'ALIVE', metadata: {} }],
        ['node-2', { id: 'node-2', status: 'ALIVE', metadata: {} }],
      ]),
      () => ownerReturn,
    );

    const transport = new MockTransport();
    const mgr = new ChannelManager('node-1', transport as any, cluster as any);
    // Create channel while node-2 is owner
    mgr.createChannel('ch-transfer');
    expect(mgr.getChannel('ch-transfer')?.ownerNodeId).toBe('node-2');

    const gained: unknown[] = [];
    mgr.on('ownership-gained', (ev) => gained.push(ev));

    // Simulate ownership transfer: node-1 now owns the channel
    ownerReturn = 'node-1';
    cluster.emit('membership-updated', {});

    expect(gained).toHaveLength(1);
    expect((gained[0] as any).channelId).toBe('ch-transfer');
    mgr.destroy();
  });

  it('emits ownership-lost and syncs state to new owner when local node was owner', async () => {
    let ownerReturn = 'node-1';
    const cluster = new MockCluster(
      'node-1', new Map([
        ['node-1', { id: 'node-1', status: 'ALIVE', metadata: {} }],
        ['node-2', { id: 'node-2', status: 'ALIVE', metadata: { address: '10.0.0.2', port: 4002 } }],
      ]),
      () => ownerReturn,
    );

    const transport = new MockTransport();
    const mgr = new ChannelManager('node-1', transport as any, cluster as any);
    mgr.createChannel('ch-mine');
    mgr.joinChannel('ch-mine', 'user-1');
    transport.sent.length = 0; // clear prior sends

    const lost: unknown[] = [];
    mgr.on('ownership-lost', (ev) => lost.push(ev));

    // node-2 takes over ownership
    ownerReturn = 'node-2';
    cluster.emit('membership-updated', {});
    await Promise.resolve(); // flush sendToNode

    expect(lost).toHaveLength(1);
    expect((lost[0] as any).channelId).toBe('ch-mine');
    expect((lost[0] as any).newOwner).toBe('node-2');

    // sync message should have been sent to node-2
    const syncMsgs = transport.sent.filter((s) => s.msg.data?.action === 'sync');
    expect(syncMsgs.length).toBeGreaterThanOrEqual(1);
    mgr.destroy();
  });

  it('no-op when ownership does not change', () => {
    const cluster = new MockCluster('node-1', new Map([
      ['node-1', { id: 'node-1', status: 'ALIVE', metadata: {} }],
    ]), () => 'node-1'); // always node-1

    const transport = new MockTransport();
    const mgr = new ChannelManager('node-1', transport as any, cluster as any);
    mgr.createChannel('ch-stable');
    transport.sent.length = 0;

    const gained: unknown[] = [];
    const lost: unknown[] = [];
    mgr.on('ownership-gained', (ev) => gained.push(ev));
    mgr.on('ownership-lost', (ev) => lost.push(ev));

    cluster.emit('membership-updated', {}); // owner unchanged

    expect(gained).toHaveLength(0);
    expect(lost).toHaveLength(0);
    mgr.destroy();
  });
});
