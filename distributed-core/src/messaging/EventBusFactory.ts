import { EventBus } from './EventBus';
import type { EventBusConfig, EventBusCompactionOptions, BusEvent } from './EventBus';
import type { PubSubManager } from '../gateway/pubsub/PubSubManager';
import type { PubSubMessageMetadata } from '../gateway/pubsub/types';
import type { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';

export interface LocalEventBusConfig {
  topic: string;
  walFilePath?: string;
  walSyncIntervalMs?: number;
  deadLetterHandler?: (event: BusEvent, error: Error) => void;
  metrics?: MetricsRegistry;
  autoCompactIntervalMs?: number;
  autoCompactOptions?: EventBusCompactionOptions;
}

type Handler = (
  topic: string,
  payload: unknown,
  metadata: PubSubMessageMetadata,
) => void;

interface SubRecord {
  id: string;
  topic: string;
  handler: Handler;
}

/**
 * Minimal in-memory PubSub stub that satisfies the PubSubManager surface
 * area used by EventBus: subscribe, unsubscribe, publish. Local-only --
 * no cluster, transport, or cross-node delivery.
 *
 * This is a private implementation detail of EventBusFactory and is not
 * exported.
 */
class InMemoryPubSub {
  private subs: SubRecord[] = [];
  private idCounter = 0;
  private readonly localNodeId: string;

  constructor(localNodeId: string) {
    this.localNodeId = localNodeId;
  }

  subscribe(topic: string, handler: Handler): string {
    const id = `inmem-sub-${++this.idCounter}`;
    this.subs.push({ id, topic, handler });
    return id;
  }

  unsubscribe(subscriptionId: string): void {
    const i = this.subs.findIndex((s) => s.id === subscriptionId);
    if (i !== -1) this.subs.splice(i, 1);
  }

  async publish(topic: string, payload: unknown): Promise<void> {
    const meta: PubSubMessageMetadata = {
      messageId: `msg-${++this.idCounter}`,
      publisherNodeId: this.localNodeId,
      timestamp: Date.now(),
      topic,
    };
    // Snapshot to avoid mutation during iteration if a handler unsubscribes.
    for (const sub of [...this.subs]) {
      if (sub.topic === topic) {
        sub.handler(topic, payload, meta);
      }
    }
  }
}

export class EventBusFactory {
  /**
   * Create a standalone local EventBus backed by an in-memory PubSub stub.
   * No cluster, transport, or node subsystem required.
   *
   * For multi-instance deployments, use a full Node with EventBus instead.
   */
  static createLocal<T extends Record<string, unknown> = Record<string, unknown>>(
    localNodeId: string,
    config: LocalEventBusConfig,
  ): EventBus<T> {
    const pubsub = new InMemoryPubSub(localNodeId);

    const busConfig: EventBusConfig = {
      topic: config.topic,
      walFilePath: config.walFilePath,
      walSyncIntervalMs: config.walSyncIntervalMs,
      deadLetterHandler: config.deadLetterHandler,
      metrics: config.metrics,
      autoCompactIntervalMs: config.autoCompactIntervalMs,
      autoCompactOptions: config.autoCompactOptions,
    };

    return new EventBus<T>(
      pubsub as unknown as PubSubManager,
      localNodeId,
      busConfig,
    );
  }
}
