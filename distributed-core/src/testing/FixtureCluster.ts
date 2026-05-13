// src/testing/FixtureCluster.ts
//
// Test fixture: a thin, jest-friendly wrapper around createCluster().
//
// Defaults are tuned for tests:
//   - in-memory transport (no real network, deterministic)
//   - size 3
//   - autoStart true (test wants a usable cluster after `await new FixtureCluster()`)
//   - logging suppressed
//
// Implements LifecycleAware so test teardown is uniform across fixtures.
//
// All shortcuts here are test-only (e.g. Promise.race against setTimeout for
// waitForConvergence). Production code should use ClusterHandle directly.

import { ClusterHandle } from '../frontdoor/ClusterHandle';
import { createCluster } from '../frontdoor/createCluster';
import { ClusterOptions } from '../frontdoor/types';
import { NodeHandle } from '../frontdoor/NodeHandle';
import { LifecycleAware } from '../common/LifecycleAware';

export interface FixtureClusterOptions extends Partial<ClusterOptions> {
  /**
   * Convergence timeout used by `start()` if `awaitConvergence` is true.
   * Default: 5000.
   */
  convergenceTimeoutMs?: number;
  /**
   * If true, `start()` waits for all nodes to see each other before resolving.
   * Default: false — call `waitForConvergence()` explicitly when needed.
   */
  awaitConvergence?: boolean;
}

/**
 * Test-only cluster fixture. Wraps `createCluster()` with sensible defaults
 * for jest suites and adds helpers tests reach for: convergence waits,
 * graceful single-node stop, and a synchronous readiness probe.
 *
 * @example
 * ```ts
 * const cluster = new FixtureCluster({ size: 3 });
 * await cluster.start();
 * await cluster.waitForConvergence();
 *
 * // ... test against cluster.getNode(0) ...
 *
 * await cluster.stop();
 * ```
 */
export class FixtureCluster implements LifecycleAware {
  private readonly options: FixtureClusterOptions;
  private handle: ClusterHandle | null = null;
  private _started = false;

  constructor(options: FixtureClusterOptions = {}) {
    // Defaults tuned for tests. Caller can still override.
    this.options = {
      size: 3,
      transport: 'in-memory',
      autoStart: false, // we start nodes ourselves inside start()
      // suppress per-node logging unless caller asked otherwise
      nodeDefaults: {
        logging: false,
        gossipInterval: 50,
        joinTimeout: 500,
        failureDetector: {
          heartbeatInterval: 100,
          failureTimeout: 300,
          deadTimeout: 600,
          pingTimeout: 200,
        },
        lifecycle: {
          enableGracefulShutdown: true,
          maxShutdownWait: 50,
        },
        ...(options.nodeDefaults ?? {}),
      },
      ...options,
    };
  }

  isStarted(): boolean {
    return this._started;
  }

  /** Construct the underlying cluster (if needed) and start every node. */
  async start(): Promise<void> {
    if (this._started) return;

    if (this.handle === null) {
      this.handle = await createCluster({
        ...this.options,
        // Our own start() drives lifecycle — never let createCluster auto-start.
        autoStart: false,
      });
    }

    await this.handle.start();
    this._started = true;

    if (this.options.awaitConvergence) {
      await this.waitForConvergence(this.options.convergenceTimeoutMs ?? 5000);
    }
  }

  /** Stop every node in reverse order. Safe to call multiple times. */
  async stop(): Promise<void> {
    if (!this._started || this.handle === null) {
      this._started = false;
      return;
    }
    await this.handle.stop();
    this._started = false;
  }

  /** Number of nodes in the cluster. Available before start(). */
  get size(): number {
    return this.handle?.size ?? this.options.size ?? 0;
  }

  /** Get a node handle by index. Throws if start() has not run yet. */
  getNode(index: number): NodeHandle {
    return this.requireHandle().getNode(index);
  }

  /** Get a node handle by id. */
  getNodeById(id: string): NodeHandle | undefined {
    return this.handle?.getNodeById(id);
  }

  /** Read-only snapshot of all node handles. */
  getNodes(): readonly NodeHandle[] {
    return this.handle?.getNodes() ?? [];
  }

  /** Underlying ClusterHandle for tests that need full access. */
  getClusterHandle(): ClusterHandle {
    return this.requireHandle();
  }

  /**
   * Wait until every node sees every other node in its membership table.
   *
   * Implementation note: prefers an event-driven path — listens for the
   * cluster's `membership:updated` event and resolves as soon as the
   * convergence predicate is met, falling back to a deadline timer. This
   * avoids busy-polling while still being robust if events are missed.
   */
  async waitForConvergence(timeoutMs = 5000): Promise<boolean> {
    const handle = this.requireHandle();
    if (this.allReady()) return true;

    const expected = handle.size;
    const nodes = handle.getNodes();

    return await new Promise<boolean>((resolve) => {
      let settled = false;

      const cleanup = (): void => {
        for (const node of nodes) {
          node.off('membership:updated', check);
          node.off('membership-updated', check);
          node.off('member:joined', check);
          node.off('member-joined', check);
        }
        if (timer !== null) clearTimeout(timer);
      };

      const settle = (value: boolean): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const check = (): void => {
        if (nodes.every(n => n.getMemberCount() >= expected)) {
          settle(true);
        }
      };

      const timer = setTimeout(() => settle(false), timeoutMs);

      for (const node of nodes) {
        // Listen for both legacy and canonical event names — ClusterManager
        // emits both during the deprecation window.
        node.on('membership:updated', check);
        node.on('member:joined', check);
      }

      // Re-check synchronously in case convergence already happened between
      // the initial allReady() probe and listener attachment.
      check();
    });
  }

  /** Synchronous probe: are all nodes mutually visible right now? */
  allReady(): boolean {
    if (this.handle === null) return false;
    const expected = this.handle.size;
    return this.handle.getNodes().every(n => n.getMemberCount() >= expected);
  }

  /**
   * Gracefully stop the node at `nodeIndex`. Mirrors how production code
   * shuts a node down (no SIGKILL — calls `stop()` so subsystems unwind).
   */
  async kill(nodeIndex: number): Promise<void> {
    const node = this.requireHandle().getNode(nodeIndex);
    await node.stop();
  }

  private requireHandle(): ClusterHandle {
    if (this.handle === null) {
      throw new Error(
        'FixtureCluster: start() must be called before accessing nodes.',
      );
    }
    return this.handle;
  }
}
