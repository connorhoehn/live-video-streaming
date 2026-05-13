/**
 * RaftRpcRouter — multi-Raft multiplex unit tests (F2b).
 *
 * Covers:
 *   - registerGroup() routes inbound RPCs by request.groupId
 *   - missing groupId on the wire dispatches to the 'default' bucket
 *   - unregisterGroup() removes the bundle; subsequent requests fail
 *     explicitly (not silently dropped)
 *   - registerGroup() + onRequestVote-style legacy API coexist (legacy
 *     methods install into 'default')
 *   - re-register after unregister works
 *   - stop() clears all topic dispatchers and per-group state
 */

import {
  RaftRpcRouter,
  RaftRpcUnregisteredGroupError,
  type PerGroupRpcHandlers,
} from '../../../../../src/cluster/raft/rpc/RaftRpcRouter';
import {
  RAFT_TOPICS,
  DEFAULT_RAFT_GROUP_ID,
} from '../../../../../src/cluster/raft/rpc-types';
import type {
  RequestVoteRequest,
  RequestVoteResponse,
  AppendEntriesRequest,
  AppendEntriesResponse,
  ClientWriteRequest,
  ClientWriteResponse,
} from '../../../../../src/cluster/raft/rpc-types';

// ---------------------------------------------------------------------------
// Mock PeerMessaging
// ---------------------------------------------------------------------------

class MockPeerMessaging {
  handlers = new Map<string, Function>();
  requestPeerCalls: Array<{ peerId: string; topic: string; payload: unknown }> = [];

  async requestPeer(peerId: string, topic: string, payload: unknown): Promise<unknown> {
    this.requestPeerCalls.push({ peerId, topic, payload });
    return {};
  }

  onPeerRequest(topic: string, handler: Function): () => void {
    this.handlers.set(topic, handler);
    return () => {
      this.handlers.delete(topic);
    };
  }

  /** Drive an inbound request through the topic dispatcher. */
  async deliver(topic: string, payload: unknown, from: string): Promise<unknown> {
    const handler = this.handlers.get(topic);
    if (!handler) {
      throw new Error(`no handler installed for topic '${topic}'`);
    }
    return handler({ payload, from, topic, envelope: {} });
  }
}

function makeRouter(mock: MockPeerMessaging): RaftRpcRouter {
  return new RaftRpcRouter(mock as any, 'node-1');
}

// ---------------------------------------------------------------------------
// Sample payloads
// ---------------------------------------------------------------------------

function rvReq(groupId?: string): RequestVoteRequest {
  return {
    ...(groupId !== undefined ? { groupId } : {}),
    term: 3,
    candidateId: 'node-1',
    lastLogIndex: 10,
    lastLogTerm: 2,
  };
}

function aeReq(groupId?: string): AppendEntriesRequest {
  return {
    ...(groupId !== undefined ? { groupId } : {}),
    term: 3,
    leaderId: 'node-1',
    prevLogIndex: 9,
    prevLogTerm: 2,
    entries: [],
    leaderCommit: 8,
  };
}

