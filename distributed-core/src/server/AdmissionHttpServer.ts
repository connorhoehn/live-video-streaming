/**
 * AdmissionHttpServer — HTTP server primitive with built-in admission
 * control, body-size limits, and slow-loris read-timeout.
 *
 * Consolidates a pattern that was being re-implemented across
 * managed-nosql-store, SqsHttpServer, LockHttpServer, and RedisServer.
 * Each consumer was hand-rolling:
 *   - Body-size pre-check on Content-Length (OOM mitigation)
 *   - Streaming-overflow byte counter (mitigation when client lies / omits CL)
 *   - Read-timeout (slow-loris mitigation)
 *   - Wrapper around BackpressureController for admission accounting
 *   - Connection: close + socket destroy on rejection
 *
 * This module ships ONE production-quality reference. Consumers wire
 * their own `onRequest` handler that receives a normalized
 * `AdmissionRequest` / `AdmissionResponse` pair — Node's `http`
 * primitives are NOT exposed in the handler signature so we can later
 * back the same surface with `http2` or a Bun/Deno server without
 * breaking callers.
 *
 * Threat model handled here:
 *   1. Unbounded body (OOM): a single multi-GB POST can crash the process
 *      because Node's `data` events accumulate without backpressure if the
 *      handler keeps appending to a string/buffer. Body-cap pre-check on
 *      Content-Length runs BEFORE admission so oversized requests do NOT
 *      burn admission slots.
 *   2. Slow-loris: a client that drips bytes one-at-a-time can hold open an
 *      admission slot indefinitely. Read-timeout fires and we destroy the
 *      socket so the client can't continue dripping.
 *   3. Sustained overload: BackpressureController gates concurrency. When
 *      in-flight count or queue depth is past the configured thresholds,
 *      new requests are rejected without burning memory buffering bodies
 *      we'll throw away.
 *
 * Defaults (matching the managed-nosql-store reference these were extracted
 * from — DDB-shaped limits — see RequestBodyReader.ts in that repo):
 *   maxBytes      = 16 * 1024 * 1024  (16 MiB; DDB BatchWrite/Transact ceiling)
 *   readTimeoutMs = 30_000            (30s; cuts off pathological slow-drip)
 */

