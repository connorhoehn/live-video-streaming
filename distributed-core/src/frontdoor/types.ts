import { Transport } from '../transport/Transport';
import { RangeHandler } from '../coordinators/types';
import { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';

/**
 * TLS configuration for transport-level encryption (mTLS).
 * Passed to WebSocket and TCP adapters when secure connections are required.
 */
export interface TlsConfig {
  /** PEM-encoded certificate. */
  cert: string | Buffer;
  /** PEM-encoded private key. */
  key: string | Buffer;
  /** PEM-encoded CA certificate(s) for peer verification. */
  ca?: string | Buffer | Array<string | Buffer>;
  /** Reject connections from peers without valid certificates. Default: true. */
  rejectUnauthorized?: boolean;
}

// ---------------------------------------------------------------------------
// Naming convention (M3, audit 2026-04-27)
// ---------------------------------------------------------------------------
// `*Config` is the preferred form across the public surface. The `*Options`
// names below are retained as canonical exports for source compatibility, with
// `*Config` aliases added alongside. Both names work; `*Config` is preferred.
// The `*Options` exports are soft-deprecated and slated for removal in a
// future major version (no earlier than v0.4.x).
// ---------------------------------------------------------------------------

/**
 * Options for creating a single node via createNode().
 * All fields are optional with sensible defaults.
 *
 * @deprecated Since v0.3.6. Will be removed in v0.16.0. Use {@link NodeConfig} instead.
 * Both names are functionally identical; `NodeConfig` is the preferred form going forward.
 */
export interface NodeOptions {
  /** Node identifier. Auto-generated via createId if omitted. */
  id?: string;
  /**
   * Path to a file that persists this node's identity across restarts. If the
   * file exists, its contents are used as the node id; otherwise a new id is
   * generated and written. Mutually exclusive with `id` — `id` wins if both
   * are provided. Closes gap DC-1.3.
   */
  identityFile?: string;
  /** Bind address for the transport layer. Default: '127.0.0.1' */
  address?: string;
  /** Port for the transport layer. Default: 0 (ephemeral) */
  port?: number;
  /** Transport type string or pre-constructed Transport instance. Default: 'in-memory' */
  transport?: 'in-memory' | 'websocket' | 'tcp' | 'udp' | 'http' | Transport;
  /** Seed node addresses for cluster discovery. Default: [] */
  seedNodes?: string[];
  /** Geographic region metadata. */
  region?: string;
  /** Availability zone metadata. */
  zone?: string;
  /** Node role (e.g. 'worker', 'coordinator'). */
  role?: string;
  /** Arbitrary key-value tags for this node. */
  tags?: Record<string, string>;
  /** Cluster identifier. Default: 'default-cluster' */
  clusterId?: string;
  /** Persistence backend type. Default: 'memory' */
  persistence?: 'memory' | 'wal';
  /** Gossip protocol interval in ms. */
  gossipInterval?: number;
  /** Timeout for joining the cluster in ms. */
  joinTimeout?: number;
  /** Enable metrics tracking. Default: true */
  metrics?: boolean;
  /** Enable diagnostics subsystem. Default: false */
  diagnostics?: boolean;
  /** Enable chaos injection subsystem. Default: false */
  chaos?: boolean;
  /** Enable logging output. Default: false */
  logging?: boolean;
  /** Failure detector tuning (heartbeat, dead-timeout, etc.). */
  failureDetector?: import('../config/BootstrapConfig').FailureDetectorOptions;
  /** Lifecycle / shutdown tuning (graceful-leave timeout, drain, etc.). */
  lifecycle?: import('../config/BootstrapConfig').LifecycleOptions;
  /** Automatically start the node after creation. Default: false */
  autoStart?: boolean;
  /** TLS configuration for transport-level encryption (mTLS). */
  tls?: TlsConfig;
}

/**
 * Preferred alias for {@link NodeOptions}. Identical shape; the `*Config`
 * naming is the canonical form across the public surface.
 */
export type NodeConfig = NodeOptions;

/**
 * Options for creating a multi-node cluster via createCluster().
 *
 * @deprecated Since v0.3.6. Will be removed in v0.16.0. Use {@link ClusterFactoryConfig} instead.
 * Both names are functionally identical; `ClusterFactoryConfig` is the preferred form going
 * forward. (Renamed to avoid collision with the existing
 * {@link import('../cluster/Cluster').ClusterConfig} that configures the
 * `Cluster` facade.)
 */
export interface ClusterOptions {
  /** Number of nodes to create. Default: 3 */
  size?: number;
  /** Starting port for sequential allocation. Default: 0 (ephemeral) */
  basePort?: number;
  /** Transport type for all nodes. Default: 'in-memory' */
  transport?: 'in-memory' | 'websocket' | 'tcp' | 'udp' | 'http';
  /** Default options applied to every node. */
  nodeDefaults?: Partial<NodeOptions>;
  /** Per-node option overrides (merged on top of nodeDefaults). */
  nodes?: Partial<NodeOptions>[];
  /** Automatically start all nodes after creation. Default: false */
  autoStart?: boolean;
  /** Delay between sequential node starts in ms. Default: 100 */
  startupDelay?: number;
  /** Shared cluster identifier. Auto-generated if omitted. */
  clusterId?: string;
  /**
   * Optional consumer-supplied {@link MetricsRegistry}. When provided, each
   * node created by this factory has its `metrics?` flag enabled and the
   * registry is propagated through to per-primitive configs that accept a
   * `MetricsRegistry` (FR-1, FR-6). Replaces the previous boolean flag —
   * additive, no deprecation cycle (the flag had no real wiring).
   */
  metrics?: MetricsRegistry;
}

/**
 * Preferred alias for {@link ClusterOptions}. Identical shape; the `*Config`
 * naming is the canonical form across the public surface. Named
 * `ClusterFactoryConfig` (not `ClusterConfig`) to avoid collision with the
 * existing {@link import('../cluster/Cluster').ClusterConfig} that configures
 * the `Cluster` facade.
 */
export type ClusterFactoryConfig = ClusterOptions;

/**
 * Options for creating an agent node (node + range coordinator) via createAgent().
 * Extends NodeOptions with coordinator-specific configuration.
 *
 * @deprecated Since v0.3.6. Will be removed in v0.16.0. Use {@link AgentConfig} instead.
 * Both names are functionally identical; `AgentConfig` is the preferred form going forward.
 */
export interface AgentOptions extends NodeOptions {
  /** Coordinator backend type. Default: 'in-memory' */
  coordinator?: 'in-memory' | 'gossip';
  /** Ring identifier for range coordination. Default: 'default-ring' */
  ringId?: string;
  /** Required: handler for range lifecycle and message processing. */
  rangeHandler: RangeHandler;
  /** Extra configuration passed to the coordinator backend. */
  coordinatorConfig?: Record<string, any>;
}

/**
 * Preferred alias for {@link AgentOptions}. Identical shape; the `*Config`
 * naming is the canonical form across the public surface.
 */
export type AgentConfig = AgentOptions;
