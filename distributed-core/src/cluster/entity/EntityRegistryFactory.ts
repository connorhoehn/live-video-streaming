import { EntityRegistry } from './types';
import { WALConfig } from '../../persistence/wal/types';
import { CheckpointConfig } from '../../persistence/checkpoint/types';
import { WriteAheadLogEntityRegistry } from './WriteAheadLogEntityRegistry';
import { InMemoryEntityRegistry } from './InMemoryEntityRegistry';
import { CrdtEntityRegistry, CrdtRegistryOptions } from './CrdtEntityRegistry';
import { RaftEntityRegistry, RaftNodeFacade, RaftRpcRouter } from '../raft/RaftEntityRegistry';
import { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';

export type EntityRegistryType = 'memory' | 'wal' | 'crdt' | 'raft';

export interface EntityRegistryFactoryConfig {
  type: EntityRegistryType;
  nodeId: string;
  walConfig?: WALConfig;
  checkpointConfig?: CheckpointConfig;
  logConfig?: { enableTestMode?: boolean };
  /**
   * Tombstone TTL / compaction options for the CRDT registry. Ignored for
   * non-`crdt` types. See {@link CrdtRegistryOptions} for the
   * resurrection-window AP/CP tradeoff documentation.
   */
  crdtOptions?: CrdtRegistryOptions;
  /**
   * Optional metrics registry. When provided, the underlying entity registry
   * implementations record null-safe counters for update/lookup/compaction
   * activity. See FR-1 in the integration roadmap.
   */
  metrics?: MetricsRegistry;
}

export class EntityRegistryFactory {
  static create(config: EntityRegistryFactoryConfig): EntityRegistry {
    const { type, nodeId, metrics } = config;

    switch (type) {
      case 'memory':
        return new InMemoryEntityRegistry(nodeId, config.logConfig, metrics);

      case 'wal':
        return new WriteAheadLogEntityRegistry(nodeId, config.walConfig, metrics);

      case 'crdt':
        return new CrdtEntityRegistry(nodeId, config.crdtOptions, metrics);

      case 'raft':
        throw new Error(
          'Raft registries must be created via EntityRegistryFactory.createRaft() with injected dependencies',
        );

      default:
        throw new Error(`Unknown entity registry type: ${type}`);
    }
  }

  static createMemory(nodeId: string, logConfig?: { enableTestMode?: boolean }, metrics?: MetricsRegistry): EntityRegistry {
    return new InMemoryEntityRegistry(nodeId, logConfig, metrics);
  }

  static createWAL(nodeId: string, walConfig?: WALConfig, metrics?: MetricsRegistry): EntityRegistry {
    return new WriteAheadLogEntityRegistry(nodeId, walConfig, metrics);
  }

  /**
   * Create a CRDT registry with optional tombstone TTL / compaction config.
   *
   * Default behavior preserves "tombstones forever" semantics. Pass a finite
   * `tombstoneTTLMs` to opt in to bounded memory at the cost of an explicit
   * resurrection window (see {@link CrdtRegistryOptions}).
   */
  static createCRDT(nodeId: string, options?: CrdtRegistryOptions, metrics?: MetricsRegistry): EntityRegistry {
    return new CrdtEntityRegistry(nodeId, options, metrics);
  }

  /**
   * Create a Raft-backed entity registry with injected dependencies.
   *
   * Unlike the other registry types, the Raft registry requires a fully
   * constructed RaftNode and (optionally) an RPC router for follower write
   * forwarding. These are wired by the Cluster facade or by the caller
   * directly.
   */
  static createRaft(nodeId: string, raftNode: RaftNodeFacade, rpcRouter?: RaftRpcRouter): RaftEntityRegistry {
    return new RaftEntityRegistry(nodeId, raftNode, rpcRouter);
  }
}
