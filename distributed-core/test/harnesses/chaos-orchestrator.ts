import { RaftClusterHarness } from './raft-cluster-harness';

export interface ChaosConfig {
  /** How often to fire a chaos event (ms). Default 300. */
  intervalMs?: number;
  /** Probability 0..1 of killing a random node on each tick. Default 0.3. */
  killProbability?: number;
  /** Probability 0..1 of restarting a dead node on each tick. Default 0.7. */
  restartProbability?: number;
  /** Never kill more than this many nodes simultaneously. Default: floor(N/2). */
  maxKilled?: number;
  /** If true, never kill the current leader (default false). */
  protectLeader?: boolean;
}

export class ChaosOrchestrator {
  private intervalHandle: NodeJS.Timeout | null = null;
  private killed = new Set<number>(); // node indices currently killed
  private eventLog: string[] = [];

  constructor(
    private readonly harness: RaftClusterHarness,
    private readonly config: ChaosConfig = {},
  ) {}

  start(): void {
    const intervalMs = this.config.intervalMs ?? 300;
    this.intervalHandle = setInterval(() => this._tick(), intervalMs);
  }

  stop(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  getEventLog(): string[] { return [...this.eventLog]; }
  getKilledIndices(): Set<number> { return new Set(this.killed); }

  private async _tick(): Promise<void> {
    const n = this.harness.nodes.length;
    const maxKilled = this.config.maxKilled ?? Math.floor(n / 2);
    const killProb = this.config.killProbability ?? 0.3;
    const restartProb = this.config.restartProbability ?? 0.7;

    // Try to kill a random alive node
    if (Math.random() < killProb && this.killed.size < maxKilled) {
      const aliveIndices = Array.from({ length: n }, (_, i) => i).filter(i => !this.killed.has(i));
      if (aliveIndices.length > 0) {
        let candidate = aliveIndices[Math.floor(Math.random() * aliveIndices.length)];
        if (this.config.protectLeader) {
          const leader = this.harness.getLeader();
          if (leader) {
            const leaderIdx = this.harness.nodes.indexOf(leader);
            const nonLeaders = aliveIndices.filter(i => i !== leaderIdx);
            if (nonLeaders.length > 0) candidate = nonLeaders[Math.floor(Math.random() * nonLeaders.length)];
            else return; // only leader alive, skip
          }
        }
        try {
          await this.harness.killNode(candidate);
          this.killed.add(candidate);
          this.eventLog.push(`kill:${candidate}`);
        } catch {}
      }
    }

    // Try to restart a dead node
    if (Math.random() < restartProb && this.killed.size > 0) {
      const deadIndices = Array.from(this.killed);
      const candidate = deadIndices[Math.floor(Math.random() * deadIndices.length)];
      try {
        await this.harness.restartNode(candidate);
        this.killed.delete(candidate);
        this.eventLog.push(`restart:${candidate}`);
      } catch {}
    }
  }

  /** Restore all killed nodes (for cleanup). */
  async restoreAll(): Promise<void> {
    for (const idx of Array.from(this.killed)) {
      try {
        await this.harness.restartNode(idx);
        this.killed.delete(idx);
      } catch {}
    }
  }
}
