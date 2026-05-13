import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { TCPAdapter } from '../../../src/transport/adapters/TCPAdapter';
import { Message, MessageType } from '../../../src/types';

let tmpDir: string;
let cert: Buffer;
let key: Buffer;
let ca: Buffer;
// A second set of certs signed by a different CA (for rejection tests)
let untrustedCert: Buffer;
let untrustedKey: Buffer;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcp-tls-test-'));
  // Generate a self-signed cert with SAN for both localhost and 127.0.0.1
  execSync(
    `openssl req -x509 -newkey rsa:2048 ` +
    `-keyout ${tmpDir}/key.pem -out ${tmpDir}/cert.pem ` +
    `-days 1 -nodes -subj '/CN=localhost' ` +
    `-addext 'subjectAltName=DNS:localhost,IP:127.0.0.1'`,
    { stdio: 'pipe' }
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
    { stdio: 'pipe' }
  );
  untrustedCert = fs.readFileSync(path.join(tmpDir, 'untrusted-cert.pem'));
  untrustedKey = fs.readFileSync(path.join(tmpDir, 'untrusted-key.pem'));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeMessage(sender: { id: string; address: string; port: number }): Message {
  return {
    id: `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    type: MessageType.PING,
    data: { hello: 'world' },
    sender,
    timestamp: Date.now(),
  };
}

describe('TCPAdapter TLS', () => {
  const adapters: TCPAdapter[] = [];

  afterEach(async () => {
    // Stop all adapters that were started during a test
    for (const a of adapters) {
      try {
        if (a.getStats().isStarted) await a.stop();
      } catch { /* ignore */ }
    }
    adapters.length = 0;
  }, 15000);

  function createAdapter(
    id: string,
    tlsOptions?: { cert: Buffer; key: Buffer; ca: Buffer; rejectUnauthorized?: boolean },
    extra: Record<string, any> = {},
  ): TCPAdapter {
    const nodeId = { id, address: '127.0.0.1', port: 0 };
    const adapter = new TCPAdapter(nodeId, {
      port: 0,
      host: '127.0.0.1',
      enableLogging: false,
      maxRetries: 1,
      baseRetryDelay: 100,
      connectionTimeout: 5000,
      ...(tlsOptions ? { tlsOptions } : {}),
      ...extra,
    });
    adapters.push(adapter);
    return adapter;
  }

  it('starts with TLS server when tlsOptions provided', async () => {
    const adapter = createAdapter('tls-server', { cert, key, ca });
    await adapter.start();
    const stats = adapter.getStats();
    expect(stats.isStarted).toBe(true);
    expect(stats.port).toBeGreaterThan(0);
  });

  it('starts with plain TCP server when no tlsOptions', async () => {
    const adapter = createAdapter('plain-server');
    await adapter.start();
    const stats = adapter.getStats();
    expect(stats.isStarted).toBe(true);
    expect(stats.port).toBeGreaterThan(0);
  });

  it('two TLS-enabled adapters can exchange messages', async () => {
    const serverAdapter = createAdapter('tls-srv', { cert, key, ca });
    const clientAdapter = createAdapter('tls-cli', { cert, key, ca });

    await serverAdapter.start();
    await clientAdapter.start();

    const serverPort = serverAdapter.getStats().port;
    const targetNode = { id: 'tls-srv', address: '127.0.0.1', port: serverPort };

    const received: Message[] = [];
    serverAdapter.onMessage((msg) => received.push(msg));

    const msg = makeMessage(clientAdapter.getLocalNodeInfo());
    await clientAdapter.send(msg, targetNode);

    // Allow time for the message to be delivered
    await new Promise((r) => setTimeout(r, 500));

    expect(received.length).toBe(1);
    expect(received[0].data).toEqual({ hello: 'world' });
  }, 10000);

  it('tls client connects to tls server', async () => {
    const serverAdapter = createAdapter('tls-srv2', { cert, key, ca });
    await serverAdapter.start();

    const clientAdapter = createAdapter('tls-cli2', { cert, key, ca });
    await clientAdapter.start();

    const serverPort = serverAdapter.getStats().port;
    const targetNode = { id: 'tls-srv2', address: '127.0.0.1', port: serverPort };

    // Sending a message implicitly establishes a connection
    const msg = makeMessage(clientAdapter.getLocalNodeInfo());
    await clientAdapter.send(msg, targetNode);

    const connectedNodes = clientAdapter.getConnectedNodes();
    expect(connectedNodes.length).toBeGreaterThanOrEqual(1);
  }, 10000);

  it('rejects connection when client cert is not trusted by server CA', async () => {
    const serverAdapter = createAdapter('tls-strict', { cert, key, ca, rejectUnauthorized: true });
    await serverAdapter.start();

    const serverPort = serverAdapter.getStats().port;
    const targetNode = { id: 'tls-strict', address: '127.0.0.1', port: serverPort };

    // Client presents certs signed by a different CA that the server does not trust
    const nodeId = { id: 'untrusted-client', address: '127.0.0.1', port: 0 };
    const untrustedAdapter = new TCPAdapter(nodeId, {
      port: 0,
      host: '127.0.0.1',
      enableLogging: false,
      maxRetries: 0,
      baseRetryDelay: 100,
      connectionTimeout: 3000,
      tlsOptions: {
        cert: untrustedCert,
        key: untrustedKey,
        ca, // client trusts the server's CA so it can connect
        rejectUnauthorized: false, // client does not reject, but server will
      },
    });
    adapters.push(untrustedAdapter);
    await untrustedAdapter.start();

    const received: Message[] = [];
    serverAdapter.onMessage((msg) => received.push(msg));

    const msg = makeMessage(untrustedAdapter.getLocalNodeInfo());

    // The server rejects the untrusted client cert during TLS handshake.
    // Depending on timing, send() may throw or silently fail (the server
    // drops the connection after handshake). Either way, the server must
    // NOT receive the message.
    try {
      await untrustedAdapter.send(msg, targetNode);
    } catch {
      // Expected — client may see a socket error from the server-side rejection
    }

    // Allow time for any async delivery attempt
    await new Promise((r) => setTimeout(r, 500));
    expect(received.length).toBe(0);
  }, 10000);

  it('cleanup: stop() works with TLS server', async () => {
    const adapter = createAdapter('tls-stop', { cert, key, ca });
    await adapter.start();
    expect(adapter.getStats().isStarted).toBe(true);

    await adapter.stop();
    expect(adapter.getStats().isStarted).toBe(false);
  });
});
