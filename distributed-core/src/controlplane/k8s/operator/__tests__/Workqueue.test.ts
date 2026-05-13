import { describe, test, expect, afterEach } from '@jest/globals';
import { Workqueue } from '../Workqueue';

describe('Workqueue', () => {
  let q: Workqueue;

  afterEach(() => { q?.shutdown(); });

  test('add + get returns the key', async () => {
    q = new Workqueue({ name: 'test' });
    q.add('default/foo');
    const key = await q.get();
    expect(key).toBe('default/foo');
  });

  test('deduplicates pending keys', async () => {
    q = new Workqueue({ name: 'test' });
    q.add('default/foo');
    q.add('default/foo');
    q.add('default/foo');
    expect(q.length).toBe(1);
  });

  test('done resets failure count', async () => {
    q = new Workqueue({ name: 'test', baseBackoffMs: 100 });
    q.add('default/bar');
    await q.get();
    q.fail('default/bar');
    expect(q.backoffFor('default/bar')).toBeGreaterThan(100);
    // Process and complete
    const key = await q.get();
    q.done(key);
    expect(q.backoffFor('default/bar')).toBe(100); // base (0 failures now)
  });

  test('fail re-enqueues with exponential backoff', () => {
    q = new Workqueue({ name: 'test', baseBackoffMs: 100, maxBackoffMs: 1000 });
    q.add('ns/obj');
    // Simulate failures
    q.fail('ns/obj'); // count=1 → 200ms
    expect(q.backoffFor('ns/obj')).toBe(200);
    q.fail('ns/obj'); // count=2 → 400ms
    expect(q.backoffFor('ns/obj')).toBe(400);
    q.fail('ns/obj'); // count=3 → 800ms
    expect(q.backoffFor('ns/obj')).toBe(800);
    q.fail('ns/obj'); // count=4 → 1000ms (capped)
    expect(q.backoffFor('ns/obj')).toBe(1000);
  });

  test('get blocks until item is available', async () => {
    q = new Workqueue({ name: 'test' });
    let resolved = false;
    const promise = q.get().then((k) => { resolved = true; return k; });
    // Not yet resolved
    await Promise.resolve();
    expect(resolved).toBe(false);
    // Add an item — should unblock
    q.add('default/unblock');
    const key = await promise;
    expect(key).toBe('default/unblock');
    expect(resolved).toBe(true);
  });

  test('addAfter with 0 delay enqueues immediately', async () => {
    q = new Workqueue({ name: 'test' });
    q.addAfter('ns/immediate', 0);
    expect(q.length).toBe(1);
  });

  test('shutdown cancels pending timers', () => {
    q = new Workqueue({ name: 'test' });
    q.addAfter('ns/delayed', 10_000);
    expect(q.length).toBe(0); // not yet enqueued
    q.shutdown();
    // After shutdown, the timer won't fire — length stays 0
    expect(q.length).toBe(0);
  });

  test('length reflects only pending items, not in-progress', async () => {
    q = new Workqueue({ name: 'test' });
    q.add('a/1');
    q.add('a/2');
    expect(q.length).toBe(2);
    await q.get(); // moves a/1 to processing
    expect(q.length).toBe(1);
  });
});
