import { describe, test, expect, afterEach } from '@jest/globals';
import { Controller, ReconcileRequest, ReconcileOutcome } from '../Controller';
import { InMemoryObjectApplier } from './testHelpers';

class SuccessController extends Controller {
  readonly calls: ReconcileRequest[] = [];
  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    this.calls.push(req);
    return { reason: 'ok' };
  }
}

class ErrorController extends Controller {
  callCount = 0;
  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    this.callCount++;
    throw new Error('reconcile failed');
  }
}

class RequeueController extends Controller {
  callCount = 0;
  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    this.callCount++;
    return { reason: 'requeue', requeueAfterMs: 50 };
  }
}

describe('Controller', () => {
  const applier = new InMemoryObjectApplier();
  let ctrl: Controller;

  afterEach(() => {
    ctrl?.stop();
    applier.reset();
  });

  test('reconcile is called with correct request shape', async () => {
    ctrl = new SuccessController({
      name: 'test-ctrl', applier, apiVersion: 'v1alpha1', kind: 'Foo',
    });
    ctrl.start();
    ctrl.enqueue('ns1', 'obj1');
    await new Promise((r) => setTimeout(r, 20));
    const c = ctrl as SuccessController;
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toEqual({
      namespace: 'ns1', name: 'obj1', apiVersion: 'v1alpha1', kind: 'Foo',
    });
  });

  test('metrics tracks reconcile total and errors', async () => {
    ctrl = new ErrorController({
      name: 'err-ctrl', applier, apiVersion: 'v1', kind: 'Bar',
    });
    ctrl.start();
    ctrl.enqueue('ns', 'fail');
    await new Promise((r) => setTimeout(r, 50));
    const m = ctrl.metrics();
    expect(m.reconcileTotal).toBeGreaterThanOrEqual(1);
    expect(m.reconcileErrors).toBeGreaterThanOrEqual(1);
  });

  test('successful reconcile records duration sample', async () => {
    ctrl = new SuccessController({
      name: 'dur-ctrl', applier, apiVersion: 'v1', kind: 'X',
    });
    ctrl.start();
    ctrl.enqueue('ns', 'obj');
    await new Promise((r) => setTimeout(r, 20));
    const m = ctrl.metrics();
    expect(m.durationSamples.length).toBeGreaterThanOrEqual(1);
    expect(m.durationSamples[0]).toBeGreaterThanOrEqual(0);
  });

  test('enqueueAfter delays processing', async () => {
    ctrl = new SuccessController({
      name: 'delay-ctrl', applier, apiVersion: 'v1', kind: 'Y',
    });
    ctrl.start();
    ctrl.enqueueAfter('ns', 'delayed', 100);
    await new Promise((r) => setTimeout(r, 30));
    expect((ctrl as SuccessController).calls).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 120));
    expect((ctrl as SuccessController).calls).toHaveLength(1);
  });

  test('stop prevents processing of subsequently enqueued items', async () => {
    ctrl = new SuccessController({
      name: 'stop-ctrl', applier, apiVersion: 'v1', kind: 'Z',
    });
    ctrl.start();
    // Process one item first so the worker loop is active
    ctrl.enqueue('ns', 'first');
    await new Promise((r) => setTimeout(r, 20));
    expect((ctrl as SuccessController).calls).toHaveLength(1);
    // Stop the controller
    ctrl.stop();
    // After stop, the worker loop exits — new items don't get processed
    // (the running flag is false so runWorker's while-loop exits)
    await new Promise((r) => setTimeout(r, 30));
    const countBefore = (ctrl as SuccessController).calls.length;
    ctrl.enqueue('ns', 'after-stop');
    await new Promise((r) => setTimeout(r, 30));
    expect((ctrl as SuccessController).calls.length).toBe(countBefore);
  });

  test('start is idempotent', () => {
    ctrl = new SuccessController({
      name: 'idem-ctrl', applier, apiVersion: 'v1', kind: 'W',
    });
    ctrl.start();
    ctrl.start(); // should not throw or double-start
    ctrl.stop();
  });
});
