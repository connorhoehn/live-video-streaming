import { CoreError } from '../../common/errors';

/**
 * Thrown when an operation requires the current node to be the Raft leader
 * but it is not. `leaderId` is the known leader (if any) so callers can
 * redirect.
 */
export class NotLeaderError extends CoreError {
  constructor(public readonly leaderId: string | null) {
    super(
      'raft-not-leader',
      leaderId
        ? `Not the Raft leader; current leader is "${leaderId}"`
        : 'Not the Raft leader; leader is unknown',
    );
  }
}

/**
 * Thrown when the node was the leader at proposal time but lost leadership
 * before the entry was committed (e.g., term changed, stepped down).
 */
export class LeadershipLostError extends CoreError {
  constructor() {
    super('raft-leadership-lost', 'Leadership was lost before the proposal could be committed');
  }
}

/**
 * Thrown when a Raft operation exceeds its deadline (e.g., proposal timeout,
 * election timeout without resolution).
 */
export class RaftTimeoutError extends CoreError {
  constructor(public readonly operation: string, public readonly ms: number) {
    super('raft-timeout', `Raft ${operation} timed out after ${ms}ms`);
  }
}

/**
 * Thrown when snapshot creation or installation fails.
 */
export class RaftSnapshotError extends CoreError {
  constructor(public readonly detail: string) {
    super('raft-snapshot', `Raft snapshot error: ${detail}`);
  }
}

/**
 * Thrown when a client write is detected as a duplicate via the session
 * tracking table (linearisable exactly-once semantics).
 */
export class DuplicateRequestError extends CoreError {
  constructor(
    public readonly sessionId: string,
    public readonly sequenceNumber: number,
  ) {
    super(
      'raft-duplicate',
      `Duplicate request: session "${sessionId}" sequence ${sequenceNumber}`,
    );
  }
}

/**
 * Thrown by {@link RaftEntityRegistry.transferToZone} when no node in the
 * target zone is available to receive the transfer (zone is empty, all
 * nodes excluded, or the zone is currently classified `down`).
 */
export class NoHealthyNodeInZoneError extends CoreError {
  constructor(
    public readonly entityId: string,
    public readonly targetZone: string,
  ) {
    super(
      'raft-no-healthy-node-in-zone',
      `Cannot transfer entity "${entityId}" to zone "${targetZone}": no healthy node available in zone`,
    );
  }
}

/**
 * Thrown when a multi-AZ-only API ({@link RaftEntityRegistry.transferToZone},
 * etc.) is called on a registry that has no {@link ZoneTopology} wired.
 */
export class ZoneTopologyMissingError extends CoreError {
  constructor(public readonly api: string) {
    super(
      'raft-zone-topology-missing',
      `${api} requires a ZoneTopology to be wired into the registry; configure topology in BootstrapConfig and pass it to the registry constructor`,
    );
  }
}

/**
 * Thrown by {@link RaftEntityRegistry.readLocal} when the local follower
 * is too stale to satisfy the requested staleness bound AND the caller
 * has opted out of fallback to the leader (`fallbackToLeader: false`).
 *
 * `ageMs` and `maxStalenessMs` are reported so callers can decide
 * whether to retry, surface a cached value, or escalate.
 */
export class NotFreshEnoughError extends CoreError {
  constructor(
    public readonly ageMs: number,
    public readonly maxStalenessMs: number,
    public readonly reason: string,
  ) {
    super(
      'raft-not-fresh-enough',
      `Bounded-staleness read refused: ${reason}`,
    );
  }
}
