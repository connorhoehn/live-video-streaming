/**
 * ClusterScope — namespaced view over a shared {@link Cluster}.
 *
 * Consumers composing multiple domains (rooms + transcoders, channels +
 * workers) can call `cluster.scope('rooms')` to obtain a view where every
 * lock, resource, and election ID is automatically prefixed with the domain
 * string. This avoids ID collisions without requiring separate registries or
 * sync adapters per domain.
 *
 * The scope is a thin proxy: it delegates all work to the underlying Cluster
 * primitives and adds no lifecycle of its own.
 *
 * v0.6.6 (DC-FR-3) expands the surface so a single `ClusterScope` can fully
 * replace the four raw deps (`router`, `registry`, `rebalanceManager`,
 * `nodeId`) the gateway's RoomOwnershipService used to thread separately.
 *
 * The new methods all preserve the same prefix discipline as the original
 * five (`lock`, `claim`, `release`, `route`, `election`):
 *
 *   - `getEntity(id)` proxies to `cluster.registry.getEntity(prefix + id)`
 *     and returns the record with the `entityId` field rewritten back to
 *     the un-prefixed id, so callers never see the internal namespace.
 *   - `isLocal(id)` proxies to `cluster.router.isLocal(prefix + id)`.
 *   - `on(event, handler)` / `off(event, handler)` filter the underlying
 *     emitter's stream to events whose target id starts with `${prefix}:`,
 *     and rewrite the id field (`resourceId` for ownership events,
 *     `entityId` for registry events) before invoking the consumer's
 *     handler. Filtering is per-scope-instance — two different scopes do
 *     not see each other's events.
 *
 * Ownership events (`ownership:gained` / `ownership:lost`) require a
 * RebalanceManager to be wired via {@link Cluster.attachRebalanceManager}.
 * Subscribing without one throws — the failure mode is surfaced loudly so
 * misconfiguration is caught at wiring time rather than silently never
 * delivering events.
 */

import { Cluster } from './Cluster';
import { ScopedLock } from './ScopedLock';
import { ClusterLeaderElection } from './locks/ClusterLeaderElection';
import type { ClaimOptions, ResourceHandle, RouteTarget } from '../routing/types';
import type { EntityRecord } from './entity/types';
import type { OwnershipChangePayload } from './topology/RebalanceManager';

/** Events emitted by the scoped registry proxy. Payload mirrors EntityRecord. */
export type ScopedRegistryEvent =
  | 'entity:created'
  | 'entity:updated'
  | 'entity:deleted'
  | 'entity:transferred';

/** Events emitted by the scoped rebalance proxy. */
export type ScopedOwnershipEvent = 'ownership:gained' | 'ownership:lost';

export type ScopedEvent = ScopedRegistryEvent | ScopedOwnershipEvent;

type RegistryHandler = (record: EntityRecord) => void;
type OwnershipHandler = (payload: OwnershipChangePayload) => void;

/**
 * Per-subscription bookkeeping so `off()` can find the wrapper we attached
 * to the underlying emitter and remove it. Public handlers are the keys
 * because that is what consumers pass back when unsubscribing.
 */
interface SubscriptionRecord {
  event: ScopedEvent;
  /** Wrapper installed on the underlying emitter (registry or rebalanceManager). */
  wrapper: (...args: unknown[]) => void;
  /** Original underlying source we attached to (so off() unsubscribes correctly). */
  source: { off: (event: string, listener: (...args: unknown[]) => void) => unknown };
}

export class ClusterScope {
  private readonly _lock: ScopedLock;
  private readonly _elections = new Map<string, ClusterLeaderElection>();

  /**
   * Per-(event, public-handler) wrapper map. Keyed first by event so we
   * can `off()` symmetrically without scanning the whole list. Stored
   * here (not on the Cluster) so multiple scopes don't share state — one
   * scope's `off()` cannot accidentally tear down another scope's
   * subscription.
   */
  private readonly _subscriptions = new Map<
    ScopedEvent,
    Map<RegistryHandler | OwnershipHandler, SubscriptionRecord>
  >();

  constructor(
    private readonly domain: string,
    private readonly cluster: Cluster,
  ) {
    this._lock = new ScopedLock(domain, cluster.lock);
  }

  /** Scoped lock -- all lockIds prefixed with domain. */
  get lock(): ScopedLock {
    return this._lock;
  }

  /** Scoped resource claim. */
  async claim(resourceId: string, options?: ClaimOptions): Promise<ResourceHandle> {
    return this.cluster.router.claim(this.prefixed(resourceId), options);
  }

  async release(resourceId: string): Promise<void> {
    return this.cluster.router.release(this.prefixed(resourceId));
  }

  async route(resourceId: string): Promise<RouteTarget | null> {
    return this.cluster.router.route(this.prefixed(resourceId));
  }

  /** Scoped election -- groupId prefixed with domain, cached. */
  election(groupId: string): ClusterLeaderElection {
    const existing = this._elections.get(groupId);
    if (existing) return existing;
    const scoped = this.cluster.election(`${this.domain}:${groupId}`);
    this._elections.set(groupId, scoped);
    return scoped;
  }

  /**
   * Look up an entity in the underlying registry by its un-prefixed id.
   * Returns the record with `entityId` rewritten back to the un-prefixed
   * form so callers never see the internal namespace. Returns `null` if
   * no entity exists at the prefixed id.
   *
   * Returns `null` (not throws) if the underlying registry returns null;
   * mirrors the wrapped registry's contract.
   */
  getEntity(id: string): EntityRecord | null {
    const record = this.cluster.registry.getEntity(this.prefixed(id));
    if (record === null) return null;
    return this._stripEntityRecord(record);
  }

