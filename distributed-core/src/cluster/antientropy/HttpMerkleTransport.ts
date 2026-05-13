/**
 * Reference HTTP/JSON implementation of {@link MerkleTransport}. Mirrors the
 * conventions of {@link import('../../routing/HttpForwardingTransport')}:
 * pluggable `fetchImpl`, optional headers, optional per-call timeout.
 *
 * Wire protocol (server side ships in {@link HttpMerkleServer}):
 *   POST {peerEndpoint}/antientropy/subtree
 *     body: { range: KeyRange<K> }       → 200 MerkleSubtree<K>
 *   POST {peerEndpoint}/antientropy/values
 *     body: { keys: K[] }                → 200 KVEntry<K, V>[]
 *
 * Endpoints are internal — gate them behind mTLS or a shared bearer token at
 * the consumer's HTTP layer; pass auth via `headers` if the server requires it.
 */

import { CoreError } from '../../common/errors';
import type { KVEntry } from '../../persistence/kv/KVStore';
import type { KeyRange, NodeId } from '../partition';
import type { MerkleTransport } from './MerkleTransport';
import type { MerkleSubtree } from './types';

export class MerkleTransportError extends CoreError {
  constructor(
    public readonly replica: NodeId,
    public readonly op: 'subtree' | 'values',
    message: string,
    public readonly status?: number,
  ) {
    super('merkle-transport', message);
    this.name = 'MerkleTransportError';
  }
}

export class MerkleTransportTimeoutError extends CoreError {
  constructor(
    public readonly replica: NodeId,
    public readonly op: 'subtree' | 'values',
    public readonly ms: number,
  ) {
    super('merkle-transport-timeout', `Merkle ${op} call to ${replica} timed out after ${ms}ms`);
    this.name = 'MerkleTransportTimeoutError';
  }
}

/**
 * Mapping from {@link NodeId} to the peer's base URL (no trailing slash).
 * Accepts either a Map or a plain object for ergonomics.
 */
export type PeerEndpoints = ReadonlyMap<NodeId, string> | Readonly<Record<NodeId, string>>;

export interface HttpMerkleTransportConfig {
  /** Per-replica base URLs. Endpoints are appended (`/antientropy/subtree` etc). */
  peerEndpoints: PeerEndpoints;
  /** Defaults to global `fetch`. Override for tests / instrumentation. */
  fetchImpl?: typeof fetch;
  /** Headers attached to every request (e.g., `Authorization: Bearer ...`). */
  headers?: Record<string, string>;
  /** Per-call timeout. Omit for no timeout. */
  timeoutMs?: number;
  /**
   * Subpath for the subtree endpoint, relative to the peer base URL.
   * Default `/antientropy/subtree`.
   */
  subtreePath?: string;
  /**
   * Subpath for the values endpoint, relative to the peer base URL.
   * Default `/antientropy/values`.
   */
  valuesPath?: string;
}

const DEFAULT_SUBTREE_PATH = '/antientropy/subtree';
const DEFAULT_VALUES_PATH = '/antientropy/values';

export class HttpMerkleTransport<K, V> implements MerkleTransport<K, V> {
  private readonly peers: ReadonlyMap<NodeId, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number | undefined;
  private readonly subtreePath: string;
  private readonly valuesPath: string;

  constructor(config: HttpMerkleTransportConfig) {
    this.peers = HttpMerkleTransport.normalizePeers(config.peerEndpoints);
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.headers = { 'Content-Type': 'application/json', ...(config.headers ?? {}) };
    this.timeoutMs = config.timeoutMs;
    this.subtreePath = config.subtreePath ?? DEFAULT_SUBTREE_PATH;
    this.valuesPath = config.valuesPath ?? DEFAULT_VALUES_PATH;
  }

  async fetchSubtree(replica: NodeId, range: KeyRange<K>): Promise<MerkleSubtree<K>> {
    return this.call<MerkleSubtree<K>>(replica, 'subtree', this.subtreePath, { range });
  }

  async fetchValues(
    replica: NodeId,
    keys: readonly K[],
  ): Promise<readonly KVEntry<K, V>[]> {
    return this.call<KVEntry<K, V>[]>(replica, 'values', this.valuesPath, { keys });
  }

  private async call<R>(
    replica: NodeId,
    op: 'subtree' | 'values',
    path: string,
    payload: unknown,
  ): Promise<R> {
    const base = this.peers.get(replica);
    if (base === undefined) {
      throw new MerkleTransportError(replica, op, `Unknown replica ${replica} (no endpoint configured)`);
    }
    const url = `${base}${path}`;
    const controller = this.timeoutMs !== undefined ? new AbortController() : undefined;
    const timer = controller && this.timeoutMs !== undefined
      ? setTimeout(() => controller.abort(), this.timeoutMs)
      : undefined;
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(payload),
        signal: controller?.signal,
      });
      if (!res.ok) {
        throw new MerkleTransportError(
          replica,
          op,
          `Merkle ${op} call to ${replica} failed: HTTP ${res.status}`,
          res.status,
        );
      }
      return (await res.json()) as R;
    } catch (err: unknown) {
      if (err instanceof MerkleTransportError) throw err;
      if ((err as { name?: string } | undefined)?.name === 'AbortError' && this.timeoutMs !== undefined) {
        throw new MerkleTransportTimeoutError(replica, op, this.timeoutMs);
      }
      throw new MerkleTransportError(replica, op, `Merkle ${op} call to ${replica} failed: ${String(err)}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private static normalizePeers(peers: PeerEndpoints): ReadonlyMap<NodeId, string> {
    if (peers instanceof Map) {
      return new Map(peers);
    }
    return new Map(Object.entries(peers as Record<NodeId, string>));
  }
}
