/**
 * Type definitions for the distributed core library
 */

export interface NodeId {
  id: string;
  address: string;
  port: number;
  /**
   * Optional availability zone for multi-AZ deployments. Promoted from
   * `NodeInfo.metadata.zone` to a first-class field so zone-aware
   * primitives don't need to dig through metadata. Optional for
   * backwards compatibility — single-AZ deployments leave it unset.
   *
   * When set, this is the canonical source for "what zone is this node
   * in?". See `src/cluster/topology/ZoneTopology.ts` for the full query
   * surface.
   */
  zone?: string;
}

export interface NodeInfo {
  id: string;
  status: NodeStatus;
  lastSeen: number;
  version: number;
  /**
   * Optional first-class availability zone for multi-AZ deployments.
   * Mirrored on `metadata.zone` for backwards compatibility, but new
   * code should read this field directly.
   */
  zone?: string;
  metadata?: {
    address?: string;
    port?: number;
    role?: string;
    region?: string;
    zone?: string;
    tags?: Record<string, string>;
  };
}

export enum NodeStatus {
  ALIVE = 'ALIVE',
  SUSPECTED = 'SUSPECTED',
  DEAD = 'DEAD',
  LEAVING = 'LEAVING'
}

export interface GossipMessageData {
  type: MessageType;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generic message envelope; payload shape varies by MessageType
  payload: any;
  sender: NodeId;
  timestamp: number;
  version: number;
}

export enum MessageType {
  PING = 'ping',
  PONG = 'pong',
  JOIN = 'join',
  GOSSIP = 'gossip',
  MEMBERSHIP_UPDATE = 'membership_update',
  STATE_SYNC = 'state_sync',
  FAILURE_DETECTION = 'failure_detection',
  CLUSTER_STATE_REQUEST = 'cluster_state_request',
  CLUSTER_STATE_RESPONSE = 'cluster_state_response',
  CUSTOM = 'custom'
}

export interface TransportConfig {
  maxRetries: number;
  timeout: number;
  bufferSize: number;
  encryption?: EncryptionConfig;
}

export interface EncryptionConfig {
  algorithm: string;
  keySize: number;
  enabled: boolean;
}

export interface ClusterConfig {
  bootstrapNodes: NodeId[];
  gossipInterval: number;
  failureTimeout: number;
  maxGossipTargets: number;
}

export interface MetricsData {
  timestamp: number;
  nodeId: string;
  metrics: Record<string, number | string>;
}

export interface PersistenceConfig {
  storePath: string;
  walEnabled: boolean;
  syncInterval: number;
}

export interface Message {
  id: string;
  type: MessageType;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generic message envelope; data shape varies by MessageType
  data: any;
  sender: NodeId;
  timestamp: number;
  headers?: Record<string, string>;
  /**
   * Wire-format version of this Message envelope. Stamped by senders to
   * `LIBRARY_WIRE_VERSION` (currently 1). Optional for v0.3.x backwards
   * compatibility — receivers treat a missing `v` as `v: 1`. Receivers
   * outside the supported window reject with `WireFormatVersionError`.
   * See `docs/WIRE-VERSIONS.md` and
   * `docs/specs/v0.4-wire-format-versioning.md`.
   */
  v?: number;
}

export interface GossipData {
  nodes: NodeInfo[];
  version: number;
  timestamp: number;
  checksum?: string;
}

export type EventCallback<T = unknown> = (data: T) => void;

export interface EventEmitter {
  on(event: string, callback: EventCallback): void;
  off(event: string, callback: EventCallback): void;
  emit(event: string, data?: unknown): void;
}

// Persistence Layer Interfaces
export interface IStateStore {
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T): void;
  delete(key: string): void;
  clear(): void;
  snapshot(): Record<string, unknown>;
}

export interface IWriteAheadLog {
  append(entry: unknown): void;
  readAll(): unknown[];
  clear(): void;
}

export interface IBroadcastBuffer {
  add(message: unknown): void;
  drain(): unknown[];
  size(): number;
}
