import { ElectionManager, ElectionContext } from '../../../../../src/cluster/raft/node/ElectionManager';
import type { RaftTimerConfig } from '../../../../../src/cluster/raft/types';
import type {
  RequestVoteRequest,
  RequestVoteResponse,
  PreVoteRequest,
  PreVoteResponse,
} from '../../../../../src/cluster/raft/rpc-types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG: RaftTimerConfig = {
  electionTimeoutMinMs: 150,
  electionTimeoutMaxMs: 300,
  heartbeatIntervalMs: 50,
};

const createMockContext = (overrides?: Partial<ElectionContext>): ElectionContext => ({
  nodeId: 'node-1',
  getCurrentTerm: () => 1,
  getVotedFor: () => null,
  getLastLogIndex: () => 5,
  getLastLogTerm: () => 1,
  getMembers: () => ['node-2', 'node-3'],
  persistVote: jest.fn().mockResolvedValue(undefined),
  persistTerm: jest.fn().mockResolvedValue(undefined),
  sendRequestVote: jest.fn().mockResolvedValue({ term: 1, voteGranted: true }),
  sendPreVote: jest.fn().mockResolvedValue({ term: 1, voteGranted: true }),
  ...overrides,
});

// ---------------------------------------------------------------------------
// Timer tests
// ---------------------------------------------------------------------------

