import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { serveStatic } from '../../../src/server/serveStatic';

let staticDir: string;

beforeAll(() => {
  staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-static-'));
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<h1>root</h1>');
  fs.writeFileSync(path.join(staticDir, 'app.js'), 'console.log(1)');
  fs.writeFileSync(path.join(staticDir, 'style.css'), 'body{}');
  fs.mkdirSync(path.join(staticDir, 'sub'));
  fs.writeFileSync(path.join(staticDir, 'sub', 'index.html'), '<h1>sub</h1>');
});

afterAll(() => {
  fs.rmSync(staticDir, { recursive: true, force: true });
});

interface FakeRes extends http.ServerResponse {
  _status?: number;
  _headers?: Record<string, string>;
  _body?: Buffer;
}

function fakeReqRes(url: string): { req: http.IncomingMessage; res: FakeRes } {
  const req = { url, method: 'GET', headers: {} } as http.IncomingMessage;
  const state: { _status?: number; _headers?: Record<string, string>; _body?: Buffer } = {};
  const res = {
    headersSent: false,
    writeHead(status: number, headers?: Record<string, string>) {
      state._status = status;
      state._headers = headers ?? {};
      (this as { headersSent: boolean }).headersSent = true;
      return this;
    },
    end(body?: Buffer | string) {
      state._body = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '');
      return this;
    },
    get _status() { return state._status; },
    get _headers() { return state._headers; },
    get _body() { return state._body; },
  } as unknown as FakeRes;
  return { req, res };
}

describe('serveStatic', () => {
  test('serves index.html for root', () => {
    const handler = serveStatic({ staticDir });
    const { req, res } = fakeReqRes('/');
    expect(handler(req, res)).toBe(true);
    expect(res._status).toBe(200);
    expect(res._headers!['Content-Type']).toBe('text/html');
    expect(res._headers!['Cache-Control']).toBe('no-cache');
    expect(res._body!.toString()).toBe('<h1>root</h1>');
  });

  test('serves a known JS file with long cache', () => {
    const handler = serveStatic({ staticDir });
    const { req, res } = fakeReqRes('/app.js');
    expect(handler(req, res)).toBe(true);
    expect(res._status).toBe(200);
    expect(res._headers!['Content-Type']).toBe('application/javascript');
    expect(res._headers!['Cache-Control']).toContain('immutable');
  });

  test('respects maxAgeSeconds override on non-HTML', () => {
    const handler = serveStatic({ staticDir, maxAgeSeconds: 60 });
    const { req, res } = fakeReqRes('/style.css');
    handler(req, res);
    expect(res._headers!['Cache-Control']).toBe('public, max-age=60, immutable');
  });

  test('returns false (no fall-through write) for missing path', () => {
    const handler = serveStatic({ staticDir });
    const { req, res } = fakeReqRes('/missing.html');
    expect(handler(req, res)).toBe(false);
    expect(res._status).toBeUndefined();
  });

  test('rejects path-traversal attempts with 403', () => {
    const handler = serveStatic({ staticDir });
    const { req, res } = fakeReqRes('/../etc/passwd');
    expect(handler(req, res)).toBe(true);
    expect(res._status).toBe(403);
  });

  test('mimeOverrides supplements defaults', () => {
    const handler = serveStatic({
      staticDir,
      mimeOverrides: { '.css': 'text/css; charset=utf-8' },
    });
    const { req, res } = fakeReqRes('/style.css');
    handler(req, res);
    expect(res._headers!['Content-Type']).toBe('text/css; charset=utf-8');
  });

  test('directory request resolves to its index.html', () => {
    const handler = serveStatic({ staticDir });
    const { req, res } = fakeReqRes('/sub/');
    expect(handler(req, res)).toBe(true);
    expect(res._body!.toString()).toBe('<h1>sub</h1>');
  });
});
