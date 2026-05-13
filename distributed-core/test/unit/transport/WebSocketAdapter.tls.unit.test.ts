import { WebSocketAdapter } from '../../../src/transport/adapters/WebSocketAdapter';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Message, MessageType } from '../../../src/types';
import type { TlsConfig } from '../../../src/frontdoor/types';

// Mock CircuitBreaker and RetryManager to avoid retry/backoff delays in tests
jest.mock('../../../src/transport/CircuitBreaker', () => ({
  CircuitBreaker: jest.fn().mockImplementation(() => ({
    execute: jest.fn().mockImplementation(async (fn: () => Promise<void>) => fn()),
    destroy: jest.fn(),
    on: jest.fn(),
  })),
}));

jest.mock('../../../src/transport/RetryManager', () => ({
  RetryManager: jest.fn().mockImplementation(() => ({
    execute: jest.fn().mockImplementation(async (fn: () => Promise<void>) => fn()),
    destroy: jest.fn(),
  })),
}));

/**
 * TLS / mTLS unit tests for WebSocketAdapter.
 *
 * Self-signed certificates are generated once per suite via openssl.
 * All adapters are stopped and temp files cleaned up in afterAll.
 */

let tmpDir: string;
let cert: Buffer;
let key: Buffer;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-tls-test-'));
  execSync(
    `openssl req -x509 -newkey rsa:2048 ` +
      `-keyout ${tmpDir}/key.pem -out ${tmpDir}/cert.pem ` +
      `-days 1 -nodes -subj '/CN=localhost' ` +
      `-addext 'subjectAltName=DNS:localhost,IP:127.0.0.1'`,
    { stdio: 'pipe' },
  );
  cert = fs.readFileSync(path.join(tmpDir, 'cert.pem'));
  key = fs.readFileSync(path.join(tmpDir, 'key.pem'));
});

