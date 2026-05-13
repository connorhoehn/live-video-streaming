import { describe, test, expect } from '@jest/globals';
import { Informer, SharedInformerFactory, type WatchFn, type WatchHandler, type KubeObject } from '../InformerFactory';

interface FakeObj extends KubeObject {
  metadata: { name: string; namespace: string };
  spec: { value: number };
}

function makeFakeWatch(): { watchFn: WatchFn<FakeObj>; emit: WatchHandler<FakeObj>; stopped: boolean } {
  let handler: WatchHandler<FakeObj> | null = null;
  const state = { stopped: false };
  const watchFn: WatchFn<FakeObj> = (_path, _ns, onEvent) => {
    handler = onEvent;
    return { stop: () => { state.stopped = true; } };
  };
  const emit: WatchHandler<FakeObj> = (type, obj) => { handler?.(type, obj); };
  return { watchFn, emit, get stopped() { return state.stopped; } };
}

describe('Informer', () => {
  test('ADDED events populate the cache', () => {
    const { watchFn, emit } = makeFakeWatch();
    const inf = new Informer<FakeObj>({
      apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Workload', namespace: 'default', watchFn,
    });
    inf.start();
    emit('ADDED', { metadata: { name: 'w1', namespace: 'default' }, spec: { value: 1 } });
    expect(inf.list()).toHaveLength(1);
    expect(inf.getByKey('default/w1')?.spec.value).toBe(1);
  });

  test('MODIFIED events update the cache', () => {
    const { watchFn, emit } = makeFakeWatch();
    const inf = new Informer<FakeObj>({
      apiVersion: 'v1', kind: 'Pod', namespace: 'ns', watchFn,
    });
    inf.start();
    emit('ADDED', { metadata: { name: 'p1', namespace: 'ns' }, spec: { value: 1 } });
    emit('MODIFIED', { metadata: { name: 'p1', namespace: 'ns' }, spec: { value: 2 } });
    expect(inf.getByKey('ns/p1')?.spec.value).toBe(2);
  });

  test('DELETED events remove from cache', () => {
    const { watchFn, emit } = makeFakeWatch();
    const inf = new Informer<FakeObj>({
      apiVersion: 'v1', kind: 'Pod', namespace: 'ns', watchFn,
    });
    inf.start();
    emit('ADDED', { metadata: { name: 'p1', namespace: 'ns' }, spec: { value: 1 } });
    emit('DELETED', { metadata: { name: 'p1', namespace: 'ns' }, spec: { value: 1 } });
    expect(inf.list()).toHaveLength(0);
    expect(inf.getByKey('ns/p1')).toBeUndefined();
  });

  test('event handlers are invoked', () => {
    const { watchFn, emit } = makeFakeWatch();
    const inf = new Informer<FakeObj>({
      apiVersion: 'v1', kind: 'X', namespace: 'ns', watchFn,
    });
    const added: FakeObj[] = [];
    const updated: FakeObj[] = [];
    const deleted: FakeObj[] = [];
    inf.onAdd((o) => added.push(o));
    inf.onUpdate((o) => updated.push(o));
    inf.onDelete((o) => deleted.push(o));
    inf.start();
    const obj: FakeObj = { metadata: { name: 'a', namespace: 'ns' }, spec: { value: 0 } };
    emit('ADDED', obj);
    emit('MODIFIED', { ...obj, spec: { value: 1 } });
    emit('DELETED', obj);
    expect(added).toHaveLength(1);
    expect(updated).toHaveLength(1);
    expect(deleted).toHaveLength(1);
  });

  test('start is idempotent', () => {
    const { watchFn } = makeFakeWatch();
    const inf = new Informer<FakeObj>({
      apiVersion: 'v1', kind: 'X', namespace: 'ns', watchFn,
    });
    inf.start();
    inf.start(); // should not throw
    inf.stop();
  });

  test('stop calls handle.stop and clears cache', () => {
    const fake = makeFakeWatch();
    const inf = new Informer<FakeObj>({
      apiVersion: 'v1', kind: 'X', namespace: 'ns', watchFn: fake.watchFn,
    });
    inf.start();
    fake.emit('ADDED', { metadata: { name: 'x', namespace: 'ns' }, spec: { value: 0 } });
    inf.stop();
    expect(fake.stopped).toBe(true);
    expect(inf.list()).toHaveLength(0);
  });
});

describe('SharedInformerFactory', () => {
  test('deduplicates informers for same GVK+namespace', () => {
    const { watchFn } = makeFakeWatch();
    const factory = new SharedInformerFactory();
    const opts = { apiVersion: 'v1', kind: 'Pod', namespace: 'default', watchFn };
    const a = factory.getOrCreate(opts);
    const b = factory.getOrCreate(opts);
    expect(a).toBe(b);
    expect(factory.size).toBe(1);
  });

  test('creates separate informers for different GVK', () => {
    const { watchFn } = makeFakeWatch();
    const factory = new SharedInformerFactory();
    factory.getOrCreate({ apiVersion: 'v1', kind: 'Pod', namespace: 'default', watchFn });
    factory.getOrCreate({ apiVersion: 'v1', kind: 'Service', namespace: 'default', watchFn });
    expect(factory.size).toBe(2);
  });

  test('startAll and stopAll propagate', () => {
    const fake = makeFakeWatch();
    const factory = new SharedInformerFactory();
    factory.getOrCreate({ apiVersion: 'v1', kind: 'Pod', namespace: 'ns', watchFn: fake.watchFn });
    factory.startAll();
    factory.stopAll();
    expect(fake.stopped).toBe(true);
  });
});
