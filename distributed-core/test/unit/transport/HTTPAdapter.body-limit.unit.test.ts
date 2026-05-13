/**
 * Body-size-limit tests for HTTPAdapter. Closes audit M9 (v0.3.3): unbounded
 * `JSON.parse(body)` is a DoS vector. The adapter must reject oversized
 * inbound bodies with HTTP 413 before parsing.
 */

import * as http from 'http';
import { HTTPAdapter } from '../../../src/transport/adapters/HTTPAdapter';

jest.mock('../../../src/transport/CircuitBreaker');
jest.mock('../../../src/transport/RetryManager');

// Use a unique port per test to dodge TIME_WAIT collisions when tests run
// back-to-back inside the same process.
let nextPort = 19_412;
const nextNode = () => {
  const port = nextPort++;
  return { id: `node-413-${port}`, address: '127.0.0.1', port };
};

interface PostResponse {
  statusCode: number;
  body: string;
}

/**
 * Open-loop POST helper. We don't use `adapter.send()` because it asserts
 * the recipient is alive and we want raw control over Content-Length.
 */
function postBody(
  port: number,
  pathStr: string,
  body: Buffer,
  headers: Record<string, string> = {},
): Promise<PostResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathStr,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length.toString(),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    // Some 413 paths destroy the connection mid-write; treat ECONNRESET as
    // the server-rejection signal rather than a test failure.
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') {
        resolve({ statusCode: 413, body: '' });
      } else {
        reject(err);
      }
    });
    req.write(body);
    req.end();
  });
}

describe('HTTPAdapter body-size limit (audit M9)', () => {
  let adapter: HTTPAdapter;

  afterEach(async () => {
    if (adapter) await adapter.stop();
  });

  it('rejects bodies larger than maxBodyBytes with HTTP 413 (Content-Length path)', async () => {
    const node = nextNode();
    adapter = new HTTPAdapter(node, {
      port: node.port,
      enableLogging: false,
      maxBodyBytes: 1024,
    });
    await adapter.start();

    // 2 KiB body — twice the configured cap.
    const oversized = Buffer.alloc(2048, 0x61); // ASCII 'a'
    const resp = await postBody(node.port, '/gossip/message', oversized);

    expect(resp.statusCode).toBe(413);
  });

  it('accepts bodies under the cap', async () => {
    const node = nextNode();
    adapter = new HTTPAdapter(node, {
      port: node.port,
      enableLogging: false,
      maxBodyBytes: 1024,
    });
    await adapter.start();

    const smallMessage = Buffer.from(JSON.stringify({
      id: 'm1',
      type: 'GOSSIP',
      sender: node,
      timestamp: Date.now(),
      data: { value: 'small' },
    }));
    expect(smallMessage.length).toBeLessThan(1024);

    const resp = await postBody(node.port, '/gossip/message', smallMessage);
    expect(resp.statusCode).toBe(200);
  });

  it('uses 1 MiB default when maxBodyBytes is not configured', async () => {
    const node = nextNode();
    adapter = new HTTPAdapter(node, {
      port: node.port,
      enableLogging: false,
    });
    await adapter.start();

    // 2 MiB — past the default cap.
    const huge = Buffer.alloc(2 * 1024 * 1024, 0x61);
    const resp = await postBody(node.port, '/gossip/message', huge);

    expect(resp.statusCode).toBe(413);
  });
});
