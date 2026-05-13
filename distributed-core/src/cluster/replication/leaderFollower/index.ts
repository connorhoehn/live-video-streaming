/**
 * U4 — Async leader-follower replication. Barrel exports.
 *
 * See `docs/specs/library-expansion-2/phases/U4-leader-follower.md`.
 */

export { LeaderFollower } from './LeaderFollower';
export type { LeaderFollowerOptions } from './LeaderFollower';

export type {
  LeaderFollowerTransport,
  ReplicationMessage,
} from './LeaderFollowerTransport';

export {
  InMemoryLeaderFollowerTransport,
  LeaderFollowerBus,
} from './InMemoryLeaderFollowerTransport';