  /**
   * Returns true iff the resource at the prefixed id is owned by the
   * local node. Thin proxy over {@link ResourceRouter.isLocal}.
   */
  isLocal(id: string): boolean {
    return this.cluster.router.isLocal(this.prefixed(id));
  }

  /**
   * Subscribe to a registry or rebalance event, scoped to this domain.
   *
   * Filtering rules:
   *   - For `ownership:*` events: only fires when `payload.resourceId`
   *     starts with `${domain}:`, with the prefix stripped on the
   *     payload passed to `handler`.
   *   - For `entity:*` events: only fires when `record.entityId` starts
   *     with `${domain}:`, with the prefix stripped on the record passed
   *     to `handler`.
   *
   * Subscribing to an `ownership:*` event without an attached
   * RebalanceManager throws (the failure is surfaced at wiring time
   * rather than as silently-dropped events).
   *
   * The scope tracks each (event, handler) pair so `off(event, handler)`
   * can locate the underlying emitter wrapper and detach it cleanly.
   * Calling `on` twice with the same handler is a no-op (the second
   * registration is dropped to keep the (event, handler) → wrapper map
   * a function).
   */

   
  on(event: ScopedRegistryEvent, handler: RegistryHandler): this;
   
  on(event: ScopedOwnershipEvent, handler: OwnershipHandler): this;
   
  on(event: ScopedEvent, handler: RegistryHandler | OwnershipHandler): this {
    const eventMap = this._getOrCreateEventMap(event);
    if (eventMap.has(handler)) return this;

    if (this._isOwnershipEvent(event)) {
      const rm = this.cluster.rebalanceManager;
      if (rm === null) {
        throw new Error(
          `ClusterScope.on('${event}'): cluster.rebalanceManager is null. ` +
            `Wire one via cluster.attachRebalanceManager(rm) before subscribing ` +
            `to ownership-transition events on a scoped view.`,
        );
      }
      const ownershipHandler = handler as OwnershipHandler;
      const wrapper = (...args: unknown[]): void => {
        const payload = args[0] as OwnershipChangePayload | undefined;
        if (!payload || typeof payload.resourceId !== 'string') return;
        const stripped = this._stripPrefix(payload.resourceId);
        if (stripped === null) return;
        ownershipHandler({ ...payload, resourceId: stripped });
      };
      const source = rm as unknown as SubscriptionRecord['source'];
      // Cast: EventEmitter#on takes (string, (...args: any[]) => void).
      (rm as unknown as { on: (e: string, l: (...args: unknown[]) => void) => unknown }).on(
        event,
        wrapper,
      );
      eventMap.set(handler, { event, wrapper, source });
      return this;
    }

    // Registry event path.
    const registryHandler = handler as RegistryHandler;
    const wrapper = (...args: unknown[]): void => {
      const record = args[0] as EntityRecord | undefined;
      if (!record || typeof record.entityId !== 'string') return;
      const stripped = this._stripPrefix(record.entityId);
      if (stripped === null) return;
      registryHandler({ ...record, entityId: stripped });
    };
    const registry = this.cluster.registry as unknown as SubscriptionRecord['source'];
    (this.cluster.registry as unknown as { on: (e: string, l: (...args: unknown[]) => void) => unknown }).on(
      event,
      wrapper,
    );
    eventMap.set(handler, { event, wrapper, source: registry });
    return this;
  }

  /**
   * Symmetric counterpart to {@link on}. Removes the registered handler
   * from the underlying emitter. No-op if the handler was never
   * registered (or has already been removed).
   */
   
  off(event: ScopedRegistryEvent, handler: RegistryHandler): this;
   
  off(event: ScopedOwnershipEvent, handler: OwnershipHandler): this;
   
  off(event: ScopedEvent, handler: RegistryHandler | OwnershipHandler): this {
    const eventMap = this._subscriptions.get(event);
    if (!eventMap) return this;
    const record = eventMap.get(handler);
    if (!record) return this;
    eventMap.delete(handler);
    try {
      record.source.off(event, record.wrapper);
    } catch {
      // best-effort detach — underlying emitter has already been torn down
    }
    if (eventMap.size === 0) {
      this._subscriptions.delete(event);
    }
    return this;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private prefixed(id: string): string {
    return `${this.domain}:${id}`;
  }

  /**
   * Return `id` with the leading `${domain}:` removed, or null if `id`
   * does not belong to this scope. Centralised so `on()` filters and
   * `getEntity()` use exactly the same membership rule.
   */
  private _stripPrefix(id: string): string | null {
    const head = `${this.domain}:`;
    if (!id.startsWith(head)) return null;
    return id.slice(head.length);
  }

  private _stripEntityRecord(record: EntityRecord): EntityRecord {
    const stripped = this._stripPrefix(record.entityId);
    // If a consumer hands us a record outside the scope, return it as-is
    // rather than silently dropping the entityId — getEntity() can never
    // reach this branch (it just queried the prefixed id) but defensive
    // belt-and-braces here keeps the helper general.
    if (stripped === null) return record;
    return { ...record, entityId: stripped };
  }

  private _isOwnershipEvent(event: ScopedEvent): event is ScopedOwnershipEvent {
    return event === 'ownership:gained' || event === 'ownership:lost';
  }

  private _getOrCreateEventMap(
    event: ScopedEvent,
  ): Map<RegistryHandler | OwnershipHandler, SubscriptionRecord> {
    let m = this._subscriptions.get(event);
    if (!m) {
      m = new Map();
      this._subscriptions.set(event, m);
    }
    return m;
  }
}
