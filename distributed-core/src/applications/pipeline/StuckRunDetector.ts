// Detects pipeline runs that have stopped making progress (hub#1285).
//
// Tracks heartbeat signals emitted by the executor (pipeline:step:heartbeat
// for non-LLM steps; pipeline:llm:token as implicit heartbeat for LLM steps)
// and emits pipeline:run:stuck when a run in running / awaiting_approval status
// exceeds the configured threshold without any signal.
//
// Lifecycle:
//   const detector = new StuckRunDetector(eventBus);
//   detector.start();
//   // ... run pipelines ...
//   detector.stop();

import type { EventBus } from '../../messaging/EventBus';
import type { PipelineEventMap, RunStatus } from './types';

const DEFAULT_INTERVAL_MS = 10_000; // 10 s between checks
const DEFAULT_THRESHOLD_MULTIPLIER = 3;

export interface StuckRunDetectorOptions {
  /** How often to scan for stuck runs. Defaults to 10 000 ms. */
  intervalMs?: number;
  /**
   * Multiplier on intervalMs used to compute the stuck threshold.
   * A run with no heartbeat for `intervalMs × stuckMultiplier` is flagged.
   * Defaults to 3.
   */
  stuckMultiplier?: number;
  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

const ACTIVE_STATUSES: Set<RunStatus> = new Set(['running', 'awaiting_approval']);

export class StuckRunDetector {
  private readonly eventBus: EventBus<PipelineEventMap>;
  private readonly intervalMs: number;
  private readonly thresholdMs: number;
  private readonly nowFn: () => number;

  /** Epoch-ms of the last observed heartbeat signal per runId. */
  private readonly lastHeartbeatAt = new Map<string, number>();
  /** Runs currently in an active (non-terminal) status. */
  private readonly activeRuns = new Map<string, RunStatus>();
  /** Runs for which pipeline:run:stuck has already been emitted this cycle. */
  private readonly stuckEmitted = new Set<string>();

  private scanInterval: ReturnType<typeof setInterval> | null = null;
  private readonly subIds: string[] = [];
  private _stopped = false;

  constructor(eventBus: EventBus<PipelineEventMap>, opts: StuckRunDetectorOptions = {}) {
    this.eventBus = eventBus;
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.thresholdMs = this.intervalMs * (opts.stuckMultiplier ?? DEFAULT_THRESHOLD_MULTIPLIER);
    this.nowFn = opts.now ?? Date.now;
  }

  /** Begin monitoring. Safe to call multiple times — only starts once. */
  start(): void {
    if (this.scanInterval !== null) return;
    this.subscribeToEvents();
    this.scanInterval = setInterval(() => this.scan(), this.intervalMs);
  }

  /** Stop monitoring and release subscriptions. */
  stop(): void {
    this._stopped = true;
    if (this.scanInterval !== null) {
      clearInterval(this.scanInterval);
      this.scanInterval = null;
    }
    for (const id of this.subIds) {
      try { this.eventBus.unsubscribe(id); } catch { /* best-effort */ }
    }
    this.subIds.length = 0;
  }

  private subscribeToEvents(): void {
    const s1 = this.eventBus.subscribe('pipeline:run:started', async (event) => {
      const { runId } = event.payload;
      this.activeRuns.set(runId, 'running');
      this.lastHeartbeatAt.set(runId, this.nowFn());
      this.stuckEmitted.delete(runId);
    });

    const s2 = this.eventBus.subscribe('pipeline:approval:requested', async (event) => {
      const { runId } = event.payload;
      if (this.activeRuns.has(runId)) this.activeRuns.set(runId, 'awaiting_approval');
    });

    const s3 = this.eventBus.subscribe('pipeline:approval:recorded', async (event) => {
      const { runId } = event.payload;
      if (this.activeRuns.get(runId) === 'awaiting_approval') this.activeRuns.set(runId, 'running');
    });

    const onTerminal = async (event: { payload: { runId: string } }) => {
      const { runId } = event.payload;
      this.activeRuns.delete(runId);
      this.stuckEmitted.delete(runId);
    };
    const s4 = this.eventBus.subscribe('pipeline:run:completed', onTerminal);
    const s5 = this.eventBus.subscribe('pipeline:run:failed',    onTerminal);
    const s6 = this.eventBus.subscribe('pipeline:run:cancelled', onTerminal);

    const onHeartbeat = async (event: { payload: { runId: string } }) => {
      this.lastHeartbeatAt.set(event.payload.runId, this.nowFn());
    };
    const s7 = this.eventBus.subscribe('pipeline:step:heartbeat', onHeartbeat);
    const s8 = this.eventBus.subscribe('pipeline:llm:token',      onHeartbeat);

    this.subIds.push(s1, s2, s3, s4, s5, s6, s7, s8);
  }

  private scan(): void {
    if (this._stopped) return;
    const now = this.nowFn();
    for (const [runId, status] of this.activeRuns) {
      if (!ACTIVE_STATUSES.has(status)) continue;
      if (this.stuckEmitted.has(runId)) continue;

      const last = this.lastHeartbeatAt.get(runId);
      const elapsed = last !== undefined ? now - last : Infinity;

      if (elapsed >= this.thresholdMs) {
        this.stuckEmitted.add(runId);
        const lastHeartbeatIso = last !== undefined ? new Date(last).toISOString() : null;
        this.eventBus.publish('pipeline:run:stuck', {
          runId,
          lastHeartbeatAt: lastHeartbeatIso,
          at: new Date(now).toISOString(),
        }).catch((_err: unknown) => {
          // Best-effort: stuck detection failure should not crash the detector
        });
      }
    }
  }
}