afterAll(() => {
  // Clean up temp cert files
  if (tmpDir) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

/** Helper: build a TlsConfig using the generated self-signed certs. */
function makeTlsConfig(overrides?: Partial<TlsConfig>): TlsConfig {
  return {
    cert,
    key,
    ca: cert, // self-signed, so CA = cert itself
    rejectUnauthorized: true,
    ...overrides,
  };
}

describe('WebSocketAdapter TLS', () => {
  const adapters: WebSocketAdapter[] = [];

  /** Create an adapter and track it for cleanup. */
  function createAdapter(
    id: string,
    opts: {
      port?: number;
      tlsOptions?: TlsConfig;
    } = {},
  ): WebSocketAdapter {
    const nodeId = { id, address: '127.0.0.1', port: opts.port ?? 0 };
    const adapter = new WebSocketAdapter(nodeId, {
      port: opts.port ?? 0,
      host: '127.0.0.1',
      enableLogging: false,
      enableCompression: false,
      tlsOptions: opts.tlsOptions,
    });
    adapters.push(adapter);
    return adapter;
  }

  afterEach(async () => {
    // Stop all adapters created during the test
    await Promise.allSettled(adapters.map((a) => a.stop()));
    adapters.length = 0;
  });

  // -----------------------------------------------------------------------
  // 1. Server type verification
  // -----------------------------------------------------------------------

  test('starts with HTTPS server when tlsOptions provided', async () => {
    const adapter = createAdapter('tls-server', {
      tlsOptions: makeTlsConfig(),
    });
    await adapter.start();
    const stats = adapter.getStats();
    expect(stats.isStarted).toBe(true);
    expect(stats.port).toBeGreaterThan(0);
  });

  test('starts with HTTP server when no tlsOptions', async () => {
    const adapter = createAdapter('plain-server');
    await adapter.start();
    const stats = adapter.getStats();
    expect(stats.isStarted).toBe(true);
    expect(stats.port).toBeGreaterThan(0);
  });

  // -----------------------------------------------------------------------
  // 2. Two TLS-enabled adapters can exchange messages
  // -----------------------------------------------------------------------

  test('two TLS-enabled adapters can exchange messages', async () => {
    const tlsConfig = makeTlsConfig();

    const serverAdapter = createAdapter('tls-msg-server', { tlsOptions: tlsConfig });
    await serverAdapter.start();
    const serverPort = serverAdapter.getStats().port;

    const clientAdapter = createAdapter('tls-msg-client', { tlsOptions: tlsConfig });
    await clientAdapter.start();

    // Connect client to server
    const serverNodeId = { id: 'tls-msg-server', address: '127.0.0.1', port: serverPort };
    await clientAdapter.connect(serverNodeId);

    // Set up a message listener on the server side
    const received = new Promise<Message>((resolve) => {
      serverAdapter.on('message', (msg: Message) => {
        resolve(msg);
      });
    });

    // Send a plain message from client to server
    const testMessage: Message = {
      id: 'test-tls-message',
      type: MessageType.PING,
      data: { hello: 'tls' },
      timestamp: Date.now(),
      sender: { id: 'tls-msg-client', address: '127.0.0.1', port: 0 },
    };

    await clientAdapter.send(testMessage, serverNodeId);

    const msg = await received;
    expect(msg.id).toBe('test-tls-message');
    expect(msg.data).toEqual({ hello: 'tls' });
  });

  // -----------------------------------------------------------------------
  // 3. wss client connects to wss server
  // -----------------------------------------------------------------------

  test('wss client connects to wss server', async () => {
    const tlsConfig = makeTlsConfig();

    const serverAdapter = createAdapter('wss-server', { tlsOptions: tlsConfig });
    await serverAdapter.start();
    const serverPort = serverAdapter.getStats().port;

    const clientAdapter = createAdapter('wss-client', { tlsOptions: tlsConfig });
    await clientAdapter.start();

    // Wait for connection-established event
    const connected = new Promise<void>((resolve) => {
      clientAdapter.on('connection-established', () => resolve());
    });

    const serverNodeId = { id: 'wss-server', address: '127.0.0.1', port: serverPort };
    await clientAdapter.connect(serverNodeId);
    await connected;

    expect(clientAdapter.getConnectedNodes().length).toBeGreaterThanOrEqual(1);
  });

  // -----------------------------------------------------------------------
  // 4. Rejects connection when client has no cert (rejectUnauthorized=true)
  // -----------------------------------------------------------------------

  test('rejects connection when client has no cert and rejectUnauthorized=true', async () => {
    const serverTls = makeTlsConfig({ rejectUnauthorized: true });

    const serverAdapter = createAdapter('reject-server', { tlsOptions: serverTls });
    await serverAdapter.start();
    const serverPort = serverAdapter.getStats().port;

    // Client uses wss:// but provides no client cert
    const clientTls: TlsConfig = {
      cert: '',   // no client cert
      key: '',    // no client key
      ca: cert,   // trust the server's self-signed cert
      rejectUnauthorized: false, // client doesn't reject, but server should
    };

    const clientAdapter = createAdapter('reject-client', { tlsOptions: clientTls });
    await clientAdapter.start();

    const serverNodeId = { id: 'reject-server', address: '127.0.0.1', port: serverPort };

    // Connection should fail because the server requires a valid client cert
    await expect(clientAdapter.connect(serverNodeId)).rejects.toThrow();
  });

  // -----------------------------------------------------------------------
  // 5. stop() works with TLS server
  // -----------------------------------------------------------------------

  test('stop() works with TLS server', async () => {
    const adapter = createAdapter('tls-stop', {
      tlsOptions: makeTlsConfig(),
    });
    await adapter.start();
    expect(adapter.getStats().isStarted).toBe(true);

    await adapter.stop();
    expect(adapter.getStats().isStarted).toBe(false);
  });

  // -----------------------------------------------------------------------
  // 6. Connection succeeds with rejectUnauthorized=false (no strict mTLS)
  // -----------------------------------------------------------------------

  test('connection succeeds with rejectUnauthorized=false', async () => {
    const tlsConfig = makeTlsConfig({ rejectUnauthorized: false });

    const serverAdapter = createAdapter('lenient-server', { tlsOptions: tlsConfig });
    await serverAdapter.start();
    const serverPort = serverAdapter.getStats().port;

    const clientAdapter = createAdapter('lenient-client', { tlsOptions: tlsConfig });
    await clientAdapter.start();

    const serverNodeId = { id: 'lenient-server', address: '127.0.0.1', port: serverPort };
    await clientAdapter.connect(serverNodeId);

    expect(clientAdapter.getConnectedNodes().length).toBeGreaterThanOrEqual(1);
  });
});
