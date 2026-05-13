// InformerFactory — shared cache of typed watchers per (GVK, namespace).
//
// Deduplications watches: calling getOrCreate() twice with the same
// (apiVersion, kind, namespace) returns the same Informer instance.
//
// Design: deliberately independent of @kubernetes/client-node so the
// factory is testable without a live cluster.  The actual watch transport
// is injected as a WatchFn<T>.  In production the caller provides
// makeKubeInformer(); in tests a fake WatchFn suffices.
//
// Usage (production):
//   import { makeInformer, KubeConfig } from '@kubernetes/client-node';
//   const kc = new KubeConfig(); kc.loadFromDefault();
//   const watchFn: WatchFn<Workload> = (apiPath, ns, onEvent) =>
//     makeInformer(kc, apiPath, () => kc.makeApiClient(CustomObjectsApi)
//       .listNamespacedCustomObject(...)).then(i => {
//         i.on(LIST_WATCH_EVENTS.ADD,    obj => onEvent('ADDED',    obj));
//         i.on(LIST_WATCH_EVENTS.UPDATE, obj => onEvent('MODIFIED', obj));
//         i.on(LIST_WATCH_EVENTS.DELETE, obj => onEvent('DELETED',  obj));
//         i.on(LIST_WATCH_EVENTS.ERROR,  err => onEvent('ERROR',    err));
//         i.start();
//       });
//
// Usage (tests):
//   const fakeWatch: WatchFn<Workload> = (_path, _ns, onEvent) => {
//     return { stop: () => {} };
//   };

export type WatchEventType = 'ADDED' | 'MODIFIED' | 'DELETED' | 'ERROR';

export type WatchHandler<T> = (type: WatchEventType, obj: T) => void;

export interface WatchHandle {
  stop(): void;
}

/** Factory function signature for creating a watch connection. */
export type WatchFn<T> = (
  apiPath: string,
  namespace: string,
  onEvent: WatchHandler<T>,
) => WatchHandle;

export interface InformerOptions<T extends KubeObject = KubeObject> {
  apiVersion: string;
  kind: string;
  namespace: string;
  watchFn: WatchFn<T>;
  /** Key extractor — defaults to namespace/name. */
  keyFn?: (obj: T) => string;
}

export interface KubeObject {
  metadata?: {
    name?: string;
    namespace?: string;
    resourceVersion?: string;
  };
}

export type InformerEventHandler<T> = (obj: T) => void;

/**
 * A single typed watch + cache for one (GVK, namespace) combination.
 */
export class Informer<T extends KubeObject = KubeObject> {
  private readonly cache = new Map<string, T>();
  private readonly addHandlers: Array<InformerEventHandler<T>> = [];
  private readonly updateHandlers: Array<InformerEventHandler<T>> = [];
  private readonly deleteHandlers: Array<InformerEventHandler<T>> = [];
  private handle: WatchHandle | null = null;

  constructor(private readonly opts: InformerOptions<T>) {}

  /** Start watching. Idempotent — calling again while running is a no-op. */
  start(): void {
    if (this.handle) return;
    const apiPath = this.apiPath();
    this.handle = this.opts.watchFn(apiPath, this.opts.namespace, (type, obj) => {
      this.handleEvent(type, obj);
    });
  }

  /** Stop the watch and clear the cache. */
  stop(): void {
    this.handle?.stop();
    this.handle = null;
    this.cache.clear();
  }

  /** Look up a cached object by its key (namespace/name or custom keyFn result). */
  getByKey(key: string): T | undefined {
    return this.cache.get(key);
  }

  /** List all cached objects. */
  list(): T[] {
    return Array.from(this.cache.values());
  }

  onAdd(handler: InformerEventHandler<T>): void { this.addHandlers.push(handler); }
  onUpdate(handler: InformerEventHandler<T>): void { this.updateHandlers.push(handler); }
  onDelete(handler: InformerEventHandler<T>): void { this.deleteHandlers.push(handler); }

  private key(obj: T): string {
    if (this.opts.keyFn) return this.opts.keyFn(obj);
    const ns = obj.metadata?.namespace ?? this.opts.namespace;
    const name = obj.metadata?.name ?? '';
    return ns ? `${ns}/${name}` : name;
  }

  private apiPath(): string {
    const [group, version] = this.opts.apiVersion.includes('/')
      ? this.opts.apiVersion.split('/')
      : ['', this.opts.apiVersion];
    const plural = this.opts.kind.toLowerCase() + 's';
    if (!group) {
      return this.opts.namespace
        ? `/api/${version}/namespaces/${this.opts.namespace}/${plural}`
        : `/api/${version}/${plural}`;
    }
    return this.opts.namespace
      ? `/apis/${group}/${version}/namespaces/${this.opts.namespace}/${plural}`
      : `/apis/${group}/${version}/${plural}`;
  }

  private handleEvent(type: WatchEventType, obj: T): void {
    const key = this.key(obj);
    switch (type) {
      case 'ADDED':
        this.cache.set(key, obj);
        for (const h of this.addHandlers) h(obj);
        break;
      case 'MODIFIED':
        this.cache.set(key, obj);
        for (const h of this.updateHandlers) h(obj);
        break;
      case 'DELETED':
        this.cache.delete(key);
        for (const h of this.deleteHandlers) h(obj);
        break;
      case 'ERROR':
        // Error events carry the error object, not a resource.
        break;
    }
  }
}

/**
 * SharedInformerFactory — deduplicates Informer instances per (GVK, namespace).
 *
 * Typical usage: create one factory per process, pass a watchFn that adapts
 * @kubernetes/client-node's makeInformer.  All controllers share the same
 * cached watch connections.
 */
export class SharedInformerFactory {
  private readonly informers = new Map<string, Informer>();

  /** Get or create an Informer for the given GVK+namespace combination. */
  getOrCreate<T extends KubeObject>(opts: InformerOptions<T>): Informer<T> {
    const key = this.factoryKey(opts.apiVersion, opts.kind, opts.namespace);
    if (!this.informers.has(key)) {
      this.informers.set(key, new Informer<T>(opts) as unknown as Informer);
    }
    return this.informers.get(key) as unknown as Informer<T>;
  }

  /** Start all registered informers. */
  startAll(): void {
    for (const informer of this.informers.values()) {
      informer.start();
    }
  }

  /** Stop all registered informers. */
  stopAll(): void {
    for (const informer of this.informers.values()) {
      informer.stop();
    }
  }

  /** Number of registered informers. */
  get size(): number {
    return this.informers.size;
  }

  private factoryKey(apiVersion: string, kind: string, namespace: string): string {
    return `${apiVersion}/${kind}/${namespace}`;
  }
}
