import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { HTTPAdapter } from '../../../src/transport/adapters/HTTPAdapter';
import { Message, MessageType } from '../../../src/types';
import type { TlsConfig } from '../../../src/frontdoor/types';

/**
 * TLS / mTLS unit tests for HTTPAdapter.
 *
 * Self-signed certificates are generated once per suite via openssl.
 * All adapters are stopped and temp files cleaned up in afterAll.
 */

let tmpDir: string;
let cert: Buffer;
let key: Buffer;
let ca: Buffer;
// A second set of certs signed by a different CA (for rejection tests)
let untrustedCert: Buffer;
let untrustedKey: Buffer;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-tls-test-'));
  execSync(
    `openssl req -x509 -newkey rsa:2048 ` +
      `-keyout ${tmpDir}/key.pem -out ${tmpDir}/cert.pem ` +
      `-days 1 -nodes -subj '/CN=localhost' ` +
      `-addext 'subjectAltName=DNS:localhost,IP:127.0.0.1'`,
    { stdio: 'pipe' },
  );
  cert = fs.readFileSync(path.join(tmpDir, 'cert.pem'));
  key = fs.readFileSync(path.join(tmpDir, 'key.pem'));
  ca = cert; // self-signed: the cert is its own CA

  // Generate a second self-signed cert (different CA) for untrusted client tests
  execSync(
    `openssl req -x509 -newkey rsa:2048 ` +
      `-keyout ${tmpDir}/untrusted-key.pem -out ${tmpDir}/untrusted-cert.pem ` +
      `-days 1 -nodes -subj '/CN=untrusted' ` +
      `-addext 'subjectAltName=DNS:localhost,IP:127.0.0.1'`,
    { stdio: 'pipe' },
  );
  untrustedCert = fs.readFileSync(path.join(tmpDir, 'untrusted-cert.pem'));
  untrustedKey = fs.readFileSync(path.join(tmpDir, 'untrusted-key.pem'));
});

