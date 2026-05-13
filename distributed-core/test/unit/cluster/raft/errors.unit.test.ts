/**
 * Unit tests for `src/cluster/raft/errors.ts`.
 *
 * Each error class is a pure data constructor — no external deps.
 *
 * Covers:
 *   - NotLeaderError: known leader vs null leader, message + code + instanceof
 *   - LeadershipLostError: code + name
 *   - RaftTimeoutError: operation + ms in message
 *   - RaftSnapshotError: detail in message
 *   - DuplicateRequestError: sessionId + sequenceNumber fields
 *   - NoHealthyNodeInZoneError: entityId + targetZone fields
 *   - ZoneTopologyMissingError: api field + message mentions api
 *   - NotFreshEnoughError: ageMs + maxStalenessMs + reason fields
 */

import {
  NotLeaderError,
  LeadershipLostError,
  RaftTimeoutError,
  RaftSnapshotError,
  DuplicateRequestError,
  NoHealthyNodeInZoneError,
  ZoneTopologyMissingError,
  NotFreshEnoughError,
} from '../../../../src/cluster/raft/errors';

describe('Raft error classes', () => {
  describe('NotLeaderError', () => {
    it('has code "raft-not-leader"', () => {
      expect(new NotLeaderError('leader-1').code).toBe('raft-not-leader');
    });

    it('message includes the known leader id', () => {
      const e = new NotLeaderError('leader-1');
      expect(e.message).toContain('leader-1');
    });

    it('message says "unknown" when leaderId is null', () => {
      const e = new NotLeaderError(null);
      expect(e.message).toContain('unknown');
    });

    it('leaderId property matches constructor arg', () => {
      expect(new NotLeaderError('x').leaderId).toBe('x');
      expect(new NotLeaderError(null).leaderId).toBeNull();
    });

    it('is an instance of Error', () => {
      expect(new NotLeaderError(null)).toBeInstanceOf(Error);
    });
  });

  describe('LeadershipLostError', () => {
    it('has code "raft-leadership-lost"', () => {
      expect(new LeadershipLostError().code).toBe('raft-leadership-lost');
    });

    it('has name "LeadershipLostError"', () => {
      expect(new LeadershipLostError().name).toBe('LeadershipLostError');
    });
  });

  describe('RaftTimeoutError', () => {
    it('has code "raft-timeout"', () => {
      expect(new RaftTimeoutError('propose', 5000).code).toBe('raft-timeout');
    });

    it('message includes operation and ms', () => {
      const e = new RaftTimeoutError('election', 3000);
      expect(e.message).toContain('election');
      expect(e.message).toContain('3000');
    });

    it('exposes operation and ms as properties', () => {
      const e = new RaftTimeoutError('commit', 100);
      expect(e.operation).toBe('commit');
      expect(e.ms).toBe(100);
    });
  });

  describe('RaftSnapshotError', () => {
    it('has code "raft-snapshot"', () => {
      expect(new RaftSnapshotError('disk full').code).toBe('raft-snapshot');
    });

    it('message includes the detail string', () => {
      const e = new RaftSnapshotError('checksum mismatch');
      expect(e.message).toContain('checksum mismatch');
    });

    it('exposes detail as a property', () => {
      expect(new RaftSnapshotError('xyz').detail).toBe('xyz');
    });
  });

  describe('DuplicateRequestError', () => {
    it('has code "raft-duplicate"', () => {
      expect(new DuplicateRequestError('sess-1', 42).code).toBe('raft-duplicate');
    });

    it('exposes sessionId and sequenceNumber', () => {
      const e = new DuplicateRequestError('sess-abc', 7);
      expect(e.sessionId).toBe('sess-abc');
      expect(e.sequenceNumber).toBe(7);
    });
  });

  describe('NoHealthyNodeInZoneError', () => {
    it('has code "raft-no-healthy-node-in-zone"', () => {
      expect(new NoHealthyNodeInZoneError('e1', 'us-east').code).toBe('raft-no-healthy-node-in-zone');
    });

    it('exposes entityId and targetZone', () => {
      const e = new NoHealthyNodeInZoneError('entity-1', 'zone-a');
      expect(e.entityId).toBe('entity-1');
      expect(e.targetZone).toBe('zone-a');
    });

    it('message mentions entityId and targetZone', () => {
      const e = new NoHealthyNodeInZoneError('my-entity', 'eu-west');
      expect(e.message).toContain('my-entity');
      expect(e.message).toContain('eu-west');
    });
  });

  describe('ZoneTopologyMissingError', () => {
    it('has code "raft-zone-topology-missing"', () => {
      expect(new ZoneTopologyMissingError('transferToZone').code).toBe('raft-zone-topology-missing');
    });

    it('message includes the api name', () => {
      const e = new ZoneTopologyMissingError('readFromZone');
      expect(e.message).toContain('readFromZone');
    });

    it('exposes api as a property', () => {
      expect(new ZoneTopologyMissingError('myApi').api).toBe('myApi');
    });
  });

  describe('NotFreshEnoughError', () => {
    it('has code "raft-not-fresh-enough"', () => {
      expect(new NotFreshEnoughError(500, 200, 'too stale').code).toBe('raft-not-fresh-enough');
    });

    it('exposes ageMs, maxStalenessMs, and reason', () => {
      const e = new NotFreshEnoughError(800, 300, 'replica behind');
      expect(e.ageMs).toBe(800);
      expect(e.maxStalenessMs).toBe(300);
      expect(e.reason).toBe('replica behind');
    });

    it('message includes reason', () => {
      const e = new NotFreshEnoughError(100, 50, 'partition healed');
      expect(e.message).toContain('partition healed');
    });
  });
});
