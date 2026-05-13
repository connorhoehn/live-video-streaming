import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { ReconcileLogger } from '../ReconcileLogger';

describe('ReconcileLogger', () => {
  let logs: string[];

  beforeEach(() => {
    logs = [];
    jest.spyOn(console, 'log').mockImplementation((msg: string) => { logs.push(msg); });
  });

  test('emits structured JSON with required fields', () => {
    const log = new ReconcileLogger('workload-controller', 'default', 'my-app');
    log.info('syncing');
    expect(logs).toHaveLength(1);
    const entry = JSON.parse(logs[0]);
    expect(entry.level).toBe('info');
    expect(entry.controller).toBe('workload-controller');
    expect(entry.namespace).toBe('default');
    expect(entry.name).toBe('my-app');
    expect(entry.msg).toBe('syncing');
    expect(entry.reconcileId).toBeDefined();
    expect(typeof entry.ts).toBe('string');
    expect(typeof entry.elapsedMs).toBe('number');
  });

  test('warn level is recorded', () => {
    const log = new ReconcileLogger('ctrl', 'ns', 'obj');
    log.warn('retry', { reason: 'conflict' });
    const entry = JSON.parse(logs[0]);
    expect(entry.level).toBe('warn');
    expect(entry.reason).toBe('conflict');
  });

  test('error level is recorded', () => {
    const log = new ReconcileLogger('ctrl', 'ns', 'obj');
    log.error('failed', { err: 'timeout' });
    const entry = JSON.parse(logs[0]);
    expect(entry.level).toBe('error');
    expect(entry.err).toBe('timeout');
  });

  test('reconcileId is unique per instance', () => {
    const a = new ReconcileLogger('c', 'n', 'x');
    const b = new ReconcileLogger('c', 'n', 'x');
    expect(a.reconcileId).not.toBe(b.reconcileId);
  });

  test('elapsedMs increases over time', async () => {
    const log = new ReconcileLogger('c', 'n', 'x');
    await new Promise((r) => setTimeout(r, 15));
    expect(log.elapsedMs()).toBeGreaterThanOrEqual(10);
  });

  test('extra fields are merged into the log entry', () => {
    const log = new ReconcileLogger('c', 'n', 'x');
    log.info('applied', { childKind: 'Deployment', replicas: 3 });
    const entry = JSON.parse(logs[0]);
    expect(entry.childKind).toBe('Deployment');
    expect(entry.replicas).toBe(3);
  });
});
