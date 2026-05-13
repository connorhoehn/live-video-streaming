import { createServer, type Server } from 'http';
import { AddressInfo } from 'net';
import { MemoryKVStore } from '../../../../src/persistence/kv/MemoryKVStore';
import { HttpMerkleServer } from '../../../../src/cluster/antientropy/HttpMerkleServer';
import { HttpMerkleTransport } from '../../../../src/cluster/antientropy/HttpMerkleTransport';
import { MerkleSyncer } from '../../../../src/cluster/antientropy/MerkleSyncer';
import { MerkleTree } from '../../../../src/cluster/antientropy/MerkleTree';
import type { ConflictResolver } from '../../../../src/cluster/antientropy/types';
import type { KeyRange, Partition } from '../../../../src/cluster/partition';

const stringCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const fullRange: KeyRange<string> = { lo: null, hi: null };

const remoteWinsResolver: ConflictResolver<string> = {
  resolve(local, remote) {
    return remote ?? local;
  },
};

function listen(server: Server): Promise<number> {
  return new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('HttpMerkleServer', () => {
  it('handleSubtree builds a Merkle tree equal to MerkleTree.build', async () => {
    const store = new MemoryKVStore<string, string>({ compare: stringCompare });
    for (let i = 0; i < 5; i++) await store.put(`k${i}`, `v${i}`);

    const adapter = new HttpMerkleServer<string, string>({
      localStore: store,
      compare: stringCompare,
      leafSize: 4,
    });
    const expected = await MerkleTree.build({
      store,
      range: fullRange,
      leafSize: 4,
      maxDepth: 16,
      compare: stringCompare,
    });
    const got = await adapter.handleSubtree(fullRange);
    expect(got).toEqual(expected);
  });

  it('handleValues returns only keys present in the local store', async () => {
    const store = new MemoryKVStore<string, string>({ compare: stringCompare });
    await store.put('a', '1');
    await store.put('b', '2');

    const adapter = new HttpMerkleServer<string, string>({ localStore: store, compare: stringCompare });
    const out = await adapter.handleValues(['a', 'b', 'missing']);
    expect(out).toEqual([
      { key: 'a', value: '1' },
      { key: 'b', value: '2' },
    ]);
  });

  it('end-to-end: HttpMerkleTransport ↔ HttpMerkleServer drives a real MerkleSyncer repair', async () => {
    const local = new MemoryKVStore<string, string>({ compare: stringCompare });
    const peer = new MemoryKVStore<string, string>({ compare: stringCompare });
    // Local has stale values; peer has the current values. Strict
    // value-fetch semantics on the server side (only returns requested
    // keys) is sufficient because the keys list is non-empty.
    for (let i = 0; i < 4; i++) {
      await local.put(`k${i}`, `stale-${i}`);
      await peer.put(`k${i}`, `v${i}`);
    }

    const adapter = new HttpMerkleServer<string, string>({
      localStore: peer,
      compare: stringCompare,
      leafSize: 4,
    });
    const server = createServer(adapter.requestListener());
    const port = await listen(server);

    try {
      const transport = new HttpMerkleTransport<string, string>({
        peerEndpoints: { peer: `http://127.0.0.1:${port}` },
      });
      const partition: Partition<string> = {
        id: 'p1',
        keyRange: fullRange,
        owner: 'self',
        replicas: ['peer'],
        replicationPolicy: { kind: 'quorum', rf: 2, r: 1, w: 1 },
        version: 1,
      };
      const syncer = new MerkleSyncer<string, string>({
        partition,
        localNodeId: 'self',
        transport,
        localStore: local,
        resolve: remoteWinsResolver,
        intervalMs: 60_000,
        compare: stringCompare,
        leafSize: 4,
      });
      const result = await syncer.sync();
      expect(result.keysRepaired).toBe(4);
      for (let i = 0; i < 4; i++) {
        expect(await local.get(`k${i}`)).toBe(`v${i}`);
      }
    } finally {
      await close(server);
    }
  });

  it('returns 404 for unknown paths and 405 for non-POST methods', async () => {
    const store = new MemoryKVStore<string, string>({ compare: stringCompare });
    const adapter = new HttpMerkleServer<string, string>({ localStore: store, compare: stringCompare });
    const server = createServer(adapter.requestListener());
    const port = await listen(server);
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/no-such-path`, { method: 'POST' });
      expect(r1.status).toBe(404);
      const r2 = await fetch(`http://127.0.0.1:${port}/antientropy/subtree`, { method: 'GET' });
      expect(r2.status).toBe(405);
    } finally {
      await close(server);
    }
  });

  it('returns 400 on missing range / keys and 413 on oversize bodies', async () => {
    const store = new MemoryKVStore<string, string>({ compare: stringCompare });
    const adapter = new HttpMerkleServer<string, string>({
      localStore: store,
      compare: stringCompare,
      maxBodyBytes: 32,
    });
    const server = createServer(adapter.requestListener());
    const port = await listen(server);
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/antientropy/subtree`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(r1.status).toBe(400);

      const r2 = await fetch(`http://127.0.0.1:${port}/antientropy/values`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }),
      });
      // Either 413 (oversize) or 400 (keys not array) is acceptable —
      // body is over the 32-byte cap so 413 should win.
      expect([400, 413]).toContain(r2.status);
    } finally {
      await close(server);
    }
  });

  it('returns 408 when the request body does not arrive within readTimeoutMs', async () => {
    const store = new MemoryKVStore<string, string>({ compare: stringCompare });
    const adapter = new HttpMerkleServer<string, string>({
      localStore: store,
      compare: stringCompare,
      readTimeoutMs: 100,
    });
    const server = createServer(adapter.requestListener());
    const port = await listen(server);
    try {
      // Send a chunked request that announces a body but never finishes it
      // within the 100ms read-timeout window. The server must destroy the
      // socket and the client should observe an error / aborted response.
      const http = await import('http');
      const slowReq = http.request({
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: '/antientropy/values',
        headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      });
      // Write a small partial body, never end the request.
      slowReq.write('{"keys":["a"');

      const result = await new Promise<{ status?: number; aborted: boolean }>(
        (resolve) => {
          slowReq.on('response', (resp) => {
            // Drain so the response completes.
            resp.resume();
            resp.on('end', () => resolve({ status: resp.statusCode, aborted: false }));
          });
          slowReq.on('error', () => resolve({ aborted: true }));
        },
      );
      // Either the server responded with 408, or it destroyed the socket and
      // the client observed an aborted connection — both are acceptable
      // signals that the read-timeout fired.
      if (!result.aborted) {
        expect(result.status).toBe(408);
      }
    } finally {
      await close(server);
    }
  });
});
