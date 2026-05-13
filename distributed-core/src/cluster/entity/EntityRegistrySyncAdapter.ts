import { EventEmitter } from 'events';
import { EntityRegistry, EntityRecord } from './types';
import { EntityUpdate } from '../../persistence/wal/types';
import { PubSubManager } from '../../gateway/pubsub/PubSubManager';
import { PubSubMessageMetadata } from '../../gateway/pubsub/types';
import { LifecycleAware } from '../../common/LifecycleAware';
import { defaultLogger } from '../../common/logger';
import { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import { LIBRARY_WIRE_VERSION, isWireVersionSupported } from '../../common/wireFormat';
import { WireFormatVersionError } from '../../common/errors';

export interface EntityRegistrySyncAdapterConfig {
  topic: string;
  onPublish?: (update: EntityUpdate) => void;
  onReceive?: (update: EntityUpdate) => void;
  /**
   * When true, suppress error logging and `sync:error` emissions for failed
   * publish / applyRemoteUpdate operations. Defaults to false — by default
   * sync errors are surfaced via `defaultLogger.error` and the `sync:error`
   * event so failing PubSub does not silently break cross-node sync.
   */
  silentErrors?: boolean;
  /**
   * Optional metrics registry. When provided, the adapter records:
   *   - `sync.publish.count{phase}` — counter; phase is the entity operation
   *     (`create` | `update` | `delete` | `transfer` | `apply`).
   *   - `sync.error.count{phase}` — counter on publish / apply failures
   *     (phase = `publish` | `apply`).
   * Mirrors the optional-registry pattern from FailureDetector.
   */
  metrics?: MetricsRegistry;
}

export interface EntityRegistrySyncErrorEvent {
  phase: 'publish' | 'apply';
  topic: string;
  error: unknown;
}

function toEntityUpdate(record: EntityRecord, operation: 'CREATE' | 'UPDATE' | 'DELETE' | 'TRANSFER'): EntityUpdate {
  return {
    entityId: record.entityId,
    ownerNodeId: record.ownerNodeId,
    version: record.version,
    timestamp: Date.now(),
    operation,
    metadata: record.metadata as Record<string, any> | undefined,
    v: LIBRARY_WIRE_VERSION,
  };
}

export class EntityRegistrySyncAdapter extends EventEmitter implements LifecycleAware {
  private readonly registry: EntityRegistry;
  private readonly pubsub: PubSubManager;
  private readonly localNodeId: string;
  private readonly config: EntityRegistrySyncAdapterConfig;
  private readonly metrics: MetricsRegistry | null;

  private subId: string | null = null;
  private _started = false;

  private readonly _onCreated: (record: EntityRecord) => void;
  private readonly _onUpdated: (record: EntityRecord) => void;
  private readonly _onDeleted: (record: EntityRecord) => void;
  private readonly _onTransferred: (record: EntityRecord) => void;
  private readonly _onMessage: (topic: string, payload: unknown, meta: PubSubMessageMetadata) => void;

  constructor(
    registry: EntityRegistry,
    pubsub: PubSubManager,
    localNodeId: string,
    config: EntityRegistrySyncAdapterConfig,
  ) {
    super();
    this.registry = registry;
    this.pubsub = pubsub;
    this.localNodeId = localNodeId;
    this.config = config;
    this.metrics = config.metrics ?? null;

    const publishWithErrorRouting = (update: EntityUpdate, phase: string) => {
      this.metrics?.counter('sync.publish.count', { phase }).inc();
      this.pubsub.publish(this.config.topic, update).catch((err: unknown) => {
        this._reportError('publish', err);
      });
    };

    this._onCreated = (record: EntityRecord) => {
      const update = toEntityUpdate(record, 'CREATE');
      publishWithErrorRouting(update, 'create');
      this.config.onPublish?.(update);
    };

    this._onUpdated = (record: EntityRecord) => {
      const update = toEntityUpdate(record, 'UPDATE');
      publishWithErrorRouting(update, 'update');
      this.config.onPublish?.(update);
    };

    this._onDeleted = (record: EntityRecord) => {
      const update = toEntityUpdate(record, 'DELETE');
      publishWithErrorRouting(update, 'delete');
      this.config.onPublish?.(update);
    };

    this._onTransferred = (record: EntityRecord) => {
      const update = toEntityUpdate(record, 'TRANSFER');
      publishWithErrorRouting(update, 'transfer');
      this.config.onPublish?.(update);
    };

    this._onMessage = (_topic: string, payload: unknown, meta: PubSubMessageMetadata) => {
      if (this.subId === null) return;
      if (meta.publisherNodeId === this.localNodeId) return;
      // Wire-format version check: drop envelopes outside the supported
      // window. Per RFC §6.2 (v0.3.x → v0.4.x transition) and the v=1
      // baseline, missing `v` is treated as v=1 by `isWireVersionSupported`.
      // See `docs/specs/v0.4-wire-format-versioning.md` §7.
      const envelope = payload as EntityUpdate | null | undefined;
      if (!isWireVersionSupported('EntityUpdate', envelope, this.metrics)) {
        const received = envelope?.v ?? 1;
        const err = new WireFormatVersionError('EntityUpdate', [LIBRARY_WIRE_VERSION], received);
        this._reportError('apply', err);
        return;
      }
      this.metrics?.counter('sync.publish.count', { phase: 'apply' }).inc();
      this.registry.applyRemoteUpdate(payload as EntityUpdate).catch((err: unknown) => {
        this._reportError('apply', err);
      });
      this.config.onReceive?.(payload as EntityUpdate);
    };
  }

  /**
   * Route a publish/apply failure through `defaultLogger.error` and emit a
   * `'sync:error'` event so observability tooling can react. Suppressed when
   * `silentErrors` is set on the config (intentional silencing).
   */
  private _reportError(phase: 'publish' | 'apply', error: unknown): void {
    // Always record errors; the silentErrors flag only suppresses log+event
    // surface. Metrics are observability — silencing them defeats the point.
    this.metrics?.counter('sync.error.count', { phase }).inc();
    if (this.config.silentErrors) return;
    defaultLogger.error(
      `[EntityRegistrySyncAdapter] ${phase} failed on topic "${this.config.topic}"`,
      error,
    );
    const event: EntityRegistrySyncErrorEvent = {
      phase,
      topic: this.config.topic,
      error,
    };
    this.emit('sync:error', event);
  }

  isStarted(): boolean {
    return this._started;
  }

  start(): Promise<void> {
    if (this._started) return Promise.resolve();
    this._started = true;
    this.subId = this.pubsub.subscribe(this.config.topic, this._onMessage);
    this.registry.on('entity:created', this._onCreated);
    this.registry.on('entity:updated', this._onUpdated);
    this.registry.on('entity:deleted', this._onDeleted);
    this.registry.on('entity:transferred', this._onTransferred);
    return Promise.resolve();
  }

  stop(): Promise<void> {
    if (!this._started) return Promise.resolve();
    this._started = false;
    if (this.subId !== null) {
      this.pubsub.unsubscribe(this.subId);
      this.subId = null;
    }
    this.registry.off('entity:created', this._onCreated);
    this.registry.off('entity:updated', this._onUpdated);
    this.registry.off('entity:deleted', this._onDeleted);
    this.registry.off('entity:transferred', this._onTransferred);
    return Promise.resolve();
  }
}
