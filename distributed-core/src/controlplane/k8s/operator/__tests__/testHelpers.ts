// testHelpers.ts — test utilities for controller unit tests.
//
// Provides:
//   - FakeClock: deterministic time control (advance, tick)
//   - InMemoryObjectApplier: in-process ObjectApplier for unit tests
//   - reconcileOnce(controller, namespace, name): enqueue + await single reconcile cycle

import type { ObjectApplier, K8sObject } from '../../workload/types';
import { Controller, ReconcileOutcome } from '../Controller';

// ── FakeClock ─────────────────────────────────────────────────────────────────

export class FakeClock {
  private _now: number;
  private readonly pending: Array<{ at: number; fn: () => void }> = [];

  constructor(startMs = 0) {
    this._now = startMs;
  }

  now(): number {
    return this._now;
  }

  advance(ms: number): void {
    const target = this._now + ms;
    // Fire all timers scheduled up to target, in order.
    while (true) {
      const next = this.pending
        .filter((e) => e.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this._now = next.at;
      const idx = this.pending.indexOf(next);
      this.pending.splice(idx, 1);
      next.fn();
    }
    this._now = target;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const entry = { at: this._now + ms, fn };
    this.pending.push(entry);
    // Return a fake timer handle that supports clearTimeout.
    return { _fake: true, entry } as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    const h = handle as unknown as { _fake: boolean; entry: { at: number; fn: () => void } };
    if (!h._fake) return;
    const idx = this.pending.indexOf(h.entry);
    if (idx !== -1) this.pending.splice(idx, 1);
  }
}

// ── InMemoryObjectApplier ────────────────────────────────────────────────────

export interface AppliedCall {
  obj: K8sObject;
}

export class InMemoryObjectApplier implements ObjectApplier {
  readonly applied: K8sObject[] = [];
  readonly deleted: Array<{ apiVersion: string; kind: string; namespace: string; name: string }> = [];

  private readonly store = new Map<string, K8sObject>();

  async apply(obj: K8sObject): Promise<void> {
    this.applied.push(obj);
    const key = `${obj.apiVersion}/${obj.kind}/${obj.metadata.namespace ?? ''}/${obj.metadata.name}`;
    this.store.set(key, obj);
  }

  async delete(apiVersion: string, kind: string, namespace: string, name: string): Promise<void> {
    this.deleted.push({ apiVersion, kind, namespace, name });
    const key = `${apiVersion}/${kind}/${namespace}/${name}`;
    this.store.delete(key);
  }

  async get(apiVersion: string, kind: string, namespace: string, name: string): Promise<K8sObject | null> {
    const key = `${apiVersion}/${kind}/${namespace}/${name}`;
    return this.store.get(key) ?? null;
  }

  // Seed the store directly (for test setup).
  seed(obj: K8sObject): void {
    const key = `${obj.apiVersion}/${obj.kind}/${obj.metadata.namespace ?? ''}/${obj.metadata.name}`;
    this.store.set(key, obj);
  }

  reset(): void {
    this.applied.length = 0;
    this.deleted.length = 0;
    this.store.clear();
  }
}

// ── reconcileOnce ────────────────────────────────────────────────────────────

// Enqueue a single key on a controller and wait for exactly one reconcile cycle.
// Returns the ReconcileOutcome from the reconcile() call.
// Throws if reconcile() throws (does not apply workqueue backoff in tests).
export async function reconcileOnce(
  controller: Controller,
  namespace: string,
  name: string,
): Promise<ReconcileOutcome> {
  return new Promise<ReconcileOutcome>((resolve, reject) => {
    // Patch the controller's reconcile method to intercept the single call.
    const original = (controller as unknown as { reconcile: (req: unknown) => Promise<ReconcileOutcome> }).reconcile.bind(controller);
    let called = false;
    (controller as unknown as { reconcile: (req: unknown) => Promise<ReconcileOutcome> }).reconcile = async (req) => {
      if (called) return original(req);
      called = true;
      try {
        const outcome = await original(req);
        resolve(outcome);
        return outcome;
      } catch (err) {
        reject(err);
        throw err;
      } finally {
        // Restore original.
        (controller as unknown as { reconcile: (req: unknown) => Promise<ReconcileOutcome> }).reconcile = original;
      }
    };
    controller.start();
    controller.enqueue(namespace, name);
  });
}
