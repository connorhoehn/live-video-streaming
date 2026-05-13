/**
 * Tests for `errorMapper` firing on transport-level rejections — body-cap
 * (413), read-timeout (408), and admission throttle (429).
 *
 * Covers hub#2219 (handoff #380 §2 from managed-nosql-store): consumers
 * configure `errorMapper` once and use `instanceof` to shape per-kind
 * envelopes; consumers without `errorMapper` see the unchanged upstream
 * defaults.
 */

import http from 'http';
import net from 'net';
import {
  AdmissionHttpServer,
  AdmissionRejectionError,
  AdmissionRequest,
  BodyTooLargeError,
  ReadTimeoutError,
  ThrottledError,
} from '../../../src/server/AdmissionHttpServer';

let server: AdmissionHttpServer | null = null;
let port = 0;

afterEach(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
});

function postWithDeclaredLength(
  declared: number,
  payload: string,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: '/',
        headers: { 'Content-Type': 'application/json', 'Content-Length': declared },
      },
      (res) => {
        let raw = '';
        res.on('data', (d) => {
          raw += d;
        });
        res.on('end', () => {
          let body: any = {};
          try {
            body = raw ? JSON.parse(raw) : {};
          } catch {
            body = { raw };
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('AdmissionHttpServer.errorMapper — transport rejections', () => {
  test('errorMapper fires on body-too-large (declared Content-Length)', async () => {
    const calls: { errKind: string; status?: number }[] = [];
    server = new AdmissionHttpServer({
      port: 0,
      bodyLimits: { maxBytes: 100 },
      onRequest: () => {
        /* never reached */
      },
      errorMapper: (err) => {
        if (err instanceof BodyTooLargeError) {
          calls.push({ errKind: err.kind });
          return { status: 422, body: { __type: 'ValidationException', limit: err.limit, received: err.received } };
        }
        return { status: 500, body: { error: 'fallback' } };
      },
    });
    await server.start();
    port = server.address()!.port;

    const res = await postWithDeclaredLength(500, 'x'.repeat(500));
    expect(res.status).toBe(422);
    expect(res.body.__type).toBe('ValidationException');
    expect(res.body.limit).toBe(100);
    expect(res.body.received).toBe(500);
    expect(calls).toEqual([{ errKind: 'body-too-large' }]);
  });

  test('errorMapper fires on admission throttle (429)', async () => {
    let allowOne = true;
    const seenErrors: AdmissionRejectionError[] = [];
    server = new AdmissionHttpServer({
      port: 0,
      backpressure: { enabled: true, maxInFlight: 1, maxQueueSize: 0 },
      onRequest: async () => {
        // Block the first request long enough for a second to be throttled.
        if (allowOne) {
          allowOne = false;
          await new Promise((r) => setTimeout(r, 100));
        }
      },
      errorMapper: (err) => {
        if (err instanceof ThrottledError) {
          seenErrors.push(err);
          return { status: 503, body: { __type: 'ThrottlingException', message: 'remapped' } };
        }
        return { status: 500, body: {} };
      },
    });
    await server.start();
    port = server.address()!.port;

    // Fire two requests concurrently; second hits throttle.
    const [a, b] = await Promise.all([
      http2post('{"a":1}'),
      http2post('{"b":2}'),
    ]);

    const throttled = [a, b].find((r) => r.status === 503);
    expect(throttled).toBeDefined();
    expect(throttled!.body.__type).toBe('ThrottlingException');
    expect(seenErrors.length).toBeGreaterThanOrEqual(1);
    expect(seenErrors[0]!.kind).toBe('throttled');
  });

  test('default upstream envelope when errorMapper is not configured', async () => {
    server = new AdmissionHttpServer({
      port: 0,
      bodyLimits: { maxBytes: 100 },
      onRequest: () => {
        /* never reached */
      },
      // no errorMapper
    });
    await server.start();
    port = server.address()!.port;

    const res = await postWithDeclaredLength(500, 'x'.repeat(500));
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('PayloadTooLarge');
    expect(res.body.message).toContain('exceeds limit');
  });

  test('default upstream envelope when errorMapper throws', async () => {
    server = new AdmissionHttpServer({
      port: 0,
      bodyLimits: { maxBytes: 100 },
      onRequest: () => {
        /* never reached */
      },
      errorMapper: () => {
        throw new Error('mapper boom');
      },
    });
    await server.start();
    port = server.address()!.port;

    const res = await postWithDeclaredLength(500, 'x'.repeat(500));
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('PayloadTooLarge');
  });

  test('errorMapper sees req with empty body for transport rejections', async () => {
    let seenReq: AdmissionRequest | null = null;
    server = new AdmissionHttpServer({
      port: 0,
      bodyLimits: { maxBytes: 100 },
      onRequest: () => {
        /* never reached */
      },
      errorMapper: (_err, req) => {
        seenReq = req;
        return { status: 413, body: { error: 'PayloadTooLarge' } };
      },
    });
    await server.start();
    port = server.address()!.port;

    await postWithDeclaredLength(500, 'x'.repeat(500));
    expect(seenReq).not.toBeNull();
    expect(seenReq!.body).toBe('');
    expect(seenReq!.method).toBe('POST');
    expect(seenReq!.url).toBe('/');
    expect(seenReq!.headers['content-length']).toBe('500');
  });

  test('AdmissionRejectionError subclasses carry their context', () => {
    const a = new BodyTooLargeError(500, 100);
    expect(a.kind).toBe('body-too-large');
    expect(a.received).toBe(500);
    expect(a.limit).toBe(100);
    expect(a).toBeInstanceOf(AdmissionRejectionError);

    const b = new ReadTimeoutError(5000);
    expect(b.kind).toBe('read-timeout');
    expect(b.timeoutMs).toBe(5000);
    expect(b).toBeInstanceOf(AdmissionRejectionError);

    const c = new ThrottledError();
    expect(c.kind).toBe('throttled');
    expect(c).toBeInstanceOf(AdmissionRejectionError);
  });
});

function http2post(payload: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: '/',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Connection': 'close',
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (d) => {
          raw += d;
        });
        res.on('end', () => {
          let body: any = {};
          try {
            body = raw ? JSON.parse(raw) : {};
          } catch {
            body = { raw };
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
