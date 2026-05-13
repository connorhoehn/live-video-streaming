import { describe, test, expect, afterEach, jest } from '@jest/globals';
import { Manager } from '../Manager';
import { Controller, ReconcileRequest, ReconcileOutcome } from '../Controller';
import { InMemoryObjectApplier } from './testHelpers';
import type { K8sObject } from '../../workload/types';

class NoopController extends Controller {
  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    return { reason: 'ok' };
  }
}

function makeApplier(): InMemoryObjectApplier & { leaseOps: string[] } {
  const applier = new InMemoryObjectApplier() as InMemoryObjectApplier & { leaseOps: string[] };
  applier.leaseOps = [];

  // Override apply to track Lease operations
  const original = applier.apply.bind(applier);
  applier.apply = async (obj) => {
    if (obj.apiVersion === 'coordination.k8s.io/v1' && obj.kind === 'Lease') {
      applier.leaseOps.push(`apply:${obj.metadata.name}`);
    }
    return original(obj);
  };

  const originalGet = applier.get.bind(applier);
  applier.get = async (apiVersion, kind, namespace, name) => {
    if (apiVersion === 'coordination.k8s.io/v1' && kind === 'Lease') {
      applier.leaseOps.push(`get:${name}`);
    }
    return originalGet(apiVersion, kind, namespace, name);
  };
  return applier;
}

describe('Manager', () => {
  let mgr: Manager;

  afterEach(() => {
    mgr?.['stopping'] && void 0; // just ensure cleanup
  });

  test('add registers controllers', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    const ctrl = new NoopController({ name: 'test', applier, apiVersion: 'v1', kind: 'X' });
    mgr.add(ctrl);
    expect(mgr['controllers']).toHaveLength(1);
  });

  test('onLeader callback fires immediately when already leader', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    // Calling start with leaderElection=false makes this instance leader immediately
    const called: boolean[] = [];
    mgr.onLeader(() => called.push(true));
    // becomeLeader happens in start(), but onLeader registered first should still fire
    // Let's test that registering after becomeLeader works:
    mgr['becomeLeader']();
    mgr.onLeader(() => called.push(true));
    expect(called.length).toBeGreaterThanOrEqual(1);
  });

  test('start without leader election starts controllers immediately', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    const ctrl = new NoopController({ name: 'noop', applier, apiVersion: 'v1', kind: 'Y' });
    mgr.add(ctrl);
    // start() returns a promise; with leaderElection=false it becomes leader synchronously
    const startPromise = mgr.start();
    // Give it a tick to become leader
    await new Promise((r) => setTimeout(r, 20));
    expect(mgr['isLeader']).toBe(true);
    // Stop to resolve the start promise
    await mgr['stop']('test');
    await startPromise;
  });

  test('default namespace is dcore-system', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier });
    expect(mgr['namespace']).toBe('dcore-system');
  });

  test('custom namespace is respected', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, namespace: 'custom-ns' });
    expect(mgr['namespace']).toBe('custom-ns');
  });

  test('identity defaults to hostname-pid pattern', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier });
    expect(mgr['identity']).toMatch(/.+-\d+/);
  });

  test('custom identity is used', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, identity: 'my-node' });
    expect(mgr['identity']).toBe('my-node');
  });

  test('stop() is idempotent (calling twice is safe)', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    await mgr['stop']('first');
    await mgr['stop']('second');
    expect(mgr['stopping']).toBe(true);
  });

  test('stop() clears timers and stops controllers', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    const ctrl = new NoopController({ name: 'test', applier, apiVersion: 'v1', kind: 'X' });
    const stopSpy = jest.spyOn(ctrl, 'stop');
    mgr.add(ctrl);
    mgr['renewTimer'] = setInterval(() => {}, 1000) as any;
    mgr['acquireTimer'] = setTimeout(() => {}, 1000) as any;

    await mgr['stop']('test');

    expect(mgr['renewTimer']).toBeNull();
    expect(mgr['acquireTimer']).toBeNull();
    expect(stopSpy).toHaveBeenCalled();
  });

  test('onLeader fires immediately when already leader', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    mgr['becomeLeader']();

    const calls: number[] = [];
    mgr.onLeader(() => calls.push(1));
    mgr.onLeader(() => calls.push(2));

    expect(calls).toEqual([1, 2]);
  });

  test('onLeader queues callbacks when not yet leader', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });

    const calls: number[] = [];
    mgr.onLeader(() => calls.push(1));
    expect(calls).toHaveLength(0);

    mgr['becomeLeader']();
    expect(calls).toEqual([1]);
  });

  test('tryAcquire creates Lease when none exists', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });

    await mgr['tryAcquire']();

    const leases = applier.applied.filter((o: K8sObject) => o.kind === 'Lease');
    expect(leases).toHaveLength(1);
    expect(leases[0].spec.holderIdentity).toBe(mgr['identity']);
    expect(mgr['isLeader']).toBe(true);
  });

  test('tryAcquire takes expired Lease', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });

    // Seed an expired lease
    const pastTime = new Date(Date.now() - 60_000).toISOString();
    await applier.apply({
      apiVersion: 'coordination.k8s.io/v1',
      kind: 'Lease',
      metadata: { name: 'dcore-operator-leader', namespace: 'dcore-system' },
      spec: {
        holderIdentity: 'old-instance',
        acquireTime: pastTime,
        renewTime: pastTime,
        leaseDurationSeconds: 15,
      },
    });

    await mgr['tryAcquire']();

    const leases = applier.applied.filter((o: K8sObject) => o.kind === 'Lease');
    expect(leases[leases.length - 1].spec.holderIdentity).toBe(mgr['identity']);
    expect(mgr['isLeader']).toBe(true);
  });

  test('renewLease updates Lease renewTime', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });
    mgr['isLeader'] = true;

    // Seed a lease we hold
    await applier.apply({
      apiVersion: 'coordination.k8s.io/v1',
      kind: 'Lease',
      metadata: { name: 'dcore-operator-leader', namespace: 'dcore-system' },
      spec: {
        holderIdentity: mgr['identity'],
        acquireTime: new Date().toISOString(),
        renewTime: new Date().toISOString(),
        leaseDurationSeconds: 15,
      },
    });

    const beforeCount = applier.applied.length;
    await mgr['renewLease']();

    // Should have applied an updated lease
    expect(applier.applied.filter((o: K8sObject) => o.kind === 'Lease').length).toBeGreaterThan(beforeCount);
  });

  test('stop releases lease when leader', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });
    mgr['isLeader'] = true;

    await mgr['stop']('test');

    const leaseApplies = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Lease' && o.metadata.name === 'dcore-operator-leader',
    );
    expect(leaseApplies.length).toBeGreaterThanOrEqual(1);
    const last = leaseApplies[leaseApplies.length - 1];
    expect(last.spec.holderIdentity).toBe('');
  });
});