afterAll(() => {
  if (tmpDir) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

// Use a unique port per test to dodge TIME_WAIT collisions when tests run
// back-to-back inside the same process.
let nextPort = 19_600;
const allocPort = () => nextPort++;

/** Helper: build a TlsConfig using the generated self-signed certs. */
function makeTlsConfig(overrides?: Partial<TlsConfig>): TlsConfig {
  return {
    cert,
    key,
    ca,
    rejectUnauthorized: true,
    ...overrides,
  };
}

function makeMessage(sender: { id: string; address: string; port: number }): Message {
  return {
    id: `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    type: MessageType.PING,
    data: { hello: 'world' },
    sender,
    timestamp: Date.now(),
  };
}

describe('HTTPAdapter TLS', () => {
  const adapters: HTTPAdapter[] = [];

  beforeEach(() => {
    jest.useFakeTimers();
  });

  /** Create an adapter and track it for cleanup. */
  function createAdapter(
    id: string,
    opts: {
      port: number;
      tlsOptions?: TlsConfig;
      useHttps?: boolean;
    },
  ): HTTPAdapter {
    const nodeId = { id, address: '127.0.0.1', port: opts.port };
    const adapter = new HTTPAdapter(nodeId, {
      port: opts.port,
      host: '127.0.0.1',
      enableLogging: false,
      tlsOptions: opts.tlsOptions,
      ...(opts.useHttps !== undefined ? { useHttps: opts.useHttps } : {}),
    });
    adapters.push(adapter);
    return adapter;
  }

  afterEach(async () => {
    jest.useRealTimers();
    for (const a of adapters) {
      try {
        if (a.getStats().isStarted) await a.stop();
      } catch { /* ignore */ }
    }
    adapters.length = 0;
  }, 15000);

  // -----------------------------------------------------------------------
  // 1. Server creates HTTPS when tlsOptions provided
  // -----------------------------------------------------------------------

  it('starts with HTTPS server when tlsOptions provided', async () => {
    const port = allocPort();
    const adapter = createAdapter('tls-server', {
      port,
      tlsOptions: makeTlsConfig(),
    });
    await adapter.start();
    const stats = adapter.getStats();
    expect(stats.isStarted).toBe(true);
    expect(stats.secure).toBe(true);
    expect(stats.port).toBe(port);
  });

  it('starts with plain HTTP server when no tlsOptions', async () => {
    const port = allocPort();
    const adapter = createAdapter('plain-server', { port });
    await adapter.start();
    const stats = adapter.getStats();
    expect(stats.isStarted).toBe(true);
    expect(stats.secure).toBe(false);
    expect(stats.port).toBe(port);
  });

  // -----------------------------------------------------------------------
  // 2. Client agent gets cert credentials (verified via successful send)
  // -----------------------------------------------------------------------

  it('client agent includes TLS credentials when sending to TLS server', async () => {
    const serverPort = allocPort();
    const clientPort = allocPort();
    const tlsConfig = makeTlsConfig();

    const serverAdapter = createAdapter('tls-agent-server', { port: serverPort, tlsOptions: tlsConfig });
    await serverAdapter.start();

    const clientAdapter = createAdapter('tls-agent-client', { port: clientPort, tlsOptions: tlsConfig });
    await clientAdapter.start();

    const received: Message[] = [];
    serverAdapter.onMessage((msg) => received.push(msg));

    const targetNode = { id: 'tls-agent-server', address: '127.0.0.1', port: serverPort };
    const msg = makeMessage(clientAdapter.getLocalNodeInfo());
    await clientAdapter.send(msg, targetNode);

    // Allow time for delivery
    await jest.advanceTimersByTimeAsync(500);

    expect(received.length).toBe(1);
    expect(received[0].data).toEqual({ hello: 'world' });
  }, 10000);

  // -----------------------------------------------------------------------
  // 3. Two TLS-enabled adapters can exchange messages
  // -----------------------------------------------------------------------

  it('two TLS-enabled adapters can exchange messages', async () => {
    const serverPort = allocPort();
    const clientPort = allocPort();
    const tlsConfig = makeTlsConfig();

    const serverAdapter = createAdapter('tls-msg-server', { port: serverPort, tlsOptions: tlsConfig });
    await serverAdapter.start();

    const clientAdapter = createAdapter('tls-msg-client', { port: clientPort, tlsOptions: tlsConfig });
    await clientAdapter.start();

    const received: Message[] = [];
    serverAdapter.onMessage((msg) => received.push(msg));

    const targetNode = { id: 'tls-msg-server', address: '127.0.0.1', port: serverPort };
    const msg = makeMessage(clientAdapter.getLocalNodeInfo());
    await clientAdapter.send(msg, targetNode);

    await jest.advanceTimersByTimeAsync(500);

    expect(received.length).toBe(1);
    expect(received[0].id).toBe(msg.id);
  }, 10000);

  // -----------------------------------------------------------------------
  // 4. Rejects connection when client cert is not trusted (rejectUnauthorized=true)
  // -----------------------------------------------------------------------

  it('rejects connection when client cert is not trusted by server CA', async () => {
    const serverPort = allocPort();
    const clientPort = allocPort();

    const serverAdapter = createAdapter('tls-strict', {
      port: serverPort,
      tlsOptions: makeTlsConfig({ rejectUnauthorized: true }),
    });
    await serverAdapter.start();

    // Client presents certs signed by a different CA that the server does not trust
    const untrustedAdapter = createAdapter('untrusted-client', {
      port: clientPort,
      tlsOptions: {
        cert: untrustedCert,
        key: untrustedKey,
        ca,              // client trusts the server so it can attempt connection
        rejectUnauthorized: false, // client doesn't reject, but server will
      },
    });
    await untrustedAdapter.start();

    const received: Message[] = [];
    serverAdapter.onMessage((msg) => received.push(msg));

    const targetNode = { id: 'tls-strict', address: '127.0.0.1', port: serverPort };
    const msg = makeMessage(untrustedAdapter.getLocalNodeInfo());

    // The server rejects the untrusted client cert during TLS handshake.
    // send() may throw or silently fail. Either way, the server must NOT
    // receive the message.
    try {
      await untrustedAdapter.send(msg, targetNode);
    } catch {
      // Expected -- client may see a socket error from server-side rejection
    }

    await jest.advanceTimersByTimeAsync(500);
    expect(received.length).toBe(0);
  }, 10000);

  // -----------------------------------------------------------------------
  // 5. stop() works with TLS server
  // -----------------------------------------------------------------------

  it('stop() works with TLS server', async () => {
    const port = allocPort();
    const adapter = createAdapter('tls-stop', {
      port,
      tlsOptions: makeTlsConfig(),
    });
    await adapter.start();
    expect(adapter.getStats().isStarted).toBe(true);

    await adapter.stop();
    expect(adapter.getStats().isStarted).toBe(false);
  });

  // -----------------------------------------------------------------------
  // 6. Connection succeeds with rejectUnauthorized=false (lenient mTLS)
  // -----------------------------------------------------------------------

  it('connection succeeds with rejectUnauthorized=false', async () => {
    const serverPort = allocPort();
    const clientPort = allocPort();
    const tlsConfig = makeTlsConfig({ rejectUnauthorized: false });

    const serverAdapter = createAdapter('lenient-server', { port: serverPort, tlsOptions: tlsConfig });
    await serverAdapter.start();

    const clientAdapter = createAdapter('lenient-client', { port: clientPort, tlsOptions: tlsConfig });
    await clientAdapter.start();

    const received: Message[] = [];
    serverAdapter.onMessage((msg) => received.push(msg));

    const targetNode = { id: 'lenient-server', address: '127.0.0.1', port: serverPort };
    const msg = makeMessage(clientAdapter.getLocalNodeInfo());
    await clientAdapter.send(msg, targetNode);

    await jest.advanceTimersByTimeAsync(500);

    expect(received.length).toBe(1);
    expect(received[0].data).toEqual({ hello: 'world' });
  }, 10000);
});