function cwReq(groupId?: string): ClientWriteRequest {
  return {
    ...(groupId !== undefined ? { groupId } : {}),
    sessionId: 'sess-1',
    sequenceNumber: 1,
    update: {
      entityId: 'e-1',
      ownerNodeId: 'node-1',
      version: 1,
      timestamp: Date.now(),
      metadata: { key: 'x', value: 1 },
    } as any,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RaftRpcRouter / multiplex (F2b)', () => {
  let mock: MockPeerMessaging;
  let router: RaftRpcRouter;

  beforeEach(() => {
    mock = new MockPeerMessaging();
    router = makeRouter(mock);
  });

  // -----------------------------------------------------------------------
  // registerGroup() routing
  // -----------------------------------------------------------------------

  describe('registerGroup() routing by groupId', () => {
    it('two registered groups: request with groupId="a" hits a, not b', async () => {
      const aRv = jest.fn(async (): Promise<RequestVoteResponse> => ({
        groupId: 'a', term: 3, voteGranted: true,
      }));
      const bRv = jest.fn(async (): Promise<RequestVoteResponse> => ({
        groupId: 'b', term: 3, voteGranted: false,
      }));

      router.registerGroup('a', { onRequestVote: aRv });
      router.registerGroup('b', { onRequestVote: bRv });

      const res = await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('a'), 'peer');
      expect(aRv).toHaveBeenCalledTimes(1);
      expect(bRv).not.toHaveBeenCalled();
      expect(res).toEqual({ groupId: 'a', term: 3, voteGranted: true });
    });

    it('request with groupId="b" hits b, not a', async () => {
      const aRv = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 3, voteGranted: true,
      }));
      const bRv = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 3, voteGranted: false,
      }));

      router.registerGroup('a', { onRequestVote: aRv });
      router.registerGroup('b', { onRequestVote: bRv });

      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('b'), 'peer');
      expect(bRv).toHaveBeenCalledTimes(1);
      expect(aRv).not.toHaveBeenCalled();
    });

    it('handler receives the original payload and the from-peer identity', async () => {
      const captured: Array<{ req: RequestVoteRequest; from: string }> = [];
      router.registerGroup('a', {
        onRequestVote: async (req, from) => {
          captured.push({ req, from });
          return { term: req.term, voteGranted: true };
        },
      });

      const req = rvReq('a');
      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, req, 'peer-7');

      expect(captured).toHaveLength(1);
      expect(captured[0].req).toBe(req);
      expect(captured[0].from).toBe('peer-7');
    });

    it('routes per-RPC-type independently: AppendEntries and ClientWrite go to the same group', async () => {
      const onAE = jest.fn(async (): Promise<AppendEntriesResponse> => ({
        term: 1, success: true, matchIndex: 0,
      }));
      const onCW = jest.fn(async (): Promise<ClientWriteResponse> => ({ success: true }));

      router.registerGroup('group-X', {
        onAppendEntries: onAE,
        onClientWrite: onCW,
      });

      await mock.deliver(RAFT_TOPICS.APPEND_ENTRIES, aeReq('group-X'), 'peer');
      await mock.deliver(RAFT_TOPICS.CLIENT_WRITE, cwReq('group-X'), 'peer');

      expect(onAE).toHaveBeenCalledTimes(1);
      expect(onCW).toHaveBeenCalledTimes(1);
    });
  });

  // -----------------------------------------------------------------------
  // Default fallback for missing groupId
  // -----------------------------------------------------------------------

  describe('missing groupId → default bucket', () => {
    it('inbound request with no groupId field dispatches to "default" group', async () => {
      const defaultRv = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 3, voteGranted: true,
      }));
      router.registerGroup(DEFAULT_RAFT_GROUP_ID, { onRequestVote: defaultRv });

      // Note: rvReq() with no argument omits groupId entirely.
      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq(), 'peer');
      expect(defaultRv).toHaveBeenCalledTimes(1);
    });

    it('inbound request with empty-string groupId falls back to "default"', async () => {
      const defaultRv = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 3, voteGranted: true,
      }));
      router.registerGroup(DEFAULT_RAFT_GROUP_ID, { onRequestVote: defaultRv });

      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq(''), 'peer');
      expect(defaultRv).toHaveBeenCalledTimes(1);
    });

    it('missing groupId does NOT leak into a registered non-default group', async () => {
      const aRv = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 3, voteGranted: true,
      }));
      router.registerGroup('a', { onRequestVote: aRv });

      // No 'default' bundle; missing groupId resolves to 'default' which is
      // unregistered → explicit error.
      await expect(mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq(), 'peer'))
        .rejects.toBeInstanceOf(RaftRpcUnregisteredGroupError);
      expect(aRv).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Unregistered group → explicit error
  // -----------------------------------------------------------------------

  describe('unregistered group dispatch', () => {
    it('produces RaftRpcUnregisteredGroupError (not silent drop)', async () => {
      router.registerGroup('a', {
        onRequestVote: async () => ({ term: 1, voteGranted: false }),
      });

      await expect(mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('does-not-exist'), 'peer'))
        .rejects.toBeInstanceOf(RaftRpcUnregisteredGroupError);
    });

    it('error carries groupId and topic for diagnostics', async () => {
      router.registerGroup('a', {
        onRequestVote: async () => ({ term: 1, voteGranted: false }),
      });

      try {
        await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('zzz'), 'peer');
        fail('expected to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(RaftRpcUnregisteredGroupError);
        const e = err as RaftRpcUnregisteredGroupError;
        expect(e.groupId).toBe('zzz');
        expect(e.topic).toBe(RAFT_TOPICS.REQUEST_VOTE);
      }
    });

    it('group exists but lacks the requested handler → unregistered-group error', async () => {
      // Register a group that handles RequestVote but NOT AppendEntries.
      router.registerGroup('partial', {
        onRequestVote: async () => ({ term: 1, voteGranted: false }),
      });

      await expect(mock.deliver(RAFT_TOPICS.APPEND_ENTRIES, aeReq('partial'), 'peer'))
        .rejects.toBeInstanceOf(RaftRpcUnregisteredGroupError);
    });
  });

  // -----------------------------------------------------------------------
  // Unregister + re-register
  // -----------------------------------------------------------------------

  describe('unregisterGroup() + re-register', () => {
    it('after unregisterGroup, requests for that group fail explicitly', async () => {
      router.registerGroup('a', {
        onRequestVote: async () => ({ term: 1, voteGranted: true }),
      });
      expect(router.hasGroup('a')).toBe(true);

      router.unregisterGroup('a');
      expect(router.hasGroup('a')).toBe(false);

      await expect(mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('a'), 'peer'))
        .rejects.toBeInstanceOf(RaftRpcUnregisteredGroupError);
    });

    it('re-registering after unregister wires the new handler', async () => {
      const v1 = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 1, voteGranted: false,
      }));
      const v2 = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 9, voteGranted: true,
      }));

      router.registerGroup('a', { onRequestVote: v1 });
      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('a'), 'peer');
      expect(v1).toHaveBeenCalledTimes(1);

      router.unregisterGroup('a');
      router.registerGroup('a', { onRequestVote: v2 });

      const res = await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('a'), 'peer');
      expect(v2).toHaveBeenCalledTimes(1);
      expect(v1).toHaveBeenCalledTimes(1); // unchanged
      expect(res).toEqual({ term: 9, voteGranted: true });
    });

    it('unregisterGroup of a non-existent group is a no-op (does not throw)', () => {
      expect(() => router.unregisterGroup('never-existed')).not.toThrow();
    });

    it('unregistering one group does not affect siblings', async () => {
      router.registerGroup('a', {
        onRequestVote: async () => ({ term: 1, voteGranted: true }),
      });
      router.registerGroup('b', {
        onRequestVote: async () => ({ term: 2, voteGranted: true }),
      });

      router.unregisterGroup('a');

      const res = await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('b'), 'peer');
      expect(res).toEqual({ term: 2, voteGranted: true });
    });
  });

  // -----------------------------------------------------------------------
  // Legacy on<Rpc> API coexistence with multi-group API
  // -----------------------------------------------------------------------

  describe('legacy on<Rpc> API installs into "default" bucket', () => {
    it('onRequestVote handles inbound request with no groupId', async () => {
      const handler = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 3, voteGranted: true,
      }));
      router.onRequestVote(handler);

      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq(), 'peer');
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('onRequestVote handles inbound request with explicit groupId="default"', async () => {
      const handler = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 3, voteGranted: true,
      }));
      router.onRequestVote(handler);

      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('default'), 'peer');
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('legacy + per-group: legacy handles "default" traffic; per-group handles named-group traffic', async () => {
      const legacy = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 1, voteGranted: false,
      }));
      const groupA = jest.fn(async (): Promise<RequestVoteResponse> => ({
        term: 9, voteGranted: true,
      }));

      router.onRequestVote(legacy);
      router.registerGroup('a', { onRequestVote: groupA });

      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq(), 'peer');
      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq('a'), 'peer');

      expect(legacy).toHaveBeenCalledTimes(1);
      expect(groupA).toHaveBeenCalledTimes(1);
    });

    it('all 6 legacy on<Rpc> methods coexist on the "default" bucket', async () => {
      const onRV = jest.fn(async () => ({ term: 1, voteGranted: false }));
      const onPV = jest.fn(async () => ({ term: 1, voteGranted: false }));
      const onAE = jest.fn(async () => ({ term: 1, success: true, matchIndex: 0 }));
      const onIS = jest.fn(async () => ({ term: 1 }));
      const onCW = jest.fn(async () => ({ success: true }));
      const onCR = jest.fn(async () => ({ success: true }));

      router.onRequestVote(onRV);
      router.onPreVote(onPV);
      router.onAppendEntries(onAE);
      router.onInstallSnapshot(onIS);
      router.onClientWrite(onCW);
      router.onClientRead(onCR);

      // Sanity: every topic is now installed.
      for (const topic of Object.values(RAFT_TOPICS)) {
        expect(mock.handlers.has(topic)).toBe(true);
      }

      await mock.deliver(RAFT_TOPICS.REQUEST_VOTE, rvReq(), 'peer');
      expect(onRV).toHaveBeenCalledTimes(1);
    });
  });

  // -----------------------------------------------------------------------
  // Topic-dispatcher install behavior
  // -----------------------------------------------------------------------

  describe('topic-dispatcher install', () => {
    it('registerGroup installs a handler on every Raft topic', () => {
      router.registerGroup('a', {});
      for (const topic of Object.values(RAFT_TOPICS)) {
        expect(mock.handlers.has(topic)).toBe(true);
      }
    });

    it('multiple registerGroup calls do not stack duplicate dispatchers', () => {
      router.registerGroup('a', {});
      const firstSize = mock.handlers.size;
      router.registerGroup('b', {});
      router.registerGroup('c', {});
      // Same set of topics — the dispatcher is per-topic, not per-group.
      expect(mock.handlers.size).toBe(firstSize);
    });

    it('hasGroup() reports registration state', () => {
      expect(router.hasGroup('a')).toBe(false);
      router.registerGroup('a', {});
      expect(router.hasGroup('a')).toBe(true);
      router.unregisterGroup('a');
      expect(router.hasGroup('a')).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------

  describe('lifecycle', () => {
    it('stop() unregisters all topic dispatchers and clears all groups', () => {
      router.registerGroup('a', {
        onRequestVote: async () => ({ term: 1, voteGranted: false }),
      });
      router.registerGroup('b', {
        onRequestVote: async () => ({ term: 1, voteGranted: false }),
      });

      expect(mock.handlers.size).toBeGreaterThan(0);
      expect(router.hasGroup('a')).toBe(true);

      router.stop();

      expect(mock.handlers.size).toBe(0);
      expect(router.hasGroup('a')).toBe(false);
      expect(router.hasGroup('b')).toBe(false);
    });

    it('after stop(), a fresh registerGroup() reinstalls topic dispatchers', () => {
      router.registerGroup('a', {});
      router.stop();
      expect(mock.handlers.size).toBe(0);

      router.registerGroup('a', {});
      for (const topic of Object.values(RAFT_TOPICS)) {
        expect(mock.handlers.has(topic)).toBe(true);
      }
    });
  });

  // -----------------------------------------------------------------------
  // Outbound RPCs are unaffected (still pass payload as-is, with groupId)
  // -----------------------------------------------------------------------

  describe('outbound RPCs preserve groupId on the wire', () => {
    it('appendEntries forwards the caller-supplied groupId verbatim', async () => {
      await router.appendEntries('peer-2', aeReq('group-7'));
      expect(mock.requestPeerCalls).toHaveLength(1);
      expect((mock.requestPeerCalls[0].payload as AppendEntriesRequest).groupId).toBe('group-7');
    });

    it('requestVote with no groupId puts no groupId on the wire (compat with v=1 receivers)', async () => {
      const req = rvReq();
      await router.requestVote('peer-2', req);
      expect(mock.requestPeerCalls).toHaveLength(1);
      const sent = mock.requestPeerCalls[0].payload as RequestVoteRequest;
      expect(sent.groupId).toBeUndefined();
    });
  });
});

// --- ensure the helper export is reachable for downstream callers ---
describe('PerGroupRpcHandlers type export', () => {
  it('is structurally usable from external callers', () => {
    const bundle: PerGroupRpcHandlers = {
      onRequestVote: async () => ({ term: 1, voteGranted: false }),
    };
    expect(typeof bundle.onRequestVote).toBe('function');
  });
});
