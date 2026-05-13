/**
 * Health check HTTP server for daemon mode.
 *
 * Exposes /health (liveness), /ready (readiness), and /health/detailed
 * endpoints for use by init systems, orchestrators, and load balancers.
 *
 * Binds to 127.0.0.1 by default to avoid accidental exposure.
 */

import * as http from 'http';
import { LifecycleAware } from '../common/LifecycleAware';
import { NodeHandle } from '../frontdoor/NodeHandle';

export interface HealthServerOptions {
  port: number;
  host?: string;
}

export class HealthServer implements LifecycleAware {
  private readonly port: number;
  private readonly host: string;
  private server: http.Server | null = null;
  private ready = false;
  private nodeHandle: NodeHandle | null = null;
  private started = false;
  private readonly startTime = Date.now();

  constructor(options: HealthServerOptions) {
    this.port = options.port;
    this.host = options.host ?? '127.0.0.1';
  }

  /** Set the readiness state. */
  setReady(ready: boolean): void {
    this.ready = ready;
  }

  /** Register the node handle for health queries. */
  setNodeHandle(handle: NodeHandle): void {
    this.nodeHandle = handle;
  }

  async start(): Promise<void> {
    if (this.started) return;

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handleRequest(req, res));

      this.server.on('error', reject);

      this.server.listen(this.port, this.host, () => {
        this.started = true;
        this.server!.removeListener('error', reject);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.started || !this.server) return;

    return new Promise((resolve) => {
      this.server!.close(() => {
        this.started = false;
        this.server = null;
        resolve();
      });
    });
  }

  isStarted(): boolean {
    return this.started;
  }

  /** Returns the address the server is bound to (useful when port is 0). */
  getAddress(): { host: string; port: number } | null {
    if (!this.server) return null;
    const addr = this.server.address();
    if (typeof addr === 'string' || addr === null) return null;
    return { host: addr.address, port: addr.port };
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url ?? '/';

    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    switch (url) {
      case '/health':
        return this.handleLiveness(res);
      case '/ready':
        return this.handleReadiness(res);
      case '/health/detailed':
        return this.handleDetailed(res);
      default:
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    }
  }

  private handleLiveness(res: http.ServerResponse): void {
    const body = {
      status: 'ok',
      pid: process.pid,
      uptime: Math.floor((Date.now() - this.startTime) / 1000),
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private handleReadiness(res: http.ServerResponse): void {
    const isRunning = this.nodeHandle?.isRunning() ?? false;

    if (this.ready && isRunning) {
      const body = {
        status: 'ready',
        nodeId: this.nodeHandle?.id,
        members: this.nodeHandle?.getMemberCount() ?? 0,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    } else {
      const reasons: string[] = [];
      if (!this.ready) reasons.push('readiness flag not set');
      if (!isRunning) reasons.push('node not running');
      const body = {
        status: 'not_ready',
        reason: reasons.join('; '),
      };
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    }
  }

  private handleDetailed(res: http.ServerResponse): void {
    if (!this.nodeHandle) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'unavailable', reason: 'no node handle' }));
      return;
    }

    try {
      const cluster = this.nodeHandle.getCluster();
      const health = cluster.getClusterHealth();

      const body = {
        status: health.isHealthy ? 'healthy' : 'unhealthy',
        pid: process.pid,
        uptime: Math.floor((Date.now() - this.startTime) / 1000),
        ready: this.ready,
        nodeId: this.nodeHandle.id,
        cluster: {
          totalNodes: health.totalNodes,
          aliveNodes: health.aliveNodes,
          suspectNodes: health.suspectNodes,
          deadNodes: health.deadNodes,
          healthRatio: health.healthRatio,
          isHealthy: health.isHealthy,
        },
      };

      const statusCode = health.isHealthy ? 200 : 503;
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', reason: msg }));
    }
  }
}
