import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { ResourceRouter } from './ResourceRouter';
import { LifecycleAware } from '../common/LifecycleAware';
import { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';
import { formatPrometheus, FormatPrometheusOptions } from '../monitoring/metrics/PrometheusExporter';

export type { FormatPrometheusOptions };

const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
const DEFAULT_MAX_BODY_BYTES = 1 * 1024 * 1024; // 1 MiB
const DEFAULT_READ_TIMEOUT_MS = 30_000; // 30 s

export interface ForwardingServerConfig {
  port: number;
  host?: string;
  /** Path prefix for forwarding routes. Default: '/forward'. */
  pathPrefix?: string;

  /**
   * When set, the server responds to GET {metricsPath} (default '/metrics')
   * with a Prometheus-formatted snapshot of this registry. Ignored if null.
   */
  metricsRegistry?: MetricsRegistry;

  /** Path for the metrics endpoint. Default: '/metrics'. */
  metricsPath?: string;

  /**
   * Options passed to formatPrometheus() when rendering the snapshot.
   * Default: undefined (library defaults).
   */
  metricsFormatOptions?: FormatPrometheusOptions;

  /**
   * Max accepted request body, in bytes (default 1 MiB). Bodies above this
   * are rejected with HTTP 413. Defends against OOM attacks via large
   * request bodies.
   */
  maxBodyBytes?: number;

  /**
   * Max time to wait for the request body to fully arrive, in ms (default 30s).
   * If the body hasn't completed in this window the socket is destroyed and the
   * request is rejected with HTTP 408. Defends against slow-loris attacks.
   */
  readTimeoutMs?: number;
}

export type ForwardingHandler = (
  resourceId: string,
  path: string,
  payload: unknown
) => Promise<unknown>;

export class ForwardingServer implements LifecycleAware {
  private readonly router: ResourceRouter;
  private readonly handler: ForwardingHandler;
  private readonly port: number;
  private readonly host: string;
  private readonly pathPrefix: string;
  private readonly metricsRegistry: MetricsRegistry | undefined;
  private readonly metricsPath: string;
  private readonly metricsFormatOptions: FormatPrometheusOptions | undefined;
  private readonly maxBodyBytes: number;
  private readonly readTimeoutMs: number;
  private server: Server | null = null;

  constructor(
    router: ResourceRouter,
    handler: ForwardingHandler,
    config: ForwardingServerConfig
  ) {
    this.router = router;
    this.handler = handler;
    this.port = config.port;
    this.host = config.host ?? '0.0.0.0';
    this.pathPrefix = config.pathPrefix ?? '/forward';
    this.metricsRegistry = config.metricsRegistry;
    this.metricsPath = config.metricsPath ?? '/metrics';
    this.metricsFormatOptions = config.metricsFormatOptions;
    this.maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.readTimeoutMs = config.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  }

  async start(): Promise<void> {
    if (this.server !== null) return;

    this.server = createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        this._send(res, 500, { error: err instanceof Error ? err.message : String(err) });
      });
    });

    const server = this.server;
    await new Promise<void>((resolve, reject) => {
      server.listen(this.port, this.host, () => resolve());
      server.once('error', reject);
    });
  }

  async stop(): Promise<void> {
    if (this.server === null) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  isStarted(): boolean {
    return this.server !== null;
  }

  getAddress(): { address: string; port: number } | null {
    if (this.server === null) return null;
    const addr = this.server.address();
    if (addr === null || typeof addr === 'string') return null;
    return { address: addr.address, port: addr.port };
  }

  private async _handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '';
    // Strip query string for path comparison.
    const pathname = url.split('?')[0];

    // Metrics route — handle before the POST-only forwarding logic.
    if (pathname === this.metricsPath) {
      if (req.method !== 'GET') {
        this._send(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      if (!this.metricsRegistry) {
        this._send(res, 404, { error: 'Not Found' });
        return;
      }
      const snapshot = this.metricsRegistry.getSnapshot();
      const body = formatPrometheus(snapshot, this.metricsFormatOptions ?? {});
      res.writeHead(200, {
        'Content-Type': PROMETHEUS_CONTENT_TYPE,
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    if (req.method !== 'POST') {
      this._send(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    if (!url.startsWith(this.pathPrefix)) {
      this._send(res, 404, { error: 'Not Found' });
      return;
    }

    const afterPrefix = url.slice(this.pathPrefix.length);
    const withoutLeadingSlash = afterPrefix.startsWith('/') ? afterPrefix.slice(1) : afterPrefix;

    const slashIndex = withoutLeadingSlash.indexOf('/');
    let resourceId: string;
    let remainder: string;
    if (slashIndex === -1) {
      resourceId = withoutLeadingSlash;
      remainder = '';
    } else {
      resourceId = withoutLeadingSlash.slice(0, slashIndex);
      remainder = withoutLeadingSlash.slice(slashIndex);
    }

    if (resourceId === '') {
      this._send(res, 404, { error: 'Not Found' });
      return;
    }

    let payload: unknown;
    try {
      payload = await this._readBody(req);
    } catch (err: unknown) {
      const status = (err as { status?: number })?.status;
      if (status === 413) {
        this._send(res, 413, { error: 'Request body too large' });
      } else if (status === 408) {
        this._send(res, 408, { error: 'Request body read timeout' });
      } else {
        this._send(res, 400, { error: 'Malformed JSON body' });
      }
      return;
    }

    const isLocal = this.router.isLocal(resourceId);

    if (!isLocal) {
      const target = await this.router.route(resourceId);
      if (target === null) {
        this._send(res, 404, { error: `No route for resource "${resourceId}"` });
        return;
      }
      this._send(res, 421, { owner: { address: target.address, port: target.port } });
      return;
    }

    let result: unknown;
    try {
      result = await this.handler(resourceId, remainder, payload);
    } catch (err: unknown) {
      this._send(res, 500, { error: err instanceof Error ? err.message : String(err) });
      return;
    }

    this._send(res, 200, result);
  }

  private _readBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let overflowed = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        req.destroy();
        reject(Object.assign(new Error('request body read timeout'), { status: 408 }));
      }, this.readTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const settle = (fn: () => void): void => {
        if (timedOut) return;
        clearTimeout(timer);
        fn();
      };

      req.on('data', (chunk: Buffer) => {
        if (timedOut || overflowed) return; // drain the remaining body silently
        total += chunk.length;
        if (total > this.maxBodyBytes) {
          overflowed = true;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        settle(() => {
          if (overflowed) {
            reject(Object.assign(new Error('request body too large'), { status: 413 }));
            return;
          }
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error('Malformed JSON'));
          }
        });
      });
      req.on('error', (err) => settle(() => reject(err)));
    });
  }

  private _send(res: ServerResponse, status: number, body: unknown): void {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(json),
    });
    res.end(json);
  }
}
