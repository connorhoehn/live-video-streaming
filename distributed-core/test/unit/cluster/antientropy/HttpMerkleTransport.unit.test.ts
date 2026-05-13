import {
  HttpMerkleTransport,
  MerkleTransportError,
  MerkleTransportTimeoutError,
} from '../../../../src/cluster/antientropy/HttpMerkleTransport';
import type { MerkleSubtree } from '../../../../src/cluster/antientropy/types';

const fullRange = { lo: null, hi: null };

function makeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    return handler(url, init ?? {});
  }) as unknown as typeof fetch;
}

describe('HttpMerkleTransport', () => {
  it('POSTs the configured paths with JSON body and returns parsed responses', async () => {
    const seen: { url: string; body: unknown }[] = [];
    const fakeSubtree: MerkleSubtree<string> = {
      range: fullRange,
      hash: 'abc',
      children: [],
    };
    const fakeFetch = makeFetch((url, init) => {
      seen.push({ url, body: init.body ? JSON.parse(init.body as string) : null });
      if (url.endsWith('/antientropy/subtree')) {
        return new Response(JSON.stringify(fakeSubtree), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/antientropy/values')) {
        return new Response(JSON.stringify([{ key: 'k', value: 'v' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const transport = new HttpMerkleTransport<string, string>({
      peerEndpoints: { peer: 'http://peer.test' },
      fetchImpl: fakeFetch,
      headers: { 'X-Trace': 'unit' },
    });

    const subtree = await transport.fetchSubtree('peer', fullRange);
    expect(subtree).toEqual(fakeSubtree);

    const values = await transport.fetchValues('peer', ['k']);
    expect(values).toEqual([{ key: 'k', value: 'v' }]);

    expect(seen).toHaveLength(2);
    expect(seen[0]?.url).toBe('http://peer.test/antientropy/subtree');
    expect(seen[0]?.body).toEqual({ range: fullRange });
    expect(seen[1]?.url).toBe('http://peer.test/antientropy/values');
    expect(seen[1]?.body).toEqual({ keys: ['k'] });
  });

  it('throws MerkleTransportError on non-2xx responses with the status code', async () => {
    const fakeFetch = makeFetch(() => new Response('boom', { status: 503 }));
    const transport = new HttpMerkleTransport<string, string>({
      peerEndpoints: new Map([['peer', 'http://peer.test']]),
      fetchImpl: fakeFetch,
    });
    await expect(transport.fetchSubtree('peer', fullRange)).rejects.toMatchObject({
      name: 'MerkleTransportError',
      replica: 'peer',
      op: 'subtree',
      status: 503,
    });
  });

  it('throws MerkleTransportError when the replica is unknown', async () => {
    const fakeFetch = makeFetch(() => new Response('{}', { status: 200 }));
    const transport = new HttpMerkleTransport<string, string>({
      peerEndpoints: { peerA: 'http://a.test' },
      fetchImpl: fakeFetch,
    });
    await expect(transport.fetchValues('peerB', ['k'])).rejects.toBeInstanceOf(
      MerkleTransportError,
    );
  });

  it('honors timeoutMs and surfaces MerkleTransportTimeoutError on AbortError', async () => {
    const fakeFetch = makeFetch(async (_url, init) => {
      // Simulate a hanging server: wait until aborted, then throw the
      // AbortError that real `fetch` raises.
      return new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (signal?.aborted) {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          return;
        }
        signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    });
    const transport = new HttpMerkleTransport<string, string>({
      peerEndpoints: { peer: 'http://peer.test' },
      fetchImpl: fakeFetch,
      timeoutMs: 5,
    });
    await expect(transport.fetchSubtree('peer', fullRange)).rejects.toBeInstanceOf(
      MerkleTransportTimeoutError,
    );
  });

  it('respects custom subtreePath and valuesPath', async () => {
    const seen: string[] = [];
    const fakeFetch = makeFetch((url) => {
      seen.push(url);
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const transport = new HttpMerkleTransport<string, string>({
      peerEndpoints: { peer: 'http://peer.test' },
      fetchImpl: fakeFetch,
      subtreePath: '/_int/ae/sub',
      valuesPath: '/_int/ae/val',
    });
    await transport.fetchValues('peer', []);
    expect(seen).toEqual(['http://peer.test/_int/ae/val']);
  });
});
