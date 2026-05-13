/**
 * Cluster — top-level facade that absorbs the 5-object boilerplate that every
 * distributed-core consumer otherwise has to write by hand.
 *
 * v0.4.1 changes (RFC docs/specs/v0.4-cluster-network-transport.md, Option a):
 *   - Added optional `ClusterConfig.transport` field. When omitted, behavior is
 *     unchanged (single-process `InMemoryAdapter`). When set to a real network
 *     transport (`tcp` | `websocket` | `http`), `Cluster.create()` now resolves
 *     the cluster-gossip transport via `createTransport()` from
 *     `src/frontdoor/defaults.ts`, so multi-node deployments work out of the box.
 *   - Added optional `ClusterConfig.transport.seedNodes` so the bootstrap
 *     config wires real network seeds when running over `tcp` / `websocket` /
 *     `http`. With `in-memory` the seed list is treated as opaque node IDs
 *     (existing semantics).
 *
 * REQUIRED follow-up at the package boundary (do NOT edit `src/index.ts` here —
 * the maintainer merges these after v0.4.1 lands):
 *   - Re-export `ClusterTransportConfig` from `./cluster/Cluster` if consumers
 *     want to type their config inline. Until then, the type is reachable via
 *     `ClusterConfig['transport']`.
 *
 * v0.4.0 changes (deprecation removals from RFC §2):
 *   - Removed the `transport` field on {@link ClusterConfig} (deprecated v0.3.4).
 *   - Removed the `TransportConfig` type alias (deprecated v0.3.4).
 *   - `pubsub` is now required at the type level.
 *
 * v0.3.6 changes (audit M1, M5):
 *   - `class Cluster` now declares `implements LifecycleAware`.
 *   - Added `snapshot(): ClusterSnapshot` postmortem aggregator. The
 *     `ClusterSnapshot` type lives in `cluster/types.ts` and is NOT yet
 *     re-exported from `src/index.ts` — pick it up there in v0.4.0.
 *
 * The facade wires:
 *   PubSubManager      (in-memory or Redis)
 *   EntityRegistry     (memory | wal | crdt | raft)
 *   EntityRegistrySyncAdapter
 *   ClusterManager + FailureDetector
 *   ResourceRouter
 *   DistributedLock
 *   AutoReclaimPolicy  (default-on; pass autoReclaim: false to skip)
 *   ClusterLeaderElection (lazy, per groupId)
 *
 * Lifecycle ordering — start():
 *   registry → sync → cluster → router → lock → autoReclaim
 * stop() reverses the order. Consumers call cluster.start() / cluster.stop()
 * once; the facade owns ordering.
 *
 * Power users can still reach the underlying primitives via the readonly
 * fields (router, registry, lock, pubsub, clusterManager, failureDetector)
 * and compose lower-level behavior on top.
 */

import { ClusterManager } from './ClusterManager';
import { FailureDetector } from '../monitoring/FailureDetector';
import { BootstrapConfig, BOOTSTRAP_DEFAULTS } from '../config/BootstrapConfig';
import { Transport } from '../transport/Transport';
import { InMemoryAdapter } from '../transport/adapters/InMemoryAdapter';
import { createTransport } from '../frontdoor/defaults';
import type { TlsConfig } from '../frontdoor/types';

import { EntityRegistry } from './entity/types';
import { EntityRegistryFactory } from './entity/EntityRegistryFactory';
import { EntityRegistrySyncAdapter } from './entity/EntityRegistrySyncAdapter';
import { CrdtRegistryOptions } from './entity/CrdtEntityRegistry';

import { PeerMessaging } from '../messaging/peer/PeerMessaging';
import type { RaftConfig } from './raft/types';

import { PubSubManager } from '../gateway/pubsub/PubSubManager';
import type { RedisPubSubManagerConfig, RedisLikeClient } from '../gateway/pubsub/RedisPubSubManager';

import { ResourceRouter } from '../routing/ResourceRouter';
import { LocalPlacement } from '../routing/PlacementStrategy';
import { PlacementStrategy } from '../routing/types';
import { AutoReclaimPolicy } from '../routing/AutoReclaimPolicy';

import { DistributedLock } from './locks/DistributedLock';
import { ClusterLeaderElection, ClusterLeaderElectionConfig } from './locks/ClusterLeaderElection';
import { ClusterScope } from './ClusterScope';
import type { RebalanceManager } from './topology/RebalanceManager';

import { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';
import { LifecycleAware } from '../common/LifecycleAware';
import {
  ClusterSnapshot,
  ClusterSnapshotInflightRebalance,
  ClusterSnapshotLockEntry,
  ClusterSnapshotOwnershipEntry,
  ClusterSnapshotWalPosition,
  MembershipEntry,
} from './types';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Structural-superset Logger interface. Both `pino()` (Pino) and
 * `winston.createLogger()` (Winston, with `format.simple()`) satisfy this
 * shape, so consumers can drop in either without an adapter. If `logger` is
 * omitted from {@link ClusterConfig}, the facade uses a no-op (it does NOT
 * print to console).
 */
export interface Logger {
  trace?(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/**
 * Configures the cross-node PubSub fabric used by the Cluster facade. This
 * does **not** configure a transport for membership/failure-detection — the
 * facade always wires an in-process {@link InMemoryAdapter} for cluster
 * gossip. If you need a real network transport for membership, use the
 * `createNode()` front-door instead.
 */
/**
 * Cluster-facade PubSub configuration — discriminates between in-memory and
 * Redis-backed PubSub for the cluster's gossip channel. Distinct from the
 * runtime-tunable `PubSubConfig` in `gateway/pubsub/types.ts` (which carries
 * fields like `enableCrossNodeDelivery`, `messageDeduplicationTTL`).
 *
 * Renamed from `PubSubConfig` in v0.10.0 to disambiguate the two types — the
 * old name collided in the public barrel and forced consumers to derive via
 * `ClusterConfig['pubsub']` indexed-type access. The old name is kept as a
 * `@deprecated` alias for one minor version.
 */
export type ClusterPubSubConfig =
  | { type: 'memory' }
  | {
      type: 'redis';
      url: string;
      /**
       * Optional client factory. Forwarded to {@link RedisPubSubManagerConfig.createClient}.
       * Useful for tests and custom socket / TLS options.
       */
      createClient?: () => RedisLikeClient | Promise<RedisLikeClient>;
    };

/**
 * @deprecated Since v0.10.0. Will be removed in v0.16.0. Use {@link ClusterPubSubConfig} instead.
 * The old name collided with the runtime tunables type in `gateway/pubsub/types.ts`.
 */
export type PubSubConfig = ClusterPubSubConfig;

/**
 * Configures the cluster-gossip transport (membership / JOIN / PING / PONG /
 * FAILURE_DETECTION). Added in v0.4.1 per
 * `docs/specs/v0.4-cluster-network-transport.md` Option (a).
 *
 * Defaults to `{ type: 'in-memory' }` to preserve v0.3.x / v0.4.0 behavior:
 * the facade wires an in-process {@link InMemoryAdapter} and the cluster
 * stays single-process. Setting `type: 'tcp' | 'websocket' | 'http'` enables
 * real multi-node deployments — `Cluster.create()` then constructs the
 * matching adapter via {@link createTransport}.
 *
 * `address` / `port` are the local bind interface for the listener. Mirrors
 * the `createNode()` shape so the two front-doors stay symmetrical.
 *
 * `seedNodes` is forwarded to {@link BootstrapConfig.processSeedNodes} so
 * the cluster knows whom to dial on join. For `in-memory`, seeds are
 * interpreted as plain node-id strings; for the network adapters they are
 * `host:port` strings or structured {@link SeedNodeInfo}-shaped objects.
 */
export interface ClusterTransportConfig {
  type: 'in-memory' | 'tcp' | 'websocket' | 'http' | 'udp';
  /** Local bind address for the listener (default: '0.0.0.0'). */
  address?: string;
  port?: number;
  /**
   * Address advertised to peers for inbound connections. When running in
   * containerized environments (k8s, Docker) the listen address is typically
   * '0.0.0.0' but peers need a routable IP (pod IP, FQDN) to connect back.
   * Defaults to `address` when omitted — correct for bare-metal / single-host.
   */
  announceAddress?: string;
  seedNodes?: string[];
  /**
   * TLS / mTLS for the cluster-gossip transport. Forwarded to the underlying
   * adapter (TCPAdapter / WebSocketAdapter / HTTPAdapter), which already
   * supports `tlsOptions`. No effect for `type: 'in-memory' | 'udp'`.
   *
   * mTLS: provide `ca` and the underlying adapter verifies peer certs on
   * connection (TCPAdapter passes `requireClientAuth` through to
   * `tls.createServer`).
   *
   * Closes the cluster-transport security gap surfaced by
   * managed-nosql-store's audit C-2 / handoff #350 / #353.
   */
  tls?: TlsConfig;
}

export type RegistryConfig =
  | { type: 'memory' }
  | { type: 'wal'; walPath: string }
  | { type: 'crdt'; crdtOptions?: CrdtRegistryOptions }
  | { type: 'raft'; raftConfig: RaftConfig };

export interface ClusterFailureDetectionConfig {
  heartbeatMs?: number;
  deadTimeoutMs?: number;
  activeProbing?: boolean;
}

export interface ClusterAutoReclaimConfig {
  jitterMs?: number;
}

export interface ClusterLocksConfig {
  ttlMs?: number;
}

export interface ClusterConfig {
  // ---- REQUIRED — no defaults; consumers must make explicit ops decisions ----
  nodeId: string;
  topic: string;
  /**
   * Cross-node PubSub fabric. Required.
   *
   * Note: this only configures PubSub. Cluster membership / failure detection
   * always run over an in-process {@link InMemoryAdapter} when the Cluster
   * facade is used; for a real network transport for membership, drop down to
   * the `createNode()` front-door.
   *
   * v0.4.0 made this required at the type level. The deprecated `transport`
   * alias was removed in v0.4.0 (deprecated since v0.3.4).
   */
  pubsub: ClusterPubSubConfig;
  registry: RegistryConfig;

  /**
   * Cluster-gossip / membership / failure-detection transport. NEW in v0.4.1.
   *
   * Defaults to `{ type: 'in-memory' }` — same single-process behavior the
   * facade has shipped with since v0.3.x. Set to `{ type: 'tcp', port }` (or
   * `'websocket'` / `'http'`) for real multi-node deployments. See
   * `docs/specs/v0.4-cluster-network-transport.md` for the full shape.
   *
   * This is independent of {@link pubsub}: `pubsub` configures cross-node
   * application-level fan-out (used by `EntityRegistrySyncAdapter`);
   * `transport` configures the cluster-internal gossip fabric. A common prod
   * config is `transport: { type: 'tcp' }` + `pubsub: { type: 'redis' }`.
   */
  transport?: ClusterTransportConfig;

  // ---- DEFAULTED ----
  placement?: PlacementStrategy;
  failureDetection?: ClusterFailureDetectionConfig;
  /**
   * AutoReclaim is **default-on** with `jitterMs: 500`. Pass `false` to skip
   * starting the policy entirely (e.g. when you want to drive reclaim
   * yourself).
   */
  autoReclaim?: false | ClusterAutoReclaimConfig;
  locks?: ClusterLocksConfig;

  // ---- OPTIONAL plumbing — no defaults ----
  metrics?: MetricsRegistry;
  logger?: Logger;

  /**
   * Optional pre-built {@link HintedHandoffQueue}. When provided, the facade
   * (a) ensures `PeerMessaging` is constructed even on non-Raft paths, (b)
   * threads the queue into `PeerMessaging` so cross-node sends to non-ALIVE
   * peers durably enqueue as hints, (c) drives the queue's lifecycle
   * (`start()` on cluster start, `stop()` on cluster stop), and (d) wires
   * the `FailureDetector`'s `'node-recovered'` event to drain hints for the
   * recovered peer.
   *
   * Consumer brings the {@link HintedHandoffQueue} pre-configured with
   * their {@link QueueStore} of choice (in-memory for tests, filesystem or
   * a custom backend for production). Library does not impose a
   * persistence backend.
   *
   * Added in v0.10.0; closes the gap where `HintedHandoffQueue` was
   * shipped in v0.9.0 but operationally inert when used through this
   * facade (techdebt 1.3 from the gateway integration review).
   */
  hintedHandoff?: import('../messaging/handoff/HintedHandoffQueue').HintedHandoffQueue;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

// Source of truth for these timer values is BootstrapConfig.defaults; the
// Cluster facade reads from there rather than re-declaring its own constants.
// Closes audit finding L3 (v0.3.3): three sources of timer-default truth.
const DEFAULT_FAILURE_DETECTION: Required<ClusterFailureDetectionConfig> = {
  heartbeatMs: BOOTSTRAP_DEFAULTS.heartbeatInterval,
  deadTimeoutMs: BOOTSTRAP_DEFAULTS.deadTimeout,
  activeProbing: BOOTSTRAP_DEFAULTS.enableActiveProbing,
};

const DEFAULT_AUTO_RECLAIM: Required<ClusterAutoReclaimConfig> = {
  jitterMs: 500,
};

const NOOP_LOGGER: Logger = {
  trace: () => { /* no-op — silent default logger */ },
  debug: () => { /* no-op — silent default logger */ },
  info: () => { /* no-op — silent default logger */ },
  warn: () => { /* no-op — silent default logger */ },
  error: () => { /* no-op — silent default logger */ },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requireField<T>(value: T | undefined, name: string): asserts value is T {
  if (value === undefined || value === null || (typeof value === 'string' && value.length === 0)) {
    throw new Error(
      `Cluster.create: '${name}' is required. The Cluster facade has no default for this field — ` +
        `it forces an explicit operational decision.`
    );
  }
}

/**
 * Lazy-load the Redis PubSub adapter. Mirrors the
 * {@link RedisPubSubManager.defaultClientFactory} pattern: the `redis` package
 * is an optional peer dependency and is NOT a regular dependency of this
 * library. Importing this module is fine without it; only constructing a
 * Redis-backed Cluster pulls it in, and we throw a clear actionable error if
 * the package is missing.
 */
function loadRedisPubSubManager(): typeof import('../gateway/pubsub/RedisPubSubManager').RedisPubSubManager {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy-load optional redis dependency
    const mod = require('../gateway/pubsub/RedisPubSubManager');
    return mod.RedisPubSubManager;

  } catch (_err: unknown) {
    throw new Error(
      "Cluster: failed to load RedisPubSubManager. The 'redis' peer dependency is " +
        "required for pubsub.type='redis'. Install it with `npm install redis@^5`."
    );
  }
}

interface LifecycleLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  isStarted?(): boolean;
}

interface PubSubLifecycle extends LifecycleLike {
  destroy?(): void;
}

// ---------------------------------------------------------------------------
// Cluster facade
// ---------------------------------------------------------------------------

export class Cluster implements LifecycleAware {
  // Composed primitives — exposed for power users who need to drop down a level
  readonly router: ResourceRouter;
  readonly registry: EntityRegistry;
  readonly lock: DistributedLock;
  readonly pubsub: PubSubManager;
  readonly clusterManager: ClusterManager;
  readonly failureDetector: FailureDetector;

  // Internals owned by the facade
  private readonly _nodeId: string;
  private readonly _topic: string;
  private readonly _logger: Logger;
  private readonly _config: ClusterConfig;

  private readonly _syncAdapter: EntityRegistrySyncAdapter | null;
  private readonly _peer: PeerMessaging | null;
  private readonly _hintedHandoff: import('../messaging/handoff/HintedHandoffQueue').HintedHandoffQueue | null;
  private _hintedHandoffRecoveryHandler: ((nodeId: string) => void) | null = null;
  private readonly _autoReclaim: AutoReclaimPolicy | null;

  /**
   * Public accessor for the underlying {@link PeerMessaging} instance, if
   * one is wired (i.e. the cluster has at least one peer-aware feature
   * enabled). Returns `null` for facade configurations that don't construct
   * a peer messenger.
   *
   * Mirrors the existing public-accessor pattern on `router`, `lock`,
   * `pubsub`, `clusterManager`, `failureDetector`, and `registry`. Required
   * for consumers wiring `HintedHandoffQueue` (techdebt 1.3 precondition)
   * and for any test/observability tooling that needs to observe peer-level
   * state.
   */
  get peer(): PeerMessaging | null {
    return this._peer;
  }

  private readonly _transport: Transport;
  private readonly _pubsubIsLifecycle: boolean;
  private readonly _pubsubLifecycle: PubSubLifecycle | null;

  private readonly _elections = new Map<string, ClusterLeaderElection>();
  private readonly _scopes = new Map<string, ClusterScope>();
  private _rebalanceManager: RebalanceManager | null = null;
  private _started = false;

  private constructor(
    config: ClusterConfig,
    transport: Transport,
    pubsub: PubSubManager,
    pubsubIsLifecycle: boolean,
    registry: EntityRegistry,
    clusterManager: ClusterManager,
    syncAdapter: EntityRegistrySyncAdapter | null,
    router: ResourceRouter,
    lock: DistributedLock,
    autoReclaim: AutoReclaimPolicy | null,
    peer: PeerMessaging | null = null,
  ) {
    this._config = config;
    this._nodeId = config.nodeId;
    this._topic = config.topic;
    this._logger = config.logger ?? NOOP_LOGGER;
    this._transport = transport;
    this.pubsub = pubsub;
    this._pubsubIsLifecycle = pubsubIsLifecycle;
    this._pubsubLifecycle = pubsubIsLifecycle ? (pubsub as unknown as PubSubLifecycle) : null;
    this.registry = registry;
    this.clusterManager = clusterManager;
    this.failureDetector = clusterManager.failureDetector;
    this._syncAdapter = syncAdapter;
    this._peer = peer;
    this._hintedHandoff = config.hintedHandoff ?? null;
    this.router = router;
    this.lock = lock;
    this._autoReclaim = autoReclaim;
  }

  /**
   * Build a fully-wired Cluster from declarative config.
   *
   * Throws Error with an actionable message if any required field is missing.
   * Returns a Cluster that has NOT been started — call {@link start} next.
   */
  static async create(config: ClusterConfig): Promise<Cluster> {
    requireField(config?.nodeId, 'nodeId');
    requireField(config?.topic, 'topic');
    requireField(config?.registry, 'registry');

    // v0.4.0 removed the deprecated `transport` alias for `pubsub`. `pubsub` is
    // now the only field that configures the cross-node PubSub fabric.
    const pubsubCfg: ClusterPubSubConfig | undefined = config?.pubsub;
    requireField(pubsubCfg, 'pubsub');

    if (pubsubCfg.type === 'redis') {
      requireField(pubsubCfg.url, 'pubsub.url');
    }
    if (config.registry.type === 'wal') {
      requireField((config.registry as { walPath: string }).walPath, 'registry.walPath');
    }

    const nodeId = config.nodeId;
    const topic = config.topic;
    const fdCfg = { ...DEFAULT_FAILURE_DETECTION, ...(config.failureDetection ?? {}) };

    const isRaft = config.registry.type === 'raft';

    // (1) Registry — Raft path is handled below after ClusterManager + PeerMessaging
    //     are available (Raft needs PeerMessaging for RPCs).
    let registry: EntityRegistry;
    if (!isRaft) {
      registry = EntityRegistryFactory.create({
        type: config.registry.type,
        nodeId,
        walConfig:
          config.registry.type === 'wal'
            ? { filePath: (config.registry as { walPath: string }).walPath }
            : undefined,
        crdtOptions:
          config.registry.type === 'crdt'
            ? (config.registry as { crdtOptions?: CrdtRegistryOptions }).crdtOptions
            : undefined,
      });
    }

    // (2) Transport + ClusterManager (provides FailureDetector + membership for ResourceRouter)
    // v0.4.1: resolve the gossip transport from config.transport. Default
    // `in-memory` preserves the v0.3.x / v0.4.0 single-process behavior.
    // For `tcp` / `websocket` / `http`, delegate construction to the same
    // `createTransport()` factory used by `createNode()` so both front-doors
    // share one resolution path (RFC §3 Option a, Appendix A).
    const transportCfg: ClusterTransportConfig =
      config.transport ?? { type: 'in-memory' };
    const transport: Transport =
      transportCfg.type === 'in-memory'
        ? new InMemoryAdapter({
            id: nodeId,
            address: transportCfg.address ?? '127.0.0.1',
            port: transportCfg.port ?? 0,
          })
        : createTransport(transportCfg.type, nodeId, {
            address: transportCfg.address,
            port: transportCfg.port,
            announceAddress: transportCfg.announceAddress,
            tls: transportCfg.tls,
          });

    const bootstrapConfig = BootstrapConfig.create({
      // v0.4.1: forward seed list so multi-node deployments can dial peers.
      // For `in-memory` this stays empty unless the consumer explicitly
      // provided seed IDs (preserves the existing single-process default).
      seedNodes: transportCfg.seedNodes ?? [],
      gossipInterval: BOOTSTRAP_DEFAULTS.gossipInterval,
      enableLogging: false,
      failureDetector: {
        heartbeatInterval: fdCfg.heartbeatMs,
        deadTimeout: fdCfg.deadTimeoutMs,
        enableActiveProbing: fdCfg.activeProbing,
      },
    });
    const clusterManager = new ClusterManager(nodeId, transport, bootstrapConfig);

    // (3) PubSub — in-memory uses the production PubSubManager (which itself
    //     piggybacks on Transport for cross-node delivery; with InMemoryAdapter
    //     it stays in-process). Redis branch lazy-loads the optional peer dep.
    let pubsub: PubSubManager;
    let pubsubIsLifecycle = false;
    if (pubsubCfg.type === 'memory') {
      pubsub = new PubSubManager(nodeId, transport, clusterManager);
    } else {
      const RedisCtor = loadRedisPubSubManager();
      const redisCfg: RedisPubSubManagerConfig = {
        localNodeId: nodeId,
        url: pubsubCfg.url,
        createClient: pubsubCfg.createClient,
      };
      // RedisPubSubManager is a structural superset of the surface we need.
      // The cast is local to the facade so consumers see the unified type.
      pubsub = new RedisCtor(redisCfg) as unknown as PubSubManager;
      pubsubIsLifecycle = true;
    }

    // (4) Raft-specific wiring — construct PeerMessaging + Raft internals.
    //     For non-Raft paths, syncAdapter bridges registry ↔ pubsub as before.
    //
    // v0.10.0 — when `hintedHandoff` is configured we also construct
    // PeerMessaging on the non-Raft path so the queue actually gates
    // outbound sends. The HHQ is forwarded into PeerMessagingConfig.
    let syncAdapter: EntityRegistrySyncAdapter | null = null;
    let peer: PeerMessaging | null = null;

    if (isRaft) {
      // Raft needs PeerMessaging for RPC communication between nodes.
      peer = new PeerMessaging(nodeId, transport, clusterManager, {
        hintedHandoff: config.hintedHandoff,
      });

      // Dynamic import: Raft modules are built by parallel agents.
      // Using dynamic import keeps the non-Raft build clean even if a
      // Raft source file temporarily has type errors during development.
      const { RaftLog } = await import('./raft/log');
      const { RaftPersistentStateStore, RaftStateMachine } = await import('./raft/state');
      const { RaftRpcRouter } = await import('./raft/rpc');
      const { RaftSnapshotManager } = await import('./raft/snapshot');
      const { RaftNode } = await import('./raft/node');
      const { RaftEntityRegistry } = await import('./raft/RaftEntityRegistry');

      const raftCfg = (config.registry as { type: 'raft'; raftConfig: RaftConfig }).raftConfig;
      const dataDir = raftCfg.dataDir;
      // v0.14.2: use explicit clusterMembers (node IDs) if provided; otherwise
      // fall back to seedNodes for backward compatibility. Multi-node Raft
      // clusters should pass clusterMembers since seedNodes contains transport
      // addresses, not node IDs (hub#1106).
      const clusterCfg = { members: raftCfg.clusterMembers ?? transportCfg.seedNodes ?? [] };

      const raftLog = new RaftLog(dataDir);
      const raftStateStore = new RaftPersistentStateStore(dataDir);
      // v0.10.0 — honor consumer-supplied state machine if provided. Falls
      // back to the default EntityStateMachine for back-compat (techdebt 5.1).
      const raftStateMachine = raftCfg.stateMachine
        ?? new RaftStateMachine(nodeId, clusterCfg);
      const raftRpcRouter = new RaftRpcRouter(peer, nodeId, {
        signer: raftCfg.signer,
        metrics: raftCfg.metrics,
      });
      const raftSnapshotManager = new RaftSnapshotManager(dataDir, raftCfg.snapshotThreshold);

      // RaftNode — the core consensus engine, wired with all sub-components.
      // getAliveMembers() is a callback that returns the current alive peer
      // list from the ClusterManager's membership table.
      const getAliveMembers = (): string[] => {
        const members: string[] = [];
        for (const [id, info] of clusterManager.getMembership()) {
          if (id !== nodeId && info.status !== 'DEAD') {
            members.push(id);
          }
        }
        return members;
      };
      const raftNode = new RaftNode(
        nodeId,
        raftCfg,
        raftLog,
        raftStateStore,
        raftStateMachine,
        raftRpcRouter,
        getAliveMembers,
        raftSnapshotManager,
      );

      registry = new RaftEntityRegistry(nodeId, raftNode, raftRpcRouter, raftCfg.staleReadsAllowed);
      // Raft has its own replication — no EntityRegistrySyncAdapter needed.
    } else {
      // Non-Raft: standard sync adapter bridges registry events ↔ pubsub topic.
      syncAdapter = new EntityRegistrySyncAdapter(
        registry!,
        pubsub as unknown as PubSubManager,
        nodeId,
        { topic },
      );

      // v0.10.0 — if hintedHandoff is configured, construct PeerMessaging on
      // the non-Raft path too so the queue gates outbound sends. Without
      // this branch the HHQ would be operationally inert when the consumer
      // doesn't use Raft.
      if (config.hintedHandoff) {
        peer = new PeerMessaging(nodeId, transport, clusterManager, {
          hintedHandoff: config.hintedHandoff,
        });
      }
    }

    // (5) Router (placement default = LocalPlacement)
    const router = new ResourceRouter(nodeId, registry!, clusterManager, {
      placement: config.placement ?? new LocalPlacement(),
      metrics: config.metrics,
    });

    // (6) Lock — uses the v0.3.6 config-object form so we don't trip the
    // legacy-positional deprecation warning from inside the facade itself.
    const lock = new DistributedLock({
      registry: registry!,
      localNodeId: nodeId,
      defaultTtlMs: config.locks?.ttlMs,
      metrics: config.metrics,
    });

    // (7) AutoReclaim (default-on; pass `false` to disable)
    let autoReclaim: AutoReclaimPolicy | null = null;
    if (config.autoReclaim !== false) {
      const arCfg = { ...DEFAULT_AUTO_RECLAIM, ...((config.autoReclaim as ClusterAutoReclaimConfig) ?? {}) };
      autoReclaim = new AutoReclaimPolicy(router, {
        jitterMs: arCfg.jitterMs,
        strategy: config.placement,
      });
    }

    return new Cluster(
      config,
      transport,
      pubsub,
      pubsubIsLifecycle,
      registry!,
      clusterManager,
      syncAdapter,
      router,
      lock,
      autoReclaim,
      peer,
    );
  }

  /**
   * Convenience factory for single-node deployments (DC-FR-7, v0.6.6).
   *
   * Defaults `pubsub` to `{ type: 'memory' }`, `transport` to
   * `{ type: 'in-memory' }`, and auto-generates `topic` from `nodeId`. The
   * returned Cluster is functionally equivalent to:
   *
   * ```ts
   * Cluster.create({
   *   nodeId,
   *   topic: `cluster-${nodeId}`,
   *   pubsub: { type: 'memory' },
   *   transport: { type: 'in-memory' },
   *   registry,
   *   metrics,
   *   logger,
   *   autoReclaim,
   *   locks,
   *   failureDetection,
   * });
   * ```
   *
   * Use this for single-process deployments where the membership /
   * gossip / pubsub fabrics are all in-memory. For multi-node deployments
   * use {@link Cluster.create} directly so you can supply real
   * `transport` / `pubsub` configs.
   */
  static async createSingleNode(config: {
    nodeId: string;
    registry: RegistryConfig;
    metrics?: MetricsRegistry;
    logger?: Logger;
    autoReclaim?: false | ClusterAutoReclaimConfig;
    locks?: ClusterLocksConfig;
    failureDetection?: ClusterFailureDetectionConfig;
  }): Promise<Cluster> {
    requireField(config?.nodeId, 'nodeId');
    requireField(config?.registry, 'registry');

    return Cluster.create({
      nodeId: config.nodeId,
      topic: `cluster-${config.nodeId}`,
      pubsub: { type: 'memory' },
      transport: { type: 'in-memory' },
      registry: config.registry,
      metrics: config.metrics,
      logger: config.logger,
      autoReclaim: config.autoReclaim,
      locks: config.locks,
      failureDetection: config.failureDetection,
    });
  }

  /**
   * Lazily construct a {@link ClusterLeaderElection} for `groupId`, caching
   * the instance so subsequent calls with the same `groupId` return the same
   * election handle (and therefore share lifecycle + listener state). All
   * elections share the facade's `lock` and `router`.
   *
   * Election instances are NOT auto-started. Call `election.start()` yourself.
   * The facade's `stop()` will tear them all down.
   *
   * `ownsRouter` is forced to `false` here regardless of caller config: the
   * facade owns the router lifecycle, and elections constructed through
   * `cluster.election()` are tenants that must not stop the shared router on
   * their own teardown.
   */
  election(groupId: string, config?: ClusterLeaderElectionConfig): ClusterLeaderElection {
    const existing = this._elections.get(groupId);
    if (existing !== undefined) return existing;
    const created = new ClusterLeaderElection(
      groupId,
      this._nodeId,
      this.lock,
      this.router,
      { ...config, ownsRouter: false },
    );
    this._elections.set(groupId, created);
    return created;
  }

  /**
   * Return a namespaced view over this Cluster. Every lock, resource, and
   * election ID accessed through the returned {@link ClusterScope} is
   * automatically prefixed with `domain`, preventing collisions when multiple
   * logical domains share a single Cluster instance.
   *
   * The scope is cached: repeated calls with the same `domain` string return
   * the same {@link ClusterScope} instance.
   */
  scope(domain: string): ClusterScope {
    let s = this._scopes.get(domain);
    if (!s) {
      s = new ClusterScope(domain, this);
      this._scopes.set(domain, s);
    }
    return s;
  }

  /**
   * Attach an externally-constructed {@link RebalanceManager} so scoped
   * views (`cluster.scope(...)`) can subscribe to ownership-transition
   * events through the same proxy surface.
   *
   * The Cluster facade does NOT construct a RebalanceManager itself
   * (consumers vary too widely on rebalance policy / interval / topology
   * wiring). Use this hook from your bootstrap once the manager exists:
   *
   * ```ts
   * const rm = new RebalanceManager(cluster.router, cluster.clusterManager, ...);
   * cluster.attachRebalanceManager(rm);
   * await rm.start({ seedOwnership: true });
   * ```
   *
   * Idempotent if called with the same instance; throws if a different
   * instance is already attached (call sites should be unique).
   *
   * Lifecycle of the attached manager remains the caller's responsibility —
   * `Cluster.stop()` does NOT stop it.
   */
  attachRebalanceManager(rebalanceManager: RebalanceManager): void {
    if (this._rebalanceManager !== null && this._rebalanceManager !== rebalanceManager) {
      throw new Error(
        'Cluster.attachRebalanceManager: a different RebalanceManager is already attached. ' +
          'Detach the existing one first or reuse the same instance.',
      );
    }
    this._rebalanceManager = rebalanceManager;
  }

  /**
   * The attached {@link RebalanceManager}, if any. Set via
   * {@link Cluster.attachRebalanceManager}. Used internally by
   * {@link ClusterScope} to proxy `ownership:gained` / `ownership:lost`
   * events with prefix-stripping. Returns `null` when no manager has been
   * attached.
   */
  get rebalanceManager(): RebalanceManager | null {
    return this._rebalanceManager;
  }

  isStarted(): boolean {
    return this._started;
  }

  /**
   * Postmortem aggregator (M5, v0.3.6). Returns a flat, JSON-friendly
   * {@link ClusterSnapshot} of cluster-facing state at the moment of the
   * call. Reading the snapshot does not mutate any underlying state.
   *
   * Sub-fields that depend on primitives **not wired into this Cluster
   * instance** degrade gracefully — empty arrays / `null` rather than
   * throwing. This is intentional: snapshots are typically captured on a
   * crash or stuck-cluster path, where we want as much partial information
   * as we can get.
   *
   * Wiring matrix as of v0.3.6:
   *   - membership   — always populated from `clusterManager.getMembership()`.
   *   - ownership    — always populated from `registry.getAllKnownEntities()`,
   *                    excluding `__fence__:*` sidecars.
   *   - locks        — best-effort, derived from the same registry view as
   *                    ownership. Contains every lock the local node knows
   *                    about (held locally OR observed via remote update),
   *                    using each entity's `metadata.ttlMs` to compute
   *                    `expiresAt`. `expiresAt: 0` if no TTL was recorded.
   *   - inflightRebalances — empty array (the Cluster facade does not own
   *                    a `RebalanceManager` — wire one yourself if you
   *                    need this view).
   *   - walPosition  — null (the Cluster facade does not currently surface
   *                    its WAL coordinator).
   *   - metrics      — `config.metrics?.getSnapshot() ?? null`.
   */
  snapshot(): ClusterSnapshot {
    const timestamp = Date.now();

    // Membership — straightforward; getMembership() is always available.
    let membership: MembershipEntry[] = [];
    try {
      membership = Array.from(this.clusterManager.getMembership().values());
    } catch {
      membership = [];
    }

    // Ownership + locks — derived from the registry. Exclude fence-sidecar
    // entities which are an implementation detail of DistributedLock.
    const ownership: ClusterSnapshotOwnershipEntry[] = [];
    const locks: ClusterSnapshotLockEntry[] = [];
    try {
      const entities = this.registry.getAllKnownEntities();
      for (const e of entities) {
        if (e.entityId.startsWith('__fence__:')) continue;
        ownership.push({ resourceId: e.entityId, ownerNodeId: e.ownerNodeId });
        const ttl = (e.metadata as Record<string, unknown> | undefined)?.ttlMs;
        const ttlNum = typeof ttl === 'number' ? ttl : 0;
        const expiresAt = ttlNum > 0 ? e.lastUpdated + ttlNum : 0;
        // Heuristic: registry entries written by DistributedLock include a
        // `lockedBy` metadata field. Use it as the "is-a-lock" signal so we
        // don't surface every router-claimed resource as a lock.
        const lockedBy = (e.metadata as Record<string, unknown> | undefined)?.lockedBy;
        if (typeof lockedBy === 'string') {
          locks.push({
            lockId: e.entityId,
            ownerNodeId: e.ownerNodeId,
            expiresAt,
          });
        }
      }
    } catch {
      // best-effort — leave the partial arrays as-is
    }

    // Inflight rebalances — the Cluster facade doesn't wire a RebalanceManager.
    const inflightRebalances: ClusterSnapshotInflightRebalance[] = [];

    // WAL position — not currently surfaced through the facade.
    const walPosition: ClusterSnapshotWalPosition | null = null;

    // Metrics — only present if a MetricsRegistry was passed in.
    let metrics = null;
    try {
      metrics = this._config.metrics?.getSnapshot() ?? null;
    } catch {
      metrics = null;
    }

    return {
      timestamp,
      nodeId: this._nodeId,
      membership,
      ownership,
      locks,
      inflightRebalances,
      walPosition,
      metrics,
    };
  }

  /**
   * Start every primitive in the correct order:
   *   transport → pubsub (if lifecycle-managed) → peer (Raft only) → registry → sync (non-Raft) → cluster → router → lock → autoReclaim
   *
   * `DistributedLock.start()` is bookkeeping-only (the lock derives its real
   * lifecycle from the registry it composes over) — it was added in v0.3.6
   * to satisfy the `LifecycleAware` contract (M1). AutoReclaim is started
   * last so it can subscribe to the router's `resource:orphaned` events
   * from the get-go.
   */
  async start(): Promise<void> {
    if (this._started) return;

    this._logger.info({ nodeId: this._nodeId, topic: this._topic }, 'cluster.starting');

    await this._transport.start();

    if (this._pubsubLifecycle) {
      await this._pubsubLifecycle.start();
    }

    if (this._peer) this._peer.start();

    // v0.10.0 — start the hinted-handoff queue (if configured) BEFORE
    // PeerMessaging starts dispatching, and wire 'node-recovered' to drain
    // hints for the recovered peer via PeerMessaging.drainHintsFor.
    if (this._hintedHandoff) {
      await this._hintedHandoff.start();
      const peer = this._peer;
      this._hintedHandoffRecoveryHandler = (recoveredNodeId: string) => {
        if (!peer) return;
        peer.drainHintsFor(recoveredNodeId).catch((err: unknown) => {
          this._logger.error(
            { nodeId: this._nodeId, recoveredNodeId, err },
            'cluster.hinted_handoff.drain_failed',
          );
        });
      };
      this.failureDetector.on('node-recovered', this._hintedHandoffRecoveryHandler);
    }

    await this.registry.start();
    if (this._syncAdapter) await this._syncAdapter.start();
    await this.clusterManager.start();
    await this.router.start();
    await this.lock.start();

    if (this._autoReclaim !== null) {
      await this._autoReclaim.start();
    }

    this._started = true;
    this._logger.info({ nodeId: this._nodeId }, 'cluster.started');
  }

  /**
   * Stop in reverse order. Caches of leader-elections are torn down here so
   * a second `cluster.election('x')` after `stop() → start()` returns a fresh
   * instance instead of reviving a corpse.
   */
  async stop(): Promise<void> {
    if (!this._started) return;

    this._logger.info({ nodeId: this._nodeId }, 'cluster.stopping');

    // Stop elections first — they're the highest-level consumers
    for (const election of this._elections.values()) {
      try {
        await election.stop();
      } catch (err: unknown) {
        // best-effort teardown — log but do not abort the shutdown sequence
        this._logger.error(
          { nodeId: this._nodeId, err },
          'cluster.stop.election_stop_failed',
        );
      }
    }
    this._elections.clear();

    if (this._autoReclaim !== null) {
      await this._autoReclaim.stop();
    }
    await this.lock.stop();
    await this.router.stop();
    await this.clusterManager.stop();
    if (this._syncAdapter) await this._syncAdapter.stop();
    await this.registry.stop();

    // v0.10.0 — drop the hinted-handoff recovery handler before stopping
    // peer / queue. Stop the queue AFTER PeerMessaging so any in-flight
    // hint enqueues triggered during PeerMessaging.stop() see a live queue.
    if (this._hintedHandoffRecoveryHandler) {
      this.failureDetector.off('node-recovered', this._hintedHandoffRecoveryHandler);
      this._hintedHandoffRecoveryHandler = null;
    }

    if (this._peer) this._peer.stop();

    if (this._hintedHandoff) {
      try {
        await this._hintedHandoff.stop();
      } catch (err: unknown) {
        this._logger.error(
          { nodeId: this._nodeId, err },
          'cluster.hinted_handoff.stop_failed',
        );
      }
    }

    if (this._pubsubLifecycle) {
      try {
        await this._pubsubLifecycle.stop();
      } catch (err: unknown) {
        this._logger.error(
          { nodeId: this._nodeId, err },
          'cluster.stop.pubsub_stop_failed',
        );
      }
    } else {
      try {
        (this.pubsub as unknown as { destroy?: () => void }).destroy?.();
      } catch (err: unknown) {
        this._logger.error(
          { nodeId: this._nodeId, err },
          'cluster.stop.pubsub_destroy_failed',
        );
      }
    }

    await this._transport.stop();

    this._started = false;
    this._logger.info({ nodeId: this._nodeId }, 'cluster.stopped');
  }
}
