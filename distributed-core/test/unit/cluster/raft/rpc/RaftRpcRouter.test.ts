import { RaftRpcRouter, RaftRpcSignatureError } from '../../../../../src/cluster/raft/rpc/RaftRpcRouter';
import type { RaftRpcSigner } from '../../../../../src/cluster/raft/rpc/RaftRpcRouter';
import { RAFT_TOPICS } from '../../../../../src/cluster/raft/rpc-types';
import { KeyManager } from '../../../../../src/identity/KeyManager';
import { MetricsRegistry } from '../../../../../src/monitoring/metrics/MetricsRegistry';
import type {
  RequestVoteRequest,
  RequestVoteResponse,
  PreVoteRequest,
  PreVoteResponse,
  AppendEntriesRequest,
  AppendEntriesResponse,
  InstallSnapshotRequest,
  InstallSnapshotResponse,
  ClientWriteRequest,
  ClientWriteResponse,
  ClientReadRequest,
  ClientReadResponse,
} from '../../../../../src/cluster/raft/rpc-types';

// ---------------------------------------------------------------------------
// Mock PeerMessaging
// ---------------------------------------------------------------------------

interface RequestPeerCall {
  peerId: string;
  topic: string;
  payload: unknown;
  opts: Record<string, unknown> | undefined;
}

class MockPeerMessaging {
  requestPeerCalls: RequestPeerCall[] = [];
  handlers = new Map<string, Function>();

  /** Canned response returned by requestPeer. Tests can override per-call. */
  nextResponse: unknown = {};

  async requestPeer(
    peerId: string,
    topic: string,
    payload: unknown,
    opts?: Record<string, unknown>,
  ): Promise<unknown> {
    this.requestPeerCalls.push({ peerId, topic, payload, opts });
    return this.nextResponse;
  }