describe('ElectionManager', () => {
  describe('Timer', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('fires election-timeout after a random delay within the configured range', () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const cb = jest.fn();
      mgr.on('election-timeout', cb);

      mgr.startTimer();

      // Advance just below minimum — should NOT have fired
      jest.advanceTimersByTime(DEFAULT_CONFIG.electionTimeoutMinMs - 1);
      expect(cb).not.toHaveBeenCalled();

      // Advance past maximum — should have fired by now
      jest.advanceTimersByTime(
        DEFAULT_CONFIG.electionTimeoutMaxMs - DEFAULT_CONFIG.electionTimeoutMinMs + 2,
      );
      expect(cb).toHaveBeenCalledTimes(1);

      mgr.stop();
    });

    it('resetTimer prevents timeout by restarting the countdown', () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const cb = jest.fn();
      mgr.on('election-timeout', cb);

      mgr.startTimer();

      // Advance to just before the minimum timeout
      jest.advanceTimersByTime(DEFAULT_CONFIG.electionTimeoutMinMs - 10);
      expect(cb).not.toHaveBeenCalled();

      // Reset — the timer starts over
      mgr.resetTimer();

      // The original timeout window passes — but the reset means nothing fires
      jest.advanceTimersByTime(DEFAULT_CONFIG.electionTimeoutMinMs - 10);
      expect(cb).not.toHaveBeenCalled();

      // Now advance past maximum from the reset point
      jest.advanceTimersByTime(
        DEFAULT_CONFIG.electionTimeoutMaxMs - DEFAULT_CONFIG.electionTimeoutMinMs + 20,
      );
      expect(cb).toHaveBeenCalledTimes(1);

      mgr.stop();
    });

    it('stopTimer prevents timeout entirely', () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const cb = jest.fn();
      mgr.on('election-timeout', cb);

      mgr.startTimer();
      mgr.stopTimer();

      jest.advanceTimersByTime(DEFAULT_CONFIG.electionTimeoutMaxMs * 2);
      expect(cb).not.toHaveBeenCalled();

      mgr.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // Randomised timeout range verification
  // ---------------------------------------------------------------------------

  describe('Randomised timeout', () => {
    it('generates timeouts within the configured range (100 iterations)', () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);

      // Access private method via cast
      const randomFn = (mgr as any).randomElectionTimeout.bind(mgr);

      for (let i = 0; i < 100; i++) {
        const timeout = randomFn();
        expect(timeout).toBeGreaterThanOrEqual(DEFAULT_CONFIG.electionTimeoutMinMs);
        expect(timeout).toBeLessThanOrEqual(DEFAULT_CONFIG.electionTimeoutMaxMs);
      }

      mgr.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // Election campaign tests
  // ---------------------------------------------------------------------------

  describe('runElection', () => {
    it('wins election when majority grants vote', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext();

      const result = await mgr.runElection(ctx);

      expect(result).toBe(true);
      expect(ctx.persistTerm).toHaveBeenCalledWith(2); // term 1 + 1
      expect(ctx.persistVote).toHaveBeenCalledWith('node-1');
      expect(ctx.sendRequestVote).toHaveBeenCalledTimes(2); // node-2 and node-3

      mgr.stop();
    });

    it('loses election when minority grants vote', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        sendRequestVote: jest.fn().mockResolvedValue({ term: 2, voteGranted: false }),
      });

      const result = await mgr.runElection(ctx);

      expect(result).toBe(false);

      mgr.stop();
    });

    it('returns false and emits higher-term when response has higher term', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const higherTermCb = jest.fn();
      mgr.on('higher-term', higherTermCb);

      const ctx = createMockContext({
        sendRequestVote: jest.fn().mockResolvedValue({ term: 5, voteGranted: false }),
      });

      const result = await mgr.runElection(ctx);

      expect(result).toBe(false);
      expect(higherTermCb).toHaveBeenCalledWith({ term: 5 });

      mgr.stop();
    });

    it('handles mixed vote results and still wins with majority', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);

      // 3-node cluster: self + node-2 (yes) + node-3 (no) => 2/3 majority
      const ctx = createMockContext({
        getMembers: () => ['node-2', 'node-3'],
        sendRequestVote: jest.fn()
          .mockResolvedValueOnce({ term: 2, voteGranted: true })   // node-2
          .mockResolvedValueOnce({ term: 2, voteGranted: false }), // node-3
      });

      const result = await mgr.runElection(ctx);
      expect(result).toBe(true);

      mgr.stop();
    });

    it('handles RPC failures gracefully (rejected promises)', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);

      const ctx = createMockContext({
        getMembers: () => ['node-2', 'node-3'],
        sendRequestVote: jest.fn()
          .mockRejectedValueOnce(new Error('network error'))
          .mockResolvedValueOnce({ term: 2, voteGranted: true }),
      });

      // Self + node-3 = 2/3 majority
      const result = await mgr.runElection(ctx);
      expect(result).toBe(true);

      mgr.stop();
    });

    it('loses election when all RPCs fail', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);

      const ctx = createMockContext({
        getMembers: () => ['node-2', 'node-3'],
        sendRequestVote: jest.fn().mockRejectedValue(new Error('network error')),
      });

      // Self only = 1/3, not majority
      const result = await mgr.runElection(ctx);
      expect(result).toBe(false);

      mgr.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // Pre-vote campaign tests
  // ---------------------------------------------------------------------------

  describe('runPreVote', () => {
    it('succeeds when majority would grant vote', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, true);
      const ctx = createMockContext();

      const result = await mgr.runPreVote(ctx);

      expect(result).toBe(true);
      // Pre-vote should NOT persist any state
      expect(ctx.persistTerm).not.toHaveBeenCalled();
      expect(ctx.persistVote).not.toHaveBeenCalled();

      mgr.stop();
    });

    it('fails when minority would grant vote', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, true);
      const ctx = createMockContext({
        sendPreVote: jest.fn().mockResolvedValue({ term: 1, voteGranted: false }),
      });

      const result = await mgr.runPreVote(ctx);

      expect(result).toBe(false);
      expect(ctx.persistTerm).not.toHaveBeenCalled();
      expect(ctx.persistVote).not.toHaveBeenCalled();

      mgr.stop();
    });

    it('sends PreVoteRequest with term+1 (prospective term)', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, true);
      const ctx = createMockContext({
        getCurrentTerm: () => 3,
      });

      await mgr.runPreVote(ctx);

      expect(ctx.sendPreVote).toHaveBeenCalledWith('node-2', expect.objectContaining({ term: 4 }));
      expect(ctx.sendPreVote).toHaveBeenCalledWith('node-3', expect.objectContaining({ term: 4 }));

      mgr.stop();
    });
  });

  describe('Pre-vote integration with runElection', () => {
    it('skips pre-vote when disabled', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext();

      await mgr.runElection(ctx);

      expect(ctx.sendPreVote).not.toHaveBeenCalled();
      expect(ctx.sendRequestVote).toHaveBeenCalledTimes(2);

      mgr.stop();
    });

    it('runs pre-vote before real election when enabled', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, true);
      const ctx = createMockContext();

      const result = await mgr.runElection(ctx);

      expect(result).toBe(true);
      expect(ctx.sendPreVote).toHaveBeenCalledTimes(2);
      expect(ctx.sendRequestVote).toHaveBeenCalledTimes(2);

      mgr.stop();
    });

    it('aborts election if pre-vote fails', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, true);
      const ctx = createMockContext({
        sendPreVote: jest.fn().mockResolvedValue({ term: 1, voteGranted: false }),
      });

      const result = await mgr.runElection(ctx);

      expect(result).toBe(false);
      // Should not have proceeded to the real election
      expect(ctx.sendRequestVote).not.toHaveBeenCalled();
      expect(ctx.persistTerm).not.toHaveBeenCalled();
      expect(ctx.persistVote).not.toHaveBeenCalled();

      mgr.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // handleRequestVote
  // ---------------------------------------------------------------------------

  describe('handleRequestVote', () => {
    it('grants vote when candidate log is more up-to-date', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 1,
        getVotedFor: () => null,
        getLastLogIndex: () => 3,
        getLastLogTerm: () => 1,
      });

      const req: RequestVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 5,
        lastLogTerm: 1,
      };

      const resp = await mgr.handleRequestVote(req, ctx);

      expect(resp.voteGranted).toBe(true);
      expect(resp.term).toBe(2);
      expect(ctx.persistVote).toHaveBeenCalledWith('node-2');

      mgr.stop();
    });

    it('denies vote when already voted for another candidate', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 2,
        getVotedFor: () => 'node-3', // already voted for node-3
        getLastLogIndex: () => 3,
        getLastLogTerm: () => 1,
      });

      const req: RequestVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 5,
        lastLogTerm: 1,
      };

      const resp = await mgr.handleRequestVote(req, ctx);

      expect(resp.voteGranted).toBe(false);
      expect(ctx.persistVote).not.toHaveBeenCalled();

      mgr.stop();
    });

    it('denies vote when candidate log is less up-to-date (lower term)', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 1,
        getVotedFor: () => null,
        getLastLogIndex: () => 3,
        getLastLogTerm: () => 2, // our last log term is higher
      });

      const req: RequestVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 10,
        lastLogTerm: 1, // candidate has lower last log term
      };

      const resp = await mgr.handleRequestVote(req, ctx);

      expect(resp.voteGranted).toBe(false);

      mgr.stop();
    });

    it('election restriction: higher lastLogTerm wins regardless of index', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 1,
        getVotedFor: () => null,
        getLastLogIndex: () => 100,
        getLastLogTerm: () => 1,
      });

      const req: RequestVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 1,     // much lower index
        lastLogTerm: 2,      // but higher term
      };

      const resp = await mgr.handleRequestVote(req, ctx);

      expect(resp.voteGranted).toBe(true);

      mgr.stop();
    });

    it('election restriction: same lastLogTerm, higher lastLogIndex wins', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 1,
        getVotedFor: () => null,
        getLastLogIndex: () => 5,
        getLastLogTerm: () => 1,
      });

      // Candidate with same term but higher index
      const reqHigher: RequestVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 10,
        lastLogTerm: 1,
      };

      const respHigher = await mgr.handleRequestVote(reqHigher, ctx);
      expect(respHigher.voteGranted).toBe(true);

      mgr.stop();
    });

    it('election restriction: same lastLogTerm, lower lastLogIndex denied', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 1,
        getVotedFor: () => null,
        getLastLogIndex: () => 5,
        getLastLogTerm: () => 1,
      });

      const req: RequestVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 3,   // lower than our 5
        lastLogTerm: 1,
      };

      const resp = await mgr.handleRequestVote(req, ctx);

      expect(resp.voteGranted).toBe(false);

      mgr.stop();
    });

    it('denies vote when request term is lower than current term', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 5,
      });

      const req: RequestVoteRequest = {
        term: 3,
        candidateId: 'node-2',
        lastLogIndex: 100,
        lastLogTerm: 100,
      };

      const resp = await mgr.handleRequestVote(req, ctx);

      expect(resp.voteGranted).toBe(false);
      expect(resp.term).toBe(5);

      mgr.stop();
    });

    it('grants vote to same candidate we already voted for', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 2,
        getVotedFor: () => 'node-2', // already voted for this candidate
        getLastLogIndex: () => 3,
        getLastLogTerm: () => 1,
      });

      const req: RequestVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 5,
        lastLogTerm: 1,
      };

      const resp = await mgr.handleRequestVote(req, ctx);

      expect(resp.voteGranted).toBe(true);

      mgr.stop();
    });

    it('updates term when request carries higher term', async () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 1,
        getVotedFor: () => null,
        getLastLogIndex: () => 3,
        getLastLogTerm: () => 1,
      });

      const req: RequestVoteRequest = {
        term: 5,
        candidateId: 'node-2',
        lastLogIndex: 5,
        lastLogTerm: 1,
      };

      const resp = await mgr.handleRequestVote(req, ctx);

      expect(ctx.persistTerm).toHaveBeenCalledWith(5);
      expect(resp.term).toBe(5);

      mgr.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // handlePreVote
  // ---------------------------------------------------------------------------

  describe('handlePreVote', () => {
    it('grants pre-vote when candidate log is up-to-date', () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 1,
        getLastLogIndex: () => 3,
        getLastLogTerm: () => 1,
      });

      const req: PreVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 5,
        lastLogTerm: 1,
      };

      const resp = mgr.handlePreVote(req, ctx);

      expect(resp.voteGranted).toBe(true);
      // Pre-vote must NOT change persistent state
      expect(ctx.persistVote).not.toHaveBeenCalled();
      expect(ctx.persistTerm).not.toHaveBeenCalled();

      mgr.stop();
    });

    it('denies pre-vote when candidate log is less up-to-date', () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 1,
        getLastLogIndex: () => 5,
        getLastLogTerm: () => 2,
      });

      const req: PreVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 10,
        lastLogTerm: 1, // lower term than ours
      };

      const resp = mgr.handlePreVote(req, ctx);

      expect(resp.voteGranted).toBe(false);
      expect(ctx.persistVote).not.toHaveBeenCalled();
      expect(ctx.persistTerm).not.toHaveBeenCalled();

      mgr.stop();
    });

    it('denies pre-vote when proposed term is lower than current term', () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 5,
        getLastLogIndex: () => 3,
        getLastLogTerm: () => 1,
      });

      const req: PreVoteRequest = {
        term: 3,
        candidateId: 'node-2',
        lastLogIndex: 100,
        lastLogTerm: 100,
      };

      const resp = mgr.handlePreVote(req, ctx);

      expect(resp.voteGranted).toBe(false);

      mgr.stop();
    });

    it('applies same election restriction as RequestVote without mutating state', () => {
      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const ctx = createMockContext({
        getCurrentTerm: () => 1,
        getVotedFor: () => 'node-3', // already voted for someone else
        getLastLogIndex: () => 5,
        getLastLogTerm: () => 1,
      });

      // Pre-vote should NOT check votedFor (that is real-vote only)
      const req: PreVoteRequest = {
        term: 2,
        candidateId: 'node-2',
        lastLogIndex: 5,
        lastLogTerm: 1,
      };

      const resp = mgr.handlePreVote(req, ctx);

      // Pre-vote only checks term and log freshness — not votedFor
      expect(resp.voteGranted).toBe(true);
      expect(ctx.persistVote).not.toHaveBeenCalled();
      expect(ctx.persistTerm).not.toHaveBeenCalled();

      mgr.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // stop() lifecycle
  // ---------------------------------------------------------------------------

  describe('stop()', () => {
    it('clears timer and removes all listeners', () => {
      jest.useFakeTimers();

      const mgr = new ElectionManager(DEFAULT_CONFIG, false);
      const cb = jest.fn();
      mgr.on('election-timeout', cb);
      mgr.startTimer();

      mgr.stop();

      jest.advanceTimersByTime(DEFAULT_CONFIG.electionTimeoutMaxMs * 2);
      expect(cb).not.toHaveBeenCalled();
      expect(mgr.listenerCount('election-timeout')).toBe(0);

      jest.useRealTimers();
    });
  });
});
