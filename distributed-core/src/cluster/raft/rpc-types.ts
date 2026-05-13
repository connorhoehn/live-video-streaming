import type { RaftLogEntry, RaftClusterConfig, ClientSession } from './types';
import type { EntityUpdate, EntityRecord, EntitySnapshot } from '../entity/types';

/**
 * Sentinel groupId used by the wire-compat fallback. When an inbound RPC
 * arrives with no `groupId` field, the router dispatches it to the handler
 * registered under this id. This is the lever that keeps single-Raft
 * consumers (`RaftEntityRegistry` -> `RaftNode`) working unchanged after
 * F2's multi-Raft wiring lands.
 *
 * Stage 1 (current): groupId is OPTIONAL on the wire; missing → 'default'.
 * Stage 2 (future):  groupId becomes REQUIRED — bump LIBRARY_WIRE_VERSION
 *                    again and drop the default fallback.
 */
export const DEFAULT_RAFT_GROUP_ID = 'default';

// --- RequestVote RPC (topic: raft.request-vote) ---
export interface RequestVoteRequest {
  /**
   * Multi-Raft group identifier. OPTIONAL on the wire — missing means the
   * receiver dispatches to the `'default'` group. New peers always send the
   * field; old peers omit it. See `DEFAULT_RAFT_GROUP_ID`.
   */
  groupId?: string;
  term: number;
  candidateId: string;
  lastLogIndex: number;
  lastLogTerm: number;
}
export interface RequestVoteResponse {
  groupId?: string;
  term: number;
  voteGranted: boolean;
}

// --- PreVote RPC (topic: raft.pre-vote) ---
export interface PreVoteRequest {
  groupId?: string;
  term: number;
  candidateId: string;
  lastLogIndex: number;
  lastLogTerm: number;
}
export interface PreVoteResponse {
  groupId?: string;
  term: number;
  voteGranted: boolean;
}

// --- AppendEntries RPC (topic: raft.append-entries) ---
export interface AppendEntriesRequest {
  groupId?: string;
  term: number;
  leaderId: string;
  prevLogIndex: number;
  prevLogTerm: number;
  entries: RaftLogEntry[];
  leaderCommit: number;
}
export interface AppendEntriesResponse {
  groupId?: string;
  term: number;
  success: boolean;
  matchIndex: number;
  conflictIndex?: number;   // For fast log backtracking
  conflictTerm?: number;
}

// --- InstallSnapshot RPC (topic: raft.install-snapshot) ---
export interface InstallSnapshotRequest {
  groupId?: string;
  term: number;
  leaderId: string;
  lastIncludedIndex: number;
  lastIncludedTerm: number;
  state: EntitySnapshot;
  clusterConfig: RaftClusterConfig;
  sessions: Record<string, ClientSession>;
}
export interface InstallSnapshotResponse {
  groupId?: string;
  term: number;
}

// --- Client Write Forwarding (topic: raft.client-write) ---
export interface ClientWriteRequest {
  groupId?: string;
  sessionId: string;
  sequenceNumber: number;
  update: EntityUpdate;
}
export interface ClientWriteResponse {
  groupId?: string;
  success: boolean;
  leaderId?: string;
  error?: string;
  errorCode?: string;
  entityRecord?: EntityRecord;
}

// --- Client Read Forwarding (topic: raft.client-read) ---
export interface ClientReadRequest {
  groupId?: string;
  entityId: string;
}
export interface ClientReadResponse {
  groupId?: string;
  success: boolean;
  leaderId?: string;
  record?: EntityRecord | null;
}

// --- RPC Topics ---
export const RAFT_TOPICS = {
  REQUEST_VOTE: 'raft.request-vote',
  PRE_VOTE: 'raft.pre-vote',
  APPEND_ENTRIES: 'raft.append-entries',
  INSTALL_SNAPSHOT: 'raft.install-snapshot',
  CLIENT_WRITE: 'raft.client-write',
  CLIENT_READ: 'raft.client-read',
} as const;

// --- Runtime type guards ---

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolve the `groupId` on an inbound RPC payload. Missing or non-string
 * `groupId` is normalized to `DEFAULT_RAFT_GROUP_ID`. Used by `RaftRpcRouter`
 * to demultiplex incoming requests.
 */
export function resolveGroupId(obj: unknown): string {
  if (!isObject(obj)) return DEFAULT_RAFT_GROUP_ID;
  const gid = obj.groupId;
  if (typeof gid === 'string' && gid.length > 0) return gid;
  return DEFAULT_RAFT_GROUP_ID;
}

export function isRequestVoteRequest(obj: unknown): obj is RequestVoteRequest {
  if (!isObject(obj)) return false;
  return (
    typeof obj.term === 'number' &&
    typeof obj.candidateId === 'string' &&
    typeof obj.lastLogIndex === 'number' &&
    typeof obj.lastLogTerm === 'number'
  );
}

