// src/controlplane/k8s/operator/ReconcileLogger.ts
//
// Structured JSON logger scoped to a single reconcile iteration.
// Each instance carries a unique reconcileId so log lines from concurrent
// reconciliations can be correlated in Loki/CloudWatch.
//
// Usage (typically inside Controller.runWorker):
//   const log = new ReconcileLogger(this.name, req.namespace, req.name);
//   log.info('syncing child Deployment');
//   log.warn('retrying', { reason: 'resource conflict' });
//   log.error('patch failed', { err: String(e) });
//   const ms = log.elapsedMs();

let _seq = 0;

function nextId(): string {
  return `${Date.now().toString(36)}-${(++_seq).toString(36)}`;
}

export interface LogEntry {
  ts: string;
  level: 'info' | 'warn' | 'error';
  controller: string;
  namespace: string;
  name: string;
  reconcileId: string;
  elapsedMs: number;
  msg: string;
  [key: string]: unknown;
}

export class ReconcileLogger {
  readonly reconcileId: string;
  private readonly controller: string;
  private readonly namespace: string;
  private readonly name: string;
  private readonly startMs: number;

  constructor(controller: string, namespace: string, name: string) {
    this.controller = controller;
    this.namespace = namespace;
    this.name = name;
    this.reconcileId = nextId();
    this.startMs = Date.now();
  }

  info(msg: string, extra?: Record<string, unknown>): void {
    this.emit('info', msg, extra);
  }

  warn(msg: string, extra?: Record<string, unknown>): void {
    this.emit('warn', msg, extra);
  }

  error(msg: string, extra?: Record<string, unknown>): void {
    this.emit('error', msg, extra);
  }

  /** Milliseconds since this logger was created (i.e. reconcile start). */
  elapsedMs(): number {
    return Date.now() - this.startMs;
  }

  private emit(level: LogEntry['level'], msg: string, extra?: Record<string, unknown>): void {
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      controller: this.controller,
      namespace: this.namespace,
      name: this.name,
      reconcileId: this.reconcileId,
      elapsedMs: this.elapsedMs(),
      msg,
      ...extra,
    };
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(entry));
  }
}
