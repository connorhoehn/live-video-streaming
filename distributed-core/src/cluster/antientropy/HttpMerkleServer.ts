/**
 * Server-side companion to {@link HttpMerkleTransport}. Exposes two
 * operations on a node's local store so peer replicas can reconcile via
 * {@link MerkleSyncer}.
 *
 * Two integration shapes:
 *
 *   - **Direct** — call {@link handleSubtree} / {@link handleValues}
 *     from your own HTTP framework (Express, Fastify, raw http, etc).
 *   - **Listener** — pass {@link requestListener} to `http.createServer()`
 *     to spin up a standalone server. Useful for tests and small sidecars.
 *
 * Wire format mirrors {@link HttpMerkleTransport}:
 *   POST {subtreePath}  body: { range }  → 200 MerkleSubtree<K>
 *   POST {valuesPath}   body: { keys }   → 200 KVEntry<K, V>[]
 *
 * The server intentionally does not implement auth — gate the endpoints
 * with mTLS, a reverse proxy, or middleware in your own HTTP layer.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import type { KVEntry, KVStore } from '../../persistence/kv/KVStore';
import type { KeyRange } from '../partition';
import { MerkleTree } from './MerkleTree';
import type { MerkleSubtree } from './types';

const DEFAULT_SUBTREE_PATH = '/antientropy/subtree';
const DEFAULT_VALUES_PATH = '/antientropy/values';
const DEFAULT_MAX_BODY_BYTES = 1 * 1024 * 1024; // 1 MiB
const DEFAULT_READ_TIMEOUT_MS = 30_000; // 30 s
const DEFAULT_LEAF_SIZE = 256;
const DEFAULT_MAX_DEPTH = 16;

export interface HttpMerkleServerConfig<K, V> {
  /** Local store to serve range queries against. */
  localStore: KVStore<K, V>;
  /** Comparator for the partition's key type. */
  compare: (a: K, b: K) => number;
  /** Merkle tree leaf granularity (default 256). */
  leafSize?: number;
  /** Merkle tree depth bound (default 16). */
  maxDepth?: number;
  /**
   * Subpath the listener answers for subtree requests (default `/antientropy/subtree`).
   */
  subtreePath?: string;
  /**
   * Subpath the listener answers for values requests (default `/antientropy/values`).
   */
  valuesPath?: string;
  /**
   * Max accepted request body, in bytes (default 1 MiB). Bodies above this
   * are rejected with HTTP 413.
   */
  maxBodyBytes?: number;
  /**
   * Max time to wait for the request body to fully arrive, in ms (default 30s).
   * If the body hasn't completed in this window the socket is destroyed and the
   * request is rejected with HTTP 408. Defends against slow-loris attacks that
   * hold connections open without ever reaching the body-cap threshold.
   */
  readTimeoutMs?: number;
}

export class HttpMerkleServer<K, V> {
  private readonly opts: Required<
    Omit<HttpMerkleServerConfig<K, V>, 'localStore' | 'compare'>
  > & {
    localStore: KVStore<K, V>;
    compare: (a: K, b: K) => number;
  };

  constructor(config: HttpMerkleServerConfig<K, V>) {
    this.opts = {
      localStore: config.localStore,
      compare: config.compare,
      leafSize: config.leafSize ?? DEFAULT_LEAF_SIZE,
      maxDepth: config.maxDepth ?? DEFAULT_MAX_DEPTH,
      subtreePath: config.subtreePath ?? DEFAULT_SUBTREE_PATH,
      valuesPath: config.valuesPath ?? DEFAULT_VALUES_PATH,
      maxBodyBytes: config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
      readTimeoutMs: config.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS,
    };
  }

  /** Build a Merkle subtree of the local store over the given range. */
  async handleSubtree(range: KeyRange<K>): Promise<MerkleSubtree<K>> {
    return MerkleTree.build<K, V>({
      store: this.opts.localStore,
      range,
      leafSize: this.opts.leafSize,
      maxDepth: this.opts.maxDepth,
      compare: this.opts.compare,
    });
  }

  /**
   * Look up the requested keys in the local store. Missing keys are omitted
   * (the syncer treats absence as "remote does not have this key").
   */
  async handleValues(keys: readonly K[]): Promise<KVEntry<K, V>[]> {
    const out: KVEntry<K, V>[] = [];
    for (const key of keys) {
      const value = await this.opts.localStore.get(key);
      if (value !== undefined) out.push({ key, value });
    }
    return out;
  }

  /**
   * Returns a Node `http.RequestListener`. Routes:
   *   POST {subtreePath} → handleSubtree
   *   POST {valuesPath}  → handleValues
   * Anything else returns 404. Method-mismatch returns 405.
   */
  requestListener(): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      void this.dispatch(req, res);
    };
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '';
    const path = url.split('?')[0];
    if (path !== this.opts.subtreePath && path !== this.opts.valuesPath) {
      this.respond(res, 404, { error: 'not found' });
      return;
    }
    if (req.method !== 'POST') {
      this.respond(res, 405, { error: 'method not allowed' });
      return;
    }
    let body: string;
    try {
      body = await this.readBody(req);
    } catch (err: unknown) {
      const status = (err as { status?: number } | undefined)?.status ?? 400;
      this.respond(res, status, { error: String((err as Error)?.message ?? err) });
      return;
    }
    let parsed: unknown;
    try {
      parsed = body.length === 0 ? {} : JSON.parse(body);
    } catch {
      this.respond(res, 400, { error: 'invalid JSON body' });
      return;
    }
    try {
      if (path === this.opts.subtreePath) {
        const range = (parsed as { range?: KeyRange<K> }).range;
        if (range === undefined || range === null) {
          this.respond(res, 400, { error: 'missing `range` field' });
          return;
        }
        const tree = await this.handleSubtree(range);
        this.respond(res, 200, tree);
        return;
      }
      // valuesPath
      const keys = (parsed as { keys?: readonly K[] }).keys;
      if (!Array.isArray(keys)) {
        this.respond(res, 400, { error: 'missing `keys` array' });
        return;
      }
      const entries = await this.handleValues(keys);
      this.respond(res, 200, entries);
    } catch (err: unknown) {
      this.respond(res, 500, { error: String((err as Error)?.message ?? err) });
    }
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let overflowed = false;
      let timedOut = false;
      const max = this.opts.maxBodyBytes;

      const timer = setTimeout(() => {
        timedOut = true;
        // Destroy the socket so a slow-loris client doesn't keep the
        // connection open indefinitely; the 'end' handler may not fire.
        req.destroy();
        reject(Object.assign(new Error('request body read timeout'), { status: 408 }));
      }, this.opts.readTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const settle = (fn: () => void): void => {
        if (timedOut) return;
        clearTimeout(timer);
        fn();
      };

      req.on('data', (chunk: Buffer) => {
        if (timedOut || overflowed) return; // drain the remaining body silently
        total += chunk.length;
        if (total > max) {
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
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
      });
      req.on('error', (err) => settle(() => reject(err)));
    });
  }

  private respond(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return;
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  }
}
