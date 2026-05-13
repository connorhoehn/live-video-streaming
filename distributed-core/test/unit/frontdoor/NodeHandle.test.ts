import { NodeHandle } from '../../../src/frontdoor/NodeHandle';
import { Node } from '../../../src/common/Node';

function makeNode(): jest.Mocked<Node> {
  const cluster = { on: jest.fn(), off: jest.fn() } as any;
  return {
    id: 'node-abc',
    cluster,
    router: { route: jest.fn() } as any,
    connections: { getAll: jest.fn() } as any,
    pubsub: { publish: jest.fn() } as any,
    presence: { track: jest.fn() } as any,
    channels: { join: jest.fn() } as any,
    messageRouter: { dispatch: jest.fn() } as any,
    durableQueue: { enqueue: jest.fn() } as any,
    peer: { stats: jest.fn() } as any,
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    isRunning: jest.fn().mockReturnValue(true),
    getMemberCount: jest.fn().mockReturnValue(3),
    getMembership: jest.fn().mockReturnValue(new Map([['n1', { status: 'alive', lastSeen: 1000 }]])),
    sendToPeer: jest.fn().mockResolvedValue(undefined),
    requestPeer: jest.fn().mockResolvedValue({ ok: true }),
    onPeerMessage: jest.fn().mockReturnValue(() => undefined),
    onPeerRequest: jest.fn().mockReturnValue(() => undefined),
  } as unknown as jest.Mocked<Node>;
}

describe('NodeHandle', () => {
  let node: jest.Mocked<Node>;
  let handle: NodeHandle;

  beforeEach(() => {
    node = makeNode();
    handle = new NodeHandle(node as unknown as Node);
  });

  it('exposes the underlying node', () => {
    expect(handle.node).toBe(node);
  });

  describe('lifecycle', () => {
    it('start() delegates to node.start()', async () => {
      await handle.start();
      expect(node.start).toHaveBeenCalledTimes(1);
    });

    it('stop() delegates to node.stop()', async () => {
      await handle.stop();
      expect(node.stop).toHaveBeenCalledTimes(1);
    });

    it('isRunning() delegates to node.isRunning()', () => {
      expect(handle.isRunning()).toBe(true);
      expect(node.isRunning).toHaveBeenCalled();
    });
  });

  describe('identity', () => {
    it('id getter returns node.id', () => {
      expect(handle.id).toBe('node-abc');
    });
  });

  describe('subsystem accessors', () => {
    it('getCluster() returns node.cluster', () => {
      expect(handle.getCluster()).toBe(node.cluster);
    });

    it('getRouter() returns node.router', () => {
      expect(handle.getRouter()).toBe(node.router);
    });

    it('getConnections() returns node.connections', () => {
      expect(handle.getConnections()).toBe(node.connections);
    });

    it('getPubSub() returns node.pubsub', () => {
      expect(handle.getPubSub()).toBe(node.pubsub);
    });

    it('getPresence() returns node.presence', () => {
      expect(handle.getPresence()).toBe(node.presence);
    });

    it('getChannels() returns node.channels', () => {
      expect(handle.getChannels()).toBe(node.channels);
    });

    it('getMessageRouter() returns node.messageRouter', () => {
      expect(handle.getMessageRouter()).toBe(node.messageRouter);
    });

    it('getDurableQueue() returns node.durableQueue', () => {
      expect(handle.getDurableQueue()).toBe(node.durableQueue);
    });

    it('peer getter returns node.peer', () => {
      expect(handle.peer).toBe(node.peer);
    });
  });

  describe('membership', () => {
    it('getMemberCount() delegates to node.getMemberCount()', () => {
      expect(handle.getMemberCount()).toBe(3);
      expect(node.getMemberCount).toHaveBeenCalled();
    });

    it('getMembership() delegates to node.getMembership()', () => {
      const map = handle.getMembership();
      expect(node.getMembership).toHaveBeenCalled();
      expect(map.get('n1')).toEqual({ status: 'alive', lastSeen: 1000 });
    });
  });

  describe('peer messaging', () => {
    it('sendToPeer() delegates to node.sendToPeer() with all args', async () => {
      await handle.sendToPeer('peer-1', 'greet', { hello: true }, { timeoutMs: 1000 });
      expect(node.sendToPeer).toHaveBeenCalledWith('peer-1', 'greet', { hello: true }, { timeoutMs: 1000 });
    });

    it('requestPeer() delegates to node.requestPeer() and forwards the response', async () => {
      const res = await handle.requestPeer('peer-2', 'ping', null);
      expect(node.requestPeer).toHaveBeenCalledWith('peer-2', 'ping', null, undefined);
      expect(res).toEqual({ ok: true });
    });

    it('onPeerMessage() delegates to node.onPeerMessage() and returns the unsubscribe fn', () => {
      const handler = jest.fn();
      const unsub = handle.onPeerMessage('topic-a', handler);
      expect(node.onPeerMessage).toHaveBeenCalledWith('topic-a', handler);
      expect(typeof unsub).toBe('function');
    });

    it('onPeerRequest() delegates to node.onPeerRequest() and returns the unsubscribe fn', () => {
      const handler = jest.fn();
      const unsub = handle.onPeerRequest('rpc-a', handler);
      expect(node.onPeerRequest).toHaveBeenCalledWith('rpc-a', handler);
      expect(typeof unsub).toBe('function');
    });
  });

  describe('cluster event delegation', () => {
    it('on() delegates to node.cluster.on() and returns `this`', () => {
      const listener = jest.fn();
      const ret = handle.on('member:joined', listener);
      expect((node.cluster as any).on).toHaveBeenCalledWith('member:joined', listener);
      expect(ret).toBe(handle);
    });

    it('off() delegates to node.cluster.off() and returns `this`', () => {
      const listener = jest.fn();
      const ret = handle.off('member:left', listener);
      expect((node.cluster as any).off).toHaveBeenCalledWith('member:left', listener);
      expect(ret).toBe(handle);
    });
  });
});