  onPeerRequest(topic: string, handler: Function): () => void {
    this.handlers.set(topic, handler);
    return () => {
      this.handlers.delete(topic);
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRouter(
  mock: MockPeerMessaging,
  config?: ConstructorParameters<typeof RaftRpcRouter>[2],
): RaftRpcRouter {
  return new RaftRpcRouter(mock as any, 'node-1', config);
}

const sampleRequestVote: RequestVoteRequest = {
  term: 3,
  candidateId: 'node-1',
  lastLogIndex: 10,
  lastLogTerm: 2,
};

const samplePreVote: PreVoteRequest = {
  term: 4,
  candidateId: 'node-1',
  lastLogIndex: 11,
  lastLogTerm: 3,
};

const sampleAppendEntries: AppendEntriesRequest = {
  term: 3,
  leaderId: 'node-1',
  prevLogIndex: 9,
  prevLogTerm: 2,
  entries: [],
  leaderCommit: 8,
};

const sampleInstallSnapshot: InstallSnapshotRequest = {
  term: 3,
  leaderId: 'node-1',
  lastIncludedIndex: 100,
  lastIncludedTerm: 2,
  state: { timestamp: 1, version: 1, entities: {}, nodeId: 'node-1' },
  clusterConfig: { members: ['node-1', 'node-2'] },
  sessions: {},
};

const sampleClientWrite: ClientWriteRequest = {
  sessionId: 'sess-1',
  sequenceNumber: 1,
  update: {
    entityId: 'entity-1',
    ownerNodeId: 'node-1',
    version: 1,
    timestamp: Date.now(),
    metadata: { key: 'x', value: 42 },
  } as any,
};

const sampleClientRead: ClientReadRequest = {
  entityId: 'entity-1',
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RaftRpcRouter', () => {
  let mock: MockPeerMessaging;
  let router: RaftRpcRouter;

  beforeEach(() => {
    mock = new MockPeerMessaging();
    router = makeRouter(mock);
  });

  // -----------------------------------------------------------------------
  // Outbound RPCs — topic + timeout
  // -----------------------------------------------------------------------

  describe('outbound RPCs', () => {
    it('requestVote sends to raft.request-vote with election timeout', async () => {
      mock.nextResponse = { term: 3, voteGranted: true };
      const res = await router.requestVote('node-2', sampleRequestVote);

      expect(mock.requestPeerCalls).toHaveLength(1);
      const call = mock.requestPeerCalls[0];
      expect(call.peerId).toBe('node-2');
      expect(call.topic).toBe(RAFT_TOPICS.REQUEST_VOTE);
      expect(call.payload).toEqual(sampleRequestVote);
      expect(call.opts).toEqual({ timeoutMs: 500 });
      expect(res).toEqual({ term: 3, voteGranted: true });
    });

    it('preVote sends to raft.pre-vote with election timeout', async () => {
      mock.nextResponse = { term: 4, voteGranted: false };
      const res = await router.preVote('node-3', samplePreVote);

      expect(mock.requestPeerCalls).toHaveLength(1);
      const call = mock.requestPeerCalls[0];
      expect(call.peerId).toBe('node-3');
      expect(call.topic).toBe(RAFT_TOPICS.PRE_VOTE);
      expect(call.payload).toEqual(samplePreVote);
      expect(call.opts).toEqual({ timeoutMs: 500 });
      expect(res).toEqual({ term: 4, voteGranted: false });
    });

    it('appendEntries sends to raft.append-entries with short heartbeat timeout', async () => {
      mock.nextResponse = { term: 3, success: true, matchIndex: 10 };
      const res = await router.appendEntries('node-2', sampleAppendEntries);

      expect(mock.requestPeerCalls).toHaveLength(1);
      const call = mock.requestPeerCalls[0];
      expect(call.peerId).toBe('node-2');
      expect(call.topic).toBe(RAFT_TOPICS.APPEND_ENTRIES);
      expect(call.payload).toEqual(sampleAppendEntries);
      expect(call.opts).toEqual({ timeoutMs: 200 });
      expect(res).toEqual({ term: 3, success: true, matchIndex: 10 });
    });

    it('installSnapshot sends to raft.install-snapshot with long timeout', async () => {
      mock.nextResponse = { term: 3 };
      const res = await router.installSnapshot('node-2', sampleInstallSnapshot);

      expect(mock.requestPeerCalls).toHaveLength(1);
      const call = mock.requestPeerCalls[0];
      expect(call.peerId).toBe('node-2');
      expect(call.topic).toBe(RAFT_TOPICS.INSTALL_SNAPSHOT);
      expect(call.payload).toEqual(sampleInstallSnapshot);
      expect(call.opts).toEqual({ timeoutMs: 30_000 });
      expect(res).toEqual({ term: 3 });
    });

    it('forwardWrite sends to raft.client-write with client timeout', async () => {
      mock.nextResponse = { success: true };
      const res = await router.forwardWrite('leader-1', sampleClientWrite);

      expect(mock.requestPeerCalls).toHaveLength(1);
      const call = mock.requestPeerCalls[0];
      expect(call.peerId).toBe('leader-1');
      expect(call.topic).toBe(RAFT_TOPICS.CLIENT_WRITE);
      expect(call.payload).toEqual(sampleClientWrite);
      expect(call.opts).toEqual({ timeoutMs: 5_000 });
      expect(res).toEqual({ success: true });
    });

    it('forwardRead sends to raft.client-read with client timeout', async () => {
      mock.nextResponse = { success: true, record: null };
      const res = await router.forwardRead('leader-1', sampleClientRead);

      expect(mock.requestPeerCalls).toHaveLength(1);
      const call = mock.requestPeerCalls[0];
      expect(call.peerId).toBe('leader-1');
      expect(call.topic).toBe(RAFT_TOPICS.CLIENT_READ);
      expect(call.payload).toEqual(sampleClientRead);
      expect(call.opts).toEqual({ timeoutMs: 5_000 });
      expect(res).toEqual({ success: true, record: null });
    });
  });

  // -----------------------------------------------------------------------
  // Custom timeout configuration
  // -----------------------------------------------------------------------

  describe('custom timeout config', () => {
    it('respects custom heartbeatTimeoutMs for appendEntries', async () => {
      const customRouter = makeRouter(mock, { heartbeatTimeoutMs: 100 });
      await customRouter.appendEntries('node-2', sampleAppendEntries);

      expect(mock.requestPeerCalls[0].opts).toEqual({ timeoutMs: 100 });
    });

    it('respects custom electionTimeoutMs for requestVote', async () => {
      const customRouter = makeRouter(mock, { electionTimeoutMs: 1000 });
      await customRouter.requestVote('node-2', sampleRequestVote);

      expect(mock.requestPeerCalls[0].opts).toEqual({ timeoutMs: 1000 });
    });

    it('respects custom electionTimeoutMs for preVote', async () => {
      const customRouter = makeRouter(mock, { electionTimeoutMs: 1000 });
      await customRouter.preVote('node-2', samplePreVote);

      expect(mock.requestPeerCalls[0].opts).toEqual({ timeoutMs: 1000 });
    });

    it('respects custom snapshotTimeoutMs for installSnapshot', async () => {
      const customRouter = makeRouter(mock, { snapshotTimeoutMs: 60_000 });
      await customRouter.installSnapshot('node-2', sampleInstallSnapshot);

      expect(mock.requestPeerCalls[0].opts).toEqual({ timeoutMs: 60_000 });
    });

    it('respects custom clientTimeoutMs for forwardWrite', async () => {
      const customRouter = makeRouter(mock, { clientTimeoutMs: 10_000 });
      await customRouter.forwardWrite('leader-1', sampleClientWrite);

      expect(mock.requestPeerCalls[0].opts).toEqual({ timeoutMs: 10_000 });
    });

    it('respects custom clientTimeoutMs for forwardRead', async () => {
      const customRouter = makeRouter(mock, { clientTimeoutMs: 10_000 });
      await customRouter.forwardRead('leader-1', sampleClientRead);

      expect(mock.requestPeerCalls[0].opts).toEqual({ timeoutMs: 10_000 });
    });
  });

  // -----------------------------------------------------------------------
  // Inbound handler registration
  // -----------------------------------------------------------------------

  describe('inbound handler registration', () => {
    it('onRequestVote registers handler on correct topic', () => {
      router.onRequestVote(async () => ({ term: 1, voteGranted: false }));

      expect(mock.handlers.has(RAFT_TOPICS.REQUEST_VOTE)).toBe(true);
    });

    it('onPreVote registers handler on correct topic', () => {
      router.onPreVote(async () => ({ term: 1, voteGranted: false }));

      expect(mock.handlers.has(RAFT_TOPICS.PRE_VOTE)).toBe(true);
    });

    it('onAppendEntries registers handler on correct topic', () => {
      router.onAppendEntries(async () => ({ term: 1, success: true, matchIndex: 0 }));

      expect(mock.handlers.has(RAFT_TOPICS.APPEND_ENTRIES)).toBe(true);
    });

    it('onInstallSnapshot registers handler on correct topic', () => {
      router.onInstallSnapshot(async () => ({ term: 1 }));

      expect(mock.handlers.has(RAFT_TOPICS.INSTALL_SNAPSHOT)).toBe(true);
    });

    it('onClientWrite registers handler on correct topic', () => {
      router.onClientWrite(async () => ({ success: true }));

      expect(mock.handlers.has(RAFT_TOPICS.CLIENT_WRITE)).toBe(true);
    });

    it('onClientRead registers handler on correct topic', () => {
      router.onClientRead(async () => ({ success: true }));

      expect(mock.handlers.has(RAFT_TOPICS.CLIENT_READ)).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Handler receives correct payload and from fields
  // -----------------------------------------------------------------------

  describe('handler invocation', () => {
    it('onRequestVote handler receives payload and from', async () => {
      let receivedReq: RequestVoteRequest | undefined;
      let receivedFrom: string | undefined;

      router.onRequestVote(async (req, from) => {
        receivedReq = req;
        receivedFrom = from;
        return { term: 3, voteGranted: true };
      });

      const handler = mock.handlers.get(RAFT_TOPICS.REQUEST_VOTE)!;
      const result = await handler({
        payload: sampleRequestVote,
        from: 'node-5',
        topic: RAFT_TOPICS.REQUEST_VOTE,
        envelope: {} as any,
      });

      expect(receivedReq).toEqual(sampleRequestVote);
      expect(receivedFrom).toBe('node-5');
      expect(result).toEqual({ term: 3, voteGranted: true });
    });

    it('onAppendEntries handler receives payload and from', async () => {
      let receivedReq: AppendEntriesRequest | undefined;
      let receivedFrom: string | undefined;

      router.onAppendEntries(async (req, from) => {
        receivedReq = req;
        receivedFrom = from;
        return { term: 3, success: true, matchIndex: 10 };
      });

      const handler = mock.handlers.get(RAFT_TOPICS.APPEND_ENTRIES)!;
      const result = await handler({
        payload: sampleAppendEntries,
        from: 'node-3',
        topic: RAFT_TOPICS.APPEND_ENTRIES,
        envelope: {} as any,
      });

      expect(receivedReq).toEqual(sampleAppendEntries);
      expect(receivedFrom).toBe('node-3');
      expect(result).toEqual({ term: 3, success: true, matchIndex: 10 });
    });

    it('onClientWrite handler receives payload and from', async () => {
      let receivedReq: ClientWriteRequest | undefined;
      let receivedFrom: string | undefined;

      router.onClientWrite(async (req, from) => {
        receivedReq = req;
        receivedFrom = from;
        return { success: true };
      });

      const handler = mock.handlers.get(RAFT_TOPICS.CLIENT_WRITE)!;
      const result = await handler({
        payload: sampleClientWrite,
        from: 'follower-1',
        topic: RAFT_TOPICS.CLIENT_WRITE,
        envelope: {} as any,
      });

      expect(receivedReq).toEqual(sampleClientWrite);
      expect(receivedFrom).toBe('follower-1');
      expect(result).toEqual({ success: true });
    });
  });

  // -----------------------------------------------------------------------
  // stop() unsubscribes all handlers
  // -----------------------------------------------------------------------

  describe('lifecycle', () => {
    it('stop() unsubscribes all registered handlers', () => {
      router.onRequestVote(async () => ({ term: 1, voteGranted: false }));
      router.onPreVote(async () => ({ term: 1, voteGranted: false }));
      router.onAppendEntries(async () => ({ term: 1, success: false, matchIndex: 0 }));
      router.onInstallSnapshot(async () => ({ term: 1 }));
      router.onClientWrite(async () => ({ success: false }));
      router.onClientRead(async () => ({ success: false }));

      expect(mock.handlers.size).toBe(6);

      router.stop();

      expect(mock.handlers.size).toBe(0);
    });

    it('start() sets running to true', () => {
      expect(router.running).toBe(false);
      router.start();
      expect(router.running).toBe(true);
    });

    it('stop() sets running to false', () => {
      router.start();
      expect(router.running).toBe(true);
      router.stop();
      expect(router.running).toBe(false);
    });

    it('stop() is idempotent — double stop does not throw', () => {
      router.onRequestVote(async () => ({ term: 1, voteGranted: false }));
      router.stop();
      expect(() => router.stop()).not.toThrow();
      expect(mock.handlers.size).toBe(0);
    });
  });

  // -----------------------------------------------------------------------
  // All 6 outbound methods work end-to-end
  // -----------------------------------------------------------------------

  describe('all 6 outbound methods produce correct calls', () => {
    const cases: Array<{
      name: string;
      invoke: (r: RaftRpcRouter) => Promise<unknown>;
      expectedTopic: string;
      expectedTimeout: number;
    }> = [
      {
        name: 'requestVote',
        invoke: (r) => r.requestVote('node-2', sampleRequestVote),
        expectedTopic: RAFT_TOPICS.REQUEST_VOTE,
        expectedTimeout: 500,
      },
      {
        name: 'preVote',
        invoke: (r) => r.preVote('node-2', samplePreVote),
        expectedTopic: RAFT_TOPICS.PRE_VOTE,
        expectedTimeout: 500,
      },
      {
        name: 'appendEntries',
        invoke: (r) => r.appendEntries('node-2', sampleAppendEntries),
        expectedTopic: RAFT_TOPICS.APPEND_ENTRIES,
        expectedTimeout: 200,
      },
      {
        name: 'installSnapshot',
        invoke: (r) => r.installSnapshot('node-2', sampleInstallSnapshot),
        expectedTopic: RAFT_TOPICS.INSTALL_SNAPSHOT,
        expectedTimeout: 30_000,
      },
      {
        name: 'forwardWrite',
        invoke: (r) => r.forwardWrite('leader-1', sampleClientWrite),
        expectedTopic: RAFT_TOPICS.CLIENT_WRITE,
        expectedTimeout: 5_000,
      },
      {
        name: 'forwardRead',
        invoke: (r) => r.forwardRead('leader-1', sampleClientRead),
        expectedTopic: RAFT_TOPICS.CLIENT_READ,
        expectedTimeout: 5_000,
      },
    ];

    for (const { name, invoke, expectedTopic, expectedTimeout } of cases) {
      it(`${name} sends to ${expectedTopic} with timeout ${expectedTimeout}ms`, async () => {
        const m = new MockPeerMessaging();
        const r = makeRouter(m);

        await invoke(r);

        expect(m.requestPeerCalls).toHaveLength(1);
        expect(m.requestPeerCalls[0].topic).toBe(expectedTopic);
        expect(m.requestPeerCalls[0].opts).toEqual({ timeoutMs: expectedTimeout });
      });
    }
  });

  // -----------------------------------------------------------------------
  // All 6 inbound registration methods work
  // -----------------------------------------------------------------------

  describe('all 6 inbound registration methods register on correct topic', () => {
    const registrations: Array<{
      name: string;
      register: (r: RaftRpcRouter) => void;
      expectedTopic: string;
    }> = [
      {
        name: 'onRequestVote',
        register: (r) => r.onRequestVote(async () => ({ term: 1, voteGranted: false })),
        expectedTopic: RAFT_TOPICS.REQUEST_VOTE,
      },
      {
        name: 'onPreVote',
        register: (r) => r.onPreVote(async () => ({ term: 1, voteGranted: false })),
        expectedTopic: RAFT_TOPICS.PRE_VOTE,
      },
      {
        name: 'onAppendEntries',
        register: (r) => r.onAppendEntries(async () => ({ term: 1, success: false, matchIndex: 0 })),
        expectedTopic: RAFT_TOPICS.APPEND_ENTRIES,
      },
      {
        name: 'onInstallSnapshot',
        register: (r) => r.onInstallSnapshot(async () => ({ term: 1 })),
        expectedTopic: RAFT_TOPICS.INSTALL_SNAPSHOT,
      },
      {
        name: 'onClientWrite',
        register: (r) => r.onClientWrite(async () => ({ success: false })),
        expectedTopic: RAFT_TOPICS.CLIENT_WRITE,
      },
      {
        name: 'onClientRead',
        register: (r) => r.onClientRead(async () => ({ success: false })),
        expectedTopic: RAFT_TOPICS.CLIENT_READ,
      },
    ];

    for (const { name, register, expectedTopic } of registrations) {
      it(`${name} registers on ${expectedTopic}`, () => {
        const m = new MockPeerMessaging();
        const r = makeRouter(m);

        register(r);

        expect(m.handlers.has(expectedTopic)).toBe(true);
      });
    }
  });

  // -----------------------------------------------------------------------
  // RPC payload signing (mTLS)
  // -----------------------------------------------------------------------

  describe('RPC payload signing', () => {
    let signer: RaftRpcSigner;

    beforeEach(() => {
      signer = new KeyManager();
    });

    it('outbound RPCs are signed when signer is configured', async () => {
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1', { signer });

      await r.requestVote('node-2', sampleRequestVote);

      const sentPayload = m.requestPeerCalls[0].payload as Record<string, unknown>;
      expect(sentPayload.signature).toBeDefined();
      expect(sentPayload.signedBy).toBeDefined();
      expect(sentPayload.signedAt).toBeDefined();
      // Original fields preserved.
      expect(sentPayload.term).toBe(sampleRequestVote.term);
      expect(sentPayload.candidateId).toBe(sampleRequestVote.candidateId);
    });

    it('outbound RPCs are NOT signed when no signer is configured', async () => {
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1');

      await r.appendEntries('node-2', sampleAppendEntries);

      const sentPayload = m.requestPeerCalls[0].payload as Record<string, unknown>;
      expect(sentPayload.signature).toBeUndefined();
      expect(sentPayload.signedBy).toBeUndefined();
    });

    it('all 6 outbound methods sign payloads', async () => {
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1', { signer });

      await r.requestVote('node-2', sampleRequestVote);
      await r.preVote('node-2', samplePreVote);
      await r.appendEntries('node-2', sampleAppendEntries);
      await r.installSnapshot('node-2', sampleInstallSnapshot);
      await r.forwardWrite('leader-1', sampleClientWrite);
      await r.forwardRead('leader-1', sampleClientRead);

      for (const call of m.requestPeerCalls) {
        const p = call.payload as Record<string, unknown>;
        expect(p.signature).toBeDefined();
        expect(p.signedBy).toBeDefined();
      }
    });

    it('inbound RPC with valid signature passes through to handler', async () => {
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1', { signer });

      let receivedReq: RequestVoteRequest | undefined;
      r.onRequestVote(async (req) => {
        receivedReq = req;
        return { term: 3, voteGranted: true };
      });

      // Simulate inbound signed payload.
      const signedPayload = signer.signClusterPayload(sampleRequestVote);
      const handler = m.handlers.get(RAFT_TOPICS.REQUEST_VOTE)!;
      const result = await handler({
        payload: signedPayload,
        from: 'node-5',
        topic: RAFT_TOPICS.REQUEST_VOTE,
        envelope: {} as any,
      });

      expect(result).toEqual({ term: 3, voteGranted: true });
      // Handler receives clean payload without signature fields.
      expect(receivedReq).toBeDefined();
      expect((receivedReq as any).signature).toBeUndefined();
      expect((receivedReq as any).signedBy).toBeUndefined();
      expect(receivedReq!.term).toBe(sampleRequestVote.term);
    });

    it('inbound RPC with invalid signature is rejected', async () => {
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1', { signer });

      r.onRequestVote(async () => ({ term: 1, voteGranted: false }));

      const handler = m.handlers.get(RAFT_TOPICS.REQUEST_VOTE)!;
      // Tampered payload: valid-looking signature fields, wrong signature.
      const tampered = {
        ...sampleRequestVote,
        signature: 'deadbeef',
        signedBy: signer.signClusterPayload({}).signedBy,
        signedAt: Date.now(),
      };

      await expect(
        handler({
          payload: tampered,
          from: 'evil-node',
          topic: RAFT_TOPICS.REQUEST_VOTE,
          envelope: {} as any,
        }),
      ).rejects.toThrow(RaftRpcSignatureError);
    });

    it('inbound RPC with missing signature is rejected when signer is configured', async () => {
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1', { signer });

      r.onAppendEntries(async () => ({ term: 1, success: true, matchIndex: 0 }));

      const handler = m.handlers.get(RAFT_TOPICS.APPEND_ENTRIES)!;
      await expect(
        handler({
          payload: sampleAppendEntries, // No signature fields.
          from: 'node-2',
          topic: RAFT_TOPICS.APPEND_ENTRIES,
          envelope: {} as any,
        }),
      ).rejects.toThrow(RaftRpcSignatureError);
    });

    it('inbound RPC without signer passes unsigned payloads through', async () => {
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1'); // No signer.

      let receivedReq: AppendEntriesRequest | undefined;
      r.onAppendEntries(async (req) => {
        receivedReq = req;
        return { term: 3, success: true, matchIndex: 10 };
      });

      const handler = m.handlers.get(RAFT_TOPICS.APPEND_ENTRIES)!;
      await handler({
        payload: sampleAppendEntries,
        from: 'node-3',
        topic: RAFT_TOPICS.APPEND_ENTRIES,
        envelope: {} as any,
      });

      expect(receivedReq).toEqual(sampleAppendEntries);
    });

    it('signed payload verified by different KeyManager with same keys', async () => {
      const km = new KeyManager();
      const pubKey = km.getPublicKey();
      const privKey = km.getPrivateKey();

      // Sender signs with km.
      const senderRouter = new RaftRpcRouter(new MockPeerMessaging() as any, 'node-1', {
        signer: km,
      });
      const m2 = new MockPeerMessaging();
      // Receiver uses a KeyManager loaded with the sender's keys.
      const receiverKm = new KeyManager({ publicKeyPem: pubKey, privateKeyPem: privKey });
      const receiverRouter = new RaftRpcRouter(m2 as any, 'node-2', {
        signer: receiverKm,
      });

      // Send via sender.
      const m1 = (senderRouter as any).peer as MockPeerMessaging;
      await senderRouter.requestVote('node-2', sampleRequestVote);
      const signedPayload = m1.requestPeerCalls[0].payload;

      // Receive on receiver.
      let receivedReq: RequestVoteRequest | undefined;
      receiverRouter.onRequestVote(async (req) => {
        receivedReq = req;
        return { term: 3, voteGranted: true };
      });

      const handler = m2.handlers.get(RAFT_TOPICS.REQUEST_VOTE)!;
      await handler({
        payload: signedPayload,
        from: 'node-1',
        topic: RAFT_TOPICS.REQUEST_VOTE,
        envelope: {} as any,
      });

      expect(receivedReq).toBeDefined();
      expect(receivedReq!.term).toBe(sampleRequestVote.term);
    });

    it('RaftRpcSignatureError has correct name and fields', () => {
      const err = new RaftRpcSignatureError('bad-node', 'raft.request-vote');
      expect(err.name).toBe('RaftRpcSignatureError');
      expect(err.from).toBe('bad-node');
      expect(err.topic).toBe('raft.request-vote');
      expect(err.message).toContain('bad-node');
      expect(err.message).toContain('raft.request-vote');
    });
  });

  // -----------------------------------------------------------------------
  // RPC signature metrics
  // -----------------------------------------------------------------------

  describe('RPC signature metrics', () => {
    it('raft.rpc.signature.verified increments on valid inbound RPC', async () => {
      const registry = new MetricsRegistry('node-1');
      const km = new KeyManager();
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1', { signer: km, metrics: registry });

      r.onRequestVote(async () => ({ term: 3, voteGranted: true }));

      const signedPayload = km.signClusterPayload(sampleRequestVote);
      const handler = m.handlers.get(RAFT_TOPICS.REQUEST_VOTE)!;
      await handler({
        payload: signedPayload,
        from: 'node-2',
        topic: RAFT_TOPICS.REQUEST_VOTE,
        envelope: {} as any,
      });

      const verified = registry.counter('raft.rpc.signature.verified', {
        topic: RAFT_TOPICS.REQUEST_VOTE,
      });
      expect(verified.get()).toBe(1);
    });

    it('raft.rpc.signature.failures increments on invalid inbound RPC', async () => {
      const registry = new MetricsRegistry('node-1');
      const km = new KeyManager();
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1', { signer: km, metrics: registry });

      r.onAppendEntries(async () => ({ term: 1, success: true, matchIndex: 0 }));

      const handler = m.handlers.get(RAFT_TOPICS.APPEND_ENTRIES)!;
      await expect(
        handler({
          payload: { ...sampleAppendEntries, signature: 'bad', signedBy: 'bad', signedAt: 1 },
          from: 'evil-node',
          topic: RAFT_TOPICS.APPEND_ENTRIES,
          envelope: {} as any,
        }),
      ).rejects.toThrow(RaftRpcSignatureError);

      const failures = registry.counter('raft.rpc.signature.failures', {
        topic: RAFT_TOPICS.APPEND_ENTRIES,
      });
      expect(failures.get()).toBe(1);
    });

    it('no metrics registry does not throw on verification', async () => {
      const km = new KeyManager();
      const m = new MockPeerMessaging();
      const r = new RaftRpcRouter(m as any, 'node-1', { signer: km }); // No metrics.

      r.onRequestVote(async () => ({ term: 3, voteGranted: true }));

      const signedPayload = km.signClusterPayload(sampleRequestVote);
      const handler = m.handlers.get(RAFT_TOPICS.REQUEST_VOTE)!;
      // Should not throw — metrics are optional.
      const result = await handler({
        payload: signedPayload,
        from: 'node-2',
        topic: RAFT_TOPICS.REQUEST_VOTE,
        envelope: {} as any,
      });
      expect(result).toEqual({ term: 3, voteGranted: true });
    });
  });
});