import http from 'http';
import { BackpressureController, BackpressureConfig as ControllerBackpressureConfig } from '../gateway/backpressure/BackpressureController';
import { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';

// ─── Defaults ────────────────────────────────────────────────────────────────

/** Default body cap. 16 MiB matches DDB BatchWrite/Transact aggregate limit. */
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
/** Default slow-client timeout. 30s gives slow legitimate uploads room. */
export const DEFAULT_READ_TIMEOUT_MS = 30_000;
/** Default admission queue ceiling (in-flight cap). */
export const DEFAULT_MAX_INFLIGHT = 1024;

// ─── Public types ────────────────────────────────────────────────────────────

/** Body-size + read-timeout limits passed to the server. */
export interface BodyLimitsConfig {
  /** Maximum allowed body size in bytes. Defaults to {@link DEFAULT_MAX_BODY_BYTES}. */
  maxBytes?: number;
  /** Maximum time (ms) to wait for the full body. Defaults to {@link DEFAULT_READ_TIMEOUT_MS}. */
  readTimeoutMs?: number;
}

/** Backpressure / admission-control config. */
export interface BackpressureConfig {
  /** Hard ceiling on concurrent in-flight requests. Defaults to {@link DEFAULT_MAX_INFLIGHT}. */
  maxInFlight?: number;
  /** Soft admission queue depth. Equals maxInFlight by default. */
  maxQueueSize?: number;
  /** Disable admission control entirely (fast path for tests / single-tenant). */
  enabled?: boolean;
}

/**
 * Normalized request handed to the consumer's `onRequest` callback.
 *
 * Wrapper shape preserved verbatim from managed-nosql-store's HttpServer
 * internal `req` shape — this is the contract consumers code against; do
 * NOT widen it without a major version bump.
 */
export interface AdmissionRequest {
  /** HTTP method (uppercase). */
  method: string;
  /** Request path (with query string). */
  url: string;
  /** Lowercase header map. */
  headers: http.IncomingHttpHeaders;
  /** Fully-buffered request body as a UTF-8 string. Empty for GET/HEAD. */
  body: string;
  /** Underlying Node request handle. Use only when you must reach into
   *  socket-level details (rare). Wrappers should NOT depend on this. */
  raw: http.IncomingMessage;
}

/**
 * Normalized response handed to the consumer's `onRequest` callback.
 *
 * Wrapper shape preserved verbatim from managed-nosql-store's HttpServer
 * internal `res` shape.
 */
export interface AdmissionResponse {
  /** Send a JSON response with the given status + body. */
  json(status: number, body: unknown, headers?: Record<string, string>): void;
  /** Send a text response with the given status + body. */
  text(status: number, body: string, headers?: Record<string, string>): void;
  /** Send a raw response. */
  raw(status: number, body: string | Buffer, headers?: Record<string, string>): void;
  /** True iff `writeHead` has been called. */
  readonly headersSent: boolean;
  /** Underlying Node response handle. Use sparingly. */
  readonly nodeRes: http.ServerResponse;
}

/** Result of a body-read attempt. */
export type ReadBodyResult =
  | { kind: 'ok'; body: string }
  | { kind: 'too-large'; received: number; limit: number }
  | { kind: 'timeout' }
  | { kind: 'aborted' };

/** Outcome shape for the optional errorMapper hook. */
export interface ErrorMapping {
  status: number;
  body: unknown;
}

/**
 * Base class for transport-level rejections that AdmissionHttpServer fires
 * BEFORE handler invocation: body-cap exceeded, read timeout, admission
 * throttle. Caller-supplied `errorMapper` can `instanceof` narrow on the
 * concrete subclasses to shape per-kind envelopes.
 *
 * Distinguishes transport rejections from handler errors (which arrive at
 * `errorMapper` as plain `Error` from inside `onRequest`).
 */
export abstract class AdmissionRejectionError extends Error {
  abstract readonly kind: 'body-too-large' | 'read-timeout' | 'throttled';
}

/**
 * Body-cap exceeded — declared `Content-Length` (pre-admission) or
 * accumulated chunks (post-admission) crossed the configured `maxBytes`.
 * Default upstream envelope: 413 + `{ error: 'PayloadTooLarge', message }`.
 */
export class BodyTooLargeError extends AdmissionRejectionError {
  readonly kind = 'body-too-large' as const;
  constructor(public readonly received: number, public readonly limit: number) {
    super(`Request body too large: ${received} bytes exceeds limit of ${limit} bytes.`);
    this.name = 'BodyTooLargeError';
  }
}

/**
 * Read timeout — request body was not fully received within the
 * configured `readTimeoutMs`. Default upstream envelope: 408 +
 * `{ error: 'RequestTimeout', message }`.
 */
export class ReadTimeoutError extends AdmissionRejectionError {
  readonly kind = 'read-timeout' as const;
  constructor(public readonly timeoutMs: number) {
    super(`Request body was not fully received within ${timeoutMs}ms.`);
    this.name = 'ReadTimeoutError';
  }
}

/**
 * Admission throttle — server is at capacity. Default upstream envelope:
 * 429 + `{ error: 'Throttled', message }` with `Retry-After: 1`.
 */
export class ThrottledError extends AdmissionRejectionError {
  readonly kind = 'throttled' as const;
  constructor() {
    super('Server is at capacity; please retry.');
    this.name = 'ThrottledError';
  }
}

/** Constructor-shape config for {@link AdmissionHttpServer}. */
export interface AdmissionHttpServerConfig {
  port: number;
  hostname?: string;
  backpressure?: BackpressureConfig;
  bodyLimits?: BodyLimitsConfig;
  /** Application handler invoked once per admitted request. */
  onRequest: (req: AdmissionRequest, res: AdmissionResponse) => void | Promise<void>;
  /** Optional best-effort error sink for unhandled handler errors. */
  onError?: (err: Error, req?: AdmissionRequest) => void;
  /**
   * Map an unhandled error into an HTTP response. Default for handler
   * errors: 500 + generic body. Defaults for transport rejections: see
   * each class (413/408/429 + upstream envelope).
   *
   * **Scope:** fires for errors thrown from inside the `onRequest`
   * handler AND for transport-level rejections (body-too-large,
   * read-timeout, admission throttle). Callers can `instanceof`
   * narrow on {@link AdmissionRejectionError} (and its concrete
   * {@link BodyTooLargeError} / {@link ReadTimeoutError} /
   * {@link ThrottledError} subclasses) to distinguish; plain `Error`
   * means a handler-thrown error.
   *
   * Returning `undefined` (or a malformed mapping) falls back to the
   * default envelope for that error kind — back-compat with consumers
   * who never set `errorMapper`.
   *
   * **Note on `req.body`:** transport rejections fire before the
   * handler runs, so `req.body` is empty for those calls. The other
   * fields (`method`, `url`, `headers`, `raw`) are populated.
   */
  errorMapper?: (err: Error, req: AdmissionRequest) => ErrorMapping;
  /** Optional metrics registry. Counters surfaced: accepted, throttled, bodyRejections, readTimeouts. */
  metrics?: MetricsRegistry;
}

// ─── Internal helpers ────────────────────────────────────────────────────────

/** Parse a Content-Length header value; returns null when absent/invalid. */
function parseContentLength(header: string | string[] | undefined): number | null {
  if (header === undefined) return null;
  const raw = Array.isArray(header) ? header[0] : header;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Internal slot sentinel for the BackpressureController bookkeeping queue. */
const SLOT: symbol = Symbol('admission-slot');
/** Bookkeeping key under which we enqueue admission slots in the controller. */
const SLOT_KEY = 'requests';

/**
 * Read the full request body subject to a byte cap and a wall-clock timeout.
 *
 * On `too-large`: stops accumulating chunks (does NOT destroy the socket
 * here — caller writes 413 first, then closes via `Connection: close`).
 * On `timeout`: caller writes 408 then destroys the socket.
 */
function readBoundedBody(
  req: http.IncomingMessage,
  maxBytes: number,
  readTimeoutMs: number,
): Promise<ReadBodyResult> {
  return new Promise<ReadBodyResult>(resolve => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;

    const finalize = (result: ReadBodyResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      resolve(result);
    };

    const timeout = setTimeout(() => {
      finalize({ kind: 'timeout' });
    }, readTimeoutMs);
    if (typeof timeout.unref === 'function') timeout.unref();

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      received += buf.length;
      if (received > maxBytes) {
        chunks.length = 0;
        finalize({ kind: 'too-large', received, limit: maxBytes });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      finalize({ kind: 'ok', body: Buffer.concat(chunks).toString('utf8') });
    };

    const onError = (): void => {
      finalize({ kind: 'aborted' });
    };

    const onAborted = (): void => {
      finalize({ kind: 'aborted' });
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

/** Build the AdmissionResponse wrapper around a Node ServerResponse. */
function makeResponse(nodeRes: http.ServerResponse): AdmissionResponse {
  return {
    json(status, body, headers = {}) {
      if (nodeRes.headersSent) return;
      nodeRes.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      nodeRes.end(JSON.stringify(body));
    },
    text(status, body, headers = {}) {
      if (nodeRes.headersSent) return;
      nodeRes.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
      nodeRes.end(body);
    },
    raw(status, body, headers = {}) {
      if (nodeRes.headersSent) return;
      nodeRes.writeHead(status, headers);
      nodeRes.end(body);
    },
    get headersSent() { return nodeRes.headersSent; },
    get nodeRes() { return nodeRes; },
  };
}

// ─── Server ──────────────────────────────────────────────────────────────────

/**
 * HTTP server with built-in admission control, body-size enforcement, and
 * slow-loris read-timeout. See module docstring for design notes.
 *
 * Lifecycle: `start()` to bind, `stop()` to close. Both are idempotent
 * within reason (calling stop twice rejects on the second close).
 *
 * Counter names (when `metrics` is provided):
 *   - `accepted`         : count of requests admitted to the handler
 *   - `throttled`        : count of requests rejected by admission control
 *   - `bodyRejections`   : count of requests rejected for body-too-large
 *                          (declared OR streaming overflow)
 *   - `readTimeouts`     : count of requests that hit the read-timeout
 */
export class AdmissionHttpServer {
  private readonly server: http.Server;
  private readonly cfg: AdmissionHttpServerConfig;
  private readonly maxBytes: number;
  private readonly readTimeoutMs: number;
  private readonly admissionEnabled: boolean;
  private readonly maxInFlight: number;
  private readonly controller: BackpressureController<symbol> | null;
  private inFlight = 0;

  // Metric handles (lazy — only populated when cfg.metrics is provided).
  private readonly mAccepted: { inc: (n?: number) => void };
  private readonly mThrottled: { inc: (n?: number) => void };
  private readonly mBodyRejections: { inc: (n?: number) => void };
  private readonly mReadTimeouts: { inc: (n?: number) => void };

  constructor(cfg: AdmissionHttpServerConfig) {
    this.cfg = cfg;
    this.maxBytes = cfg.bodyLimits?.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.readTimeoutMs = cfg.bodyLimits?.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;

    const bp = cfg.backpressure ?? {};
    this.admissionEnabled = bp.enabled !== false;
    this.maxInFlight = bp.maxInFlight ?? DEFAULT_MAX_INFLIGHT;

    if (this.admissionEnabled) {
      const controllerCfg: ControllerBackpressureConfig<symbol> = {
        maxQueueSize: bp.maxQueueSize ?? this.maxInFlight,
        strategy: 'reject',
      };
      // We deliberately do NOT pass cfg.metrics into the controller — we
      // surface our own metric names (accepted/throttled/...) and don't
      // want the controller's bp.* counters to clutter the consumer's
      // namespace.
      this.controller = new BackpressureController<symbol>(
        async () => { /* no-op: we drain via release() */ },
        controllerCfg,
      );
    } else {
      this.controller = null;
    }

    // Wire metric handles.
    if (cfg.metrics) {
      this.mAccepted = cfg.metrics.counter('accepted');
      this.mThrottled = cfg.metrics.counter('throttled');
      this.mBodyRejections = cfg.metrics.counter('bodyRejections');
      this.mReadTimeouts = cfg.metrics.counter('readTimeouts');
    } else {
      const noop = { inc: (_n?: number) => { /* no-op */ } };
      this.mAccepted = noop;
      this.mThrottled = noop;
      this.mBodyRejections = noop;
      this.mReadTimeouts = noop;
    }

    this.server = http.createServer((req, res) => this.dispatch(req, res));
  }

  /** Begin listening. Resolves once the server is bound. */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.cfg.port, this.cfg.hostname ?? '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
  }

  /** Close the listening socket. */
  stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close(err => err ? reject(err) : resolve());
    });
  }

  /**
   * Address the server is bound to. Returns null before `start()` resolves
   * or after `stop()`. Useful for tests that bind to port 0.
   */
  address(): { port: number; hostname: string } | null {
    const a = this.server.address();
    if (!a || typeof a === 'string') return null;
    return { port: a.port, hostname: a.address };
  }

  /** Current in-flight request count (admission-tracked). */
  inFlightCount(): number { return this.inFlight; }

  /** Underlying Node server. Exposed for advanced use (HTTPS upgrade, etc.). */
  get nodeServer(): http.Server { return this.server; }

  // ─── Internals ─────────────────────────────────────────────────────────────

  private async dispatch(nodeReq: http.IncomingMessage, nodeRes: http.ServerResponse): Promise<void> {
    // ─── 1. Body-size pre-check on declared Content-Length ─────────────────
    //
    // CRITICAL: this runs BEFORE admission control. Otherwise an oversized
    // request burns an admission slot just to be rejected after the body is
    // (partially) read. There's a passing test for this in the seed suite.
    const declaredLen = parseContentLength(nodeReq.headers['content-length']);
    if (declaredLen !== null && declaredLen > this.maxBytes) {
      this.mBodyRejections.inc();
      const err = new BodyTooLargeError(declaredLen, this.maxBytes);
      const mapping = this.mapTransportRejection(nodeReq, err, {
        status: 413,
        body: { error: 'PayloadTooLarge', message: err.message },
      });
      nodeRes.writeHead(mapping.status, {
        'Content-Type': 'application/json',
        'Connection': 'close',
      });
      nodeRes.end(JSON.stringify(mapping.body));
      // Drain the incoming body so the kernel buffer doesn't fill.
      nodeReq.on('data', () => { /* drain */ });
      nodeReq.on('error', () => { /* swallow */ });
      return;
    }

    // ─── 2. Admission control ───────────────────────────────────────────────
    if (!this.tryAcquire()) {
      this.mThrottled.inc();
      const err = new ThrottledError();
      const mapping = this.mapTransportRejection(nodeReq, err, {
        status: 429,
        body: { error: 'Throttled', message: err.message },
      });
      nodeRes.writeHead(mapping.status, {
        'Content-Type': 'application/json',
        'Retry-After': '1',
      });
      nodeRes.end(JSON.stringify(mapping.body));
      // Drain incoming body so the socket can be reused.
      nodeReq.resume();
      return;
    }

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.release();
    };
    nodeRes.on('close', release);

    // ─── 3. Bounded body read (handles streaming overflow + slow-loris) ────
    let result: ReadBodyResult;
    try {
      result = await readBoundedBody(nodeReq, this.maxBytes, this.readTimeoutMs);
    } catch {
      release();
      return;
    }

    if (result.kind === 'too-large') {
      this.mBodyRejections.inc();
      release();
      if (!nodeRes.headersSent) {
        const err = new BodyTooLargeError(result.received, result.limit);
        const mapping = this.mapTransportRejection(nodeReq, err, {
          status: 413,
          body: { error: 'PayloadTooLarge', message: err.message },
        });
        nodeRes.writeHead(mapping.status, {
          'Content-Type': 'application/json',
          'Connection': 'close',
        });
        nodeRes.end(JSON.stringify(mapping.body));
      }
      return;
    }

    if (result.kind === 'timeout') {
      this.mReadTimeouts.inc();
      release();
      if (!nodeRes.headersSent) {
        const err = new ReadTimeoutError(this.readTimeoutMs);
        const mapping = this.mapTransportRejection(nodeReq, err, {
          status: 408,
          body: { error: 'RequestTimeout', message: err.message },
        });
        nodeRes.writeHead(mapping.status, {
          'Content-Type': 'application/json',
          'Connection': 'close',
        });
        nodeRes.end(JSON.stringify(mapping.body));
      }
      // Force the socket closed so a slow-drip client can't continue dripping.
      nodeReq.socket?.destroy();
      return;
    }

    if (result.kind === 'aborted') {
      release();
      return;
    }

    // ─── 4. Build wrappers + invoke handler ─────────────────────────────────
    this.mAccepted.inc();

    const req: AdmissionRequest = {
      method: (nodeReq.method ?? 'GET').toUpperCase(),
      url: nodeReq.url ?? '/',
      headers: nodeReq.headers,
      body: result.body,
      raw: nodeReq,
    };
    const res = makeResponse(nodeRes);

    try {
      await this.cfg.onRequest(req, res);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      try { this.cfg.onError?.(e, req); } catch { /* swallow */ }

      if (!res.headersSent) {
        const fallback: ErrorMapping = {
          status: 500,
          body: { error: 'InternalServerError', message: 'Unhandled error.' },
        };
        const mapping = this.cfg.errorMapper
          ? safeMap(this.cfg.errorMapper, e, req, fallback)
          : fallback;
        res.json(mapping.status, mapping.body);
      }
    } finally {
      release();
    }
  }

  /**
   * Attempt to admit a new request. Returns true when admitted (caller
   * MUST eventually call `release()`). Returns false when overloaded.
   */
  private tryAcquire(): boolean {
    if (!this.admissionEnabled || !this.controller) {
      this.inFlight++;
      return true;
    }

    if (this.inFlight >= this.maxInFlight) {
      // Hard semaphore ceiling — record reject for stats parity.
      this.controller.enqueue(SLOT_KEY, SLOT);
      return false;
    }

    const result = this.controller.enqueue(SLOT_KEY, SLOT);
    if (!result.accepted) {
      return false;
    }

    this.inFlight++;
    return true;
  }

  /**
   * Run a transport rejection through the configured `errorMapper` (if
   * any), falling back to the upstream default envelope. The mapper
   * receives the rejection error + an AdmissionRequest with `body: ''`
   * (transport rejections fire before the body is read).
   */
  private mapTransportRejection(
    nodeReq: http.IncomingMessage,
    err: AdmissionRejectionError,
    fallback: ErrorMapping,
  ): ErrorMapping {
    if (!this.cfg.errorMapper) return fallback;
    const req = buildPreAdmissionRequest(nodeReq);
    return safeMap(this.cfg.errorMapper, err, req, fallback);
  }

  /** Release a previously acquired slot. Safe to call once per acquire. */
  private release(): void {
    if (!this.admissionEnabled) {
      this.inFlight = Math.max(0, this.inFlight - 1);
      return;
    }
    this.inFlight = Math.max(0, this.inFlight - 1);
    // Drain one slot from the controller's bookkeeping queue using the
    // public release() primitive. (Pre-v0.14 we reached into queues via
    // `as unknown as`; the public API now closes that gap.)
    this.controller?.release(SLOT_KEY);
  }
}

/**
 * Defensive wrapper for user-supplied errorMapper. Returns `fallback`
 * when the mapper throws or returns a malformed mapping, so callers
 * always get a usable response shape.
 */
function safeMap(
  mapper: (err: Error, req: AdmissionRequest) => ErrorMapping,
  err: Error,
  req: AdmissionRequest,
  fallback: ErrorMapping,
): ErrorMapping {
  try {
    const m = mapper(err, req);
    if (m && typeof m.status === 'number') return m;
    return fallback;
  } catch {
    return fallback;
  }
}

/**
 * Build the AdmissionRequest passed to errorMapper when a transport
 * rejection fires before the handler runs. `body` is empty by contract
 * because the body wasn't (or couldn't be) read.
 */
function buildPreAdmissionRequest(nodeReq: http.IncomingMessage): AdmissionRequest {
  return {
    method: (nodeReq.method ?? 'GET').toUpperCase(),
    url: nodeReq.url ?? '/',
    headers: nodeReq.headers,
    body: '',
    raw: nodeReq,
  };
}
