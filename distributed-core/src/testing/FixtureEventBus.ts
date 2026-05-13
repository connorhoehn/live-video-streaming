// src/testing/FixtureEventBus.ts
//
// Test fixture: a thin, jest-friendly wrapper around EventBus over an
// in-memory PubSub stub. No WAL, no metrics, no cluster wiring — just
// enough surface for tests that need a typed event bus to publish and
// observe messages on.
//
// The original spec referred to a `MessageEnvelope` type; distributed-core
// expresses bus messages as `BusEvent<T>`, so we surface that. Helpers like
// `allReceived(topic)` return the captured `BusEvent` array.

import { EventEmitter } from 'events';
import { EventBus, EventBusConfig, BusEvent } from '../messaging/EventBus';
import { PubSubMessageMetadata } from '../gateway/pubsub/types';
import { LifecycleAware } from '../common/LifecycleAware';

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
 * Minimal in-memory PubSub conforming to the surface EventBus actually
 * touches: subscribe/unsubscribe/publish. Local-only — no cross-node
 * delivery, no deduplication, no metrics. Each publish synchronously
 * dispatches to all live subscribers on the topic.
 */
class InMemoryPubSub {
  private subs: SubRecord[] = [];
  private idCounter = 0;
  private readonly localNodeId: string;

  constructor(localNodeId: string) {
    this.localNodeId = localNodeId;
  }

  subscribe(topic: string, handler: Handler): string {
    const id = `sub-${++this.idCounter}`;
    this.subs.push({ id, topic, handler });
    return id;
  }

  unsubscribe(subscriptionId: string): void {
    const i = this.subs.findIndex(s => s.id === subscriptionId);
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

export interface FixtureEventBusOptions {
  /** Topic for the underlying EventBus. Default: 'events:fixture' */
  topic?: string;
  /** Local node id stamped onto outbound events. Default: 'fixture-node' */
  localNodeId?: string;
  /** Override the underlying EventBusConfig if needed. */
  config?: Partial<EventBusConfig>;
}

/**
 * Test-only EventBus fixture. Wraps a real EventBus over an in-memory
 * PubSub stub so tests can publish/observe events without standing up
 * a cluster, transport, or WAL.
 *
 * @example
 * ```ts
 * const bus = new FixtureEventBus<{ 'user.created': { id: string } }>();
 * await bus.start();
 *
 * bus.subscribe('user.created', async (e) => { ... });
 * await bus.publish('user.created', { id: 'u1' });
 *
 * await bus.waitForMessage('events:fixture', e => e.type === 'user.created');
 * await bus.stop();
 * ```
 */
export class FixtureEventBus<
  EventMap extends Record<string, unknown> = Record<string, unknown>,
> implements LifecycleAware
{
  readonly bus: EventBus<EventMap>;
  private readonly pubsub: InMemoryPubSub;
  private readonly topic: string;
  private readonly observed: Map<string, BusEvent[]> = new Map();
  private readonly emitter: EventEmitter = new EventEmitter();
  private observerSubId: string | null = null;
  private _started = false;

  constructor(options: FixtureEventBusOptions = {}) {
    const topic = options.topic ?? 'events:fixture';
    const localNodeId = options.localNodeId ?? 'fixture-node';
    this.topic = topic;
    this.pubsub = new InMemoryPubSub(localNodeId);

    // Cast: the EventBus only uses the public subscribe/unsubscribe/publish
    // methods, all of which InMemoryPubSub implements with matching shapes.
    this.bus = new EventBus<EventMap>(
      this.pubsub as unknown as ConstructorParameters<typeof EventBus>[0],
      localNodeId,
      { topic, ...(options.config ?? {}) },
    );

    // Bumping listener cap because waitForMessage attaches one per call,
    // and a busy test can have many concurrent waiters.
    this.emitter.setMaxListeners(0);
  }

  isStarted(): boolean {
    return this._started;
  }

  async start(): Promise<void> {
    if (this._started) return;
    await this.bus.start();

    // Tap the same topic at the pubsub layer so we observe every message,
    // regardless of subscriber registration. This powers allReceived() and
    // waitForMessage() without coupling to EventBus subscription internals.
    this.observerSubId = this.pubsub.subscribe(this.topic, (topic, payload) => {
      const event = payload as BusEvent;
      let bucket = this.observed.get(topic);
      if (!bucket) {
        bucket = [];
        this.observed.set(topic, bucket);
      }
      bucket.push(event);
      this.emitter.emit('message', topic, event);
    });

    this._started = true;
  }

  async stop(): Promise<void> {
    if (!this._started) return;
    if (this.observerSubId !== null) {
      this.pubsub.unsubscribe(this.observerSubId);
      this.observerSubId = null;
    }
    await this.bus.stop();
    this.emitter.removeAllListeners();
    this._started = false;
  }

  /**
   * Publish an event on the underlying EventBus. Type-checked against
   * the bus' EventMap.
   */
  publish<K extends keyof EventMap & string>(
    type: K,
    payload: EventMap[K],
  ): Promise<BusEvent<EventMap[K]>> {
    return this.bus.publish(type, payload);
  }

  /**
   * Type-checked subscribe. Forwards directly to the underlying EventBus.
   */
  subscribe<K extends keyof EventMap & string>(
    type: K,
    handler: (event: BusEvent<EventMap[K]>) => Promise<void>,
  ): string {
    return this.bus.subscribe(type, handler);
  }

  /** All BusEvents observed on `topic` since start(), in arrival order. */
  allReceived(topic: string = this.topic): BusEvent[] {
    return [...(this.observed.get(topic) ?? [])];
  }

  /**
   * Resolve when a message arrives on `topic` matching `predicate`.
   * Rejects after `timeoutMs` if no match. Test-only shortcut: the
   * Promise.race-against-setTimeout pattern is acceptable here because
   * this is a fixture, never production code.
   */
  waitForMessage(
    topic: string,
    predicate: (event: BusEvent) => boolean,
    timeoutMs = 1000,
  ): Promise<BusEvent> {
    // Already-arrived match satisfies immediately so callers don't have to
    // worry about race conditions between publish and waitForMessage.
    const existing = (this.observed.get(topic) ?? []).find(predicate);
    if (existing) return Promise.resolve(existing);

    return new Promise<BusEvent>((resolve, reject) => {
      const onMessage = (msgTopic: string, event: BusEvent): void => {
        if (msgTopic !== topic) return;
        if (!predicate(event)) return;
        cleanup();
        resolve(event);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(
          `FixtureEventBus.waitForMessage: timed out after ${timeoutMs}ms ` +
          `waiting for matching message on topic "${topic}"`,
        ));
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        this.emitter.off('message', onMessage);
      };
      this.emitter.on('message', onMessage);
    });
  }
}