export function isRequestVoteResponse(obj: unknown): obj is RequestVoteResponse {
  if (!isObject(obj)) return false;
  return (
    typeof obj.term === 'number' &&
    typeof obj.voteGranted === 'boolean'
  );
}

export function isPreVoteRequest(obj: unknown): obj is PreVoteRequest {
  if (!isObject(obj)) return false;
  return (
    typeof obj.term === 'number' &&
    typeof obj.candidateId === 'string' &&
    typeof obj.lastLogIndex === 'number' &&
    typeof obj.lastLogTerm === 'number'
  );
}

export function isPreVoteResponse(obj: unknown): obj is PreVoteResponse {
  if (!isObject(obj)) return false;
  return (
    typeof obj.term === 'number' &&
    typeof obj.voteGranted === 'boolean'
  );
}

function isRaftLogEntry(obj: unknown): boolean {
  if (!isObject(obj)) return false;
  if (typeof obj.index !== 'number' || typeof obj.term !== 'number') return false;
  if (!isObject(obj.command)) return false;
  const cmd = obj.command as Record<string, unknown>;
  return (
    cmd.type === 'entity-update' ||
    cmd.type === 'config-change' ||
    cmd.type === 'noop'
  );
}

export function isAppendEntriesRequest(obj: unknown): obj is AppendEntriesRequest {
  if (!isObject(obj)) return false;
  if (
    typeof obj.term !== 'number' ||
    typeof obj.leaderId !== 'string' ||
    typeof obj.prevLogIndex !== 'number' ||
    typeof obj.prevLogTerm !== 'number' ||
    typeof obj.leaderCommit !== 'number'
  ) return false;
  if (!Array.isArray(obj.entries)) return false;
  return obj.entries.every(isRaftLogEntry);
}

export function isAppendEntriesResponse(obj: unknown): obj is AppendEntriesResponse {
  if (!isObject(obj)) return false;
  return (
    typeof obj.term === 'number' &&
    typeof obj.success === 'boolean' &&
    typeof obj.matchIndex === 'number'
  );
}

function isEntitySnapshot(obj: unknown): boolean {
  if (!isObject(obj)) return false;
  return (
    typeof obj.timestamp === 'number' &&
    typeof obj.version === 'number' &&
    isObject(obj.entities) &&
    typeof obj.nodeId === 'string'
  );
}

function isRaftClusterConfig(obj: unknown): boolean {
  if (!isObject(obj)) return false;
  if (!Array.isArray(obj.members)) return false;
  if (!obj.members.every((m: unknown) => typeof m === 'string')) return false;
  if (obj.jointMembers !== undefined) {
    if (!Array.isArray(obj.jointMembers)) return false;
    if (!obj.jointMembers.every((m: unknown) => typeof m === 'string')) return false;
  }
  return true;
}

function isSessions(obj: unknown): boolean {
  if (!isObject(obj)) return false;
  for (const val of Object.values(obj)) {
    if (!isObject(val)) return false;
    const session = val as Record<string, unknown>;
    if (
      typeof session.sessionId !== 'string' ||
      typeof session.lastSequenceNumber !== 'number'
    ) return false;
  }
  return true;
}

export function isInstallSnapshotRequest(obj: unknown): obj is InstallSnapshotRequest {
  if (!isObject(obj)) return false;
  return (
    typeof obj.term === 'number' &&
    typeof obj.leaderId === 'string' &&
    typeof obj.lastIncludedIndex === 'number' &&
    typeof obj.lastIncludedTerm === 'number' &&
    isEntitySnapshot(obj.state) &&
    isRaftClusterConfig(obj.clusterConfig) &&
    isSessions(obj.sessions)
  );
}

export function isInstallSnapshotResponse(obj: unknown): obj is InstallSnapshotResponse {
  if (!isObject(obj)) return false;
  return typeof obj.term === 'number';
}

export function isClientWriteRequest(obj: unknown): obj is ClientWriteRequest {
  if (!isObject(obj)) return false;
  return (
    typeof obj.sessionId === 'string' &&
    typeof obj.sequenceNumber === 'number' &&
    isObject(obj.update)
  );
}

export function isClientWriteResponse(obj: unknown): obj is ClientWriteResponse {
  if (!isObject(obj)) return false;
  return typeof obj.success === 'boolean';
}

export function isClientReadRequest(obj: unknown): obj is ClientReadRequest {
  if (!isObject(obj)) return false;
  return typeof obj.entityId === 'string';
}

export function isClientReadResponse(obj: unknown): obj is ClientReadResponse {
  if (!isObject(obj)) return false;
  return typeof obj.success === 'boolean';
}
