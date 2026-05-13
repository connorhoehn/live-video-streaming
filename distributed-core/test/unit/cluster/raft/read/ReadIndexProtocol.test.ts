import {
  ReadIndexProtocol,
  ReadIndexContext,
} from '../../../../../src/cluster/raft/read/ReadIndexProtocol';

const createMockContext = (
  overrides?: Partial<ReadIndexContext>,
): ReadIndexContext => ({
  isLeader: () => true,
  getCommitIndex: () => 5,
  getLastApplied: () => 5,
  getMembers: () => ['node-2', 'node-3'],
  sendHeartbeat: jest.fn().mockResolvedValue(true),
  ...overrides,
});

describe('ReadIndexProtocol', () => {
  describe('readIndex success', () => {
    it('should return commitIndex when majority ack', async () => {
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: false,
        maxClockDriftMs: 0,
        electionTimeoutMinMs: 1000,
      });
      const ctx = createMockContext();

      const result = await protocol.readIndex(ctx);

      expect(result).toBe(5);
      expect(ctx.sendHeartbeat).toHaveBeenCalledWith('node-2');
      expect(ctx.sendHeartbeat).toHaveBeenCalledWith('node-3');
    });
  });

  describe('readIndex failure', () => {
    it('should throw when minority ack', async () => {
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: false,
        maxClockDriftMs: 0,
        electionTimeoutMinMs: 1000,
      });
      const ctx = createMockContext({
        sendHeartbeat: jest.fn().mockResolvedValue(false),
      });

      await expect(protocol.readIndex(ctx)).rejects.toThrow(
        'leadership uncertain',
      );
    });
  });

  describe('readIndex not leader', () => {
    it('should throw immediately when not leader', async () => {
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: false,
        maxClockDriftMs: 0,
        electionTimeoutMinMs: 1000,
      });
      const ctx = createMockContext({ isLeader: () => false });

      await expect(protocol.readIndex(ctx)).rejects.toThrow('not leader');
      // Should not attempt heartbeats
      expect(ctx.sendHeartbeat).not.toHaveBeenCalled();
    });
  });

  describe('lease read', () => {
    it('should return immediately without heartbeat when lease is valid', async () => {
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: true,
        maxClockDriftMs: 10,
        electionTimeoutMinMs: 1000,
      });
      // Simulate a recent heartbeat ack to establish lease
      protocol.onHeartbeatAck();

      const ctx = createMockContext();
      const result = await protocol.readIndex(ctx);

      expect(result).toBe(5);
      // No heartbeats should be sent — lease was valid
      expect(ctx.sendHeartbeat).not.toHaveBeenCalled();
    });
  });

  describe('lease expired', () => {
    it('should fall through to heartbeat round when lease has expired', async () => {
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: true,
        maxClockDriftMs: 10,
        electionTimeoutMinMs: 1000,
      });
      // Do NOT call onHeartbeatAck — lease timestamp is 0, so it's expired

      const ctx = createMockContext();
      const result = await protocol.readIndex(ctx);

      expect(result).toBe(5);
      // Heartbeats should have been sent since lease was not valid
      expect(ctx.sendHeartbeat).toHaveBeenCalled();
    });
  });

  describe('lease disabled', () => {
    it('should always use heartbeat round when lease is disabled', async () => {
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: false,
        maxClockDriftMs: 0,
        electionTimeoutMinMs: 1000,
      });
      // Even with a recent ack, lease should not be used
      protocol.onHeartbeatAck();

      const ctx = createMockContext();
      const result = await protocol.readIndex(ctx);

      expect(result).toBe(5);
      expect(ctx.sendHeartbeat).toHaveBeenCalled();
    });
  });

  describe('clock drift safety', () => {
    it('should account for maxClockDriftMs in lease window', () => {
      // electionTimeoutMinMs/2 = 50, minus maxClockDriftMs = 60 => leaseWindow = -10 (invalid)
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: true,
        maxClockDriftMs: 60,
        electionTimeoutMinMs: 100,
      });
      protocol.onHeartbeatAck();

      // Lease window is negative, so canUseLease should return false
      expect(protocol.canUseLease()).toBe(false);
    });

    it('should have a valid lease when clock drift is small', () => {
      // electionTimeoutMinMs/2 = 500, minus maxClockDriftMs = 10 => leaseWindow = 490
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: true,
        maxClockDriftMs: 10,
        electionTimeoutMinMs: 1000,
      });
      protocol.onHeartbeatAck();

      expect(protocol.canUseLease()).toBe(true);
    });
  });

  describe('single node', () => {
    it('should always succeed with no peers', async () => {
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: false,
        maxClockDriftMs: 0,
        electionTimeoutMinMs: 1000,
      });
      const ctx = createMockContext({ getMembers: () => [] });

      const result = await protocol.readIndex(ctx);

      expect(result).toBe(5);
      expect(ctx.sendHeartbeat).not.toHaveBeenCalled();
    });
  });

  describe('onHeartbeatAck', () => {
    it('should update lease timestamp', () => {
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: true,
        maxClockDriftMs: 10,
        electionTimeoutMinMs: 1000,
      });

      expect(protocol.canUseLease()).toBe(false);
      protocol.onHeartbeatAck();
      expect(protocol.canUseLease()).toBe(true);
    });
  });

  describe('resetLease', () => {
    it('should invalidate lease', () => {
      const protocol = new ReadIndexProtocol({
        leaseReadEnabled: true,
        maxClockDriftMs: 10,
        electionTimeoutMinMs: 1000,
      });

      protocol.onHeartbeatAck();
      expect(protocol.canUseLease()).toBe(true);

      protocol.resetLease();
      expect(protocol.canUseLease()).toBe(false);
    });
  });
});
