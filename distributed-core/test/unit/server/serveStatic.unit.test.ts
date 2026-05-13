import { createServer, type Server } from 'http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AddressInfo } from 'net';
import { serveStatic } from '../../../src/server/serveStatic';

function listen(server: Server): Promise<number> {
  return new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('serveStatic', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'serve-static-'));
    writeFileSync(join(tmp, 'index.html'), '<html><body>root</body></html>');
    writeFileSync(join(tmp, 'app.js'), 'console.log("hi")');
    writeFileSync(join(tmp, 'icon.svg'), '<svg/>');
    mkdirSync(join(tmp, 'sub'));
    writeFileSync(join(tmp, 'sub', 'index.html'), '<html><body>sub</body></html>');
    writeFileSync(join(tmp, 'sub', 'data.json'), '{"k":1}');
    mkdirSync(join(tmp, 'empty'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function build(opts?: { mimeOverrides?: Record<string, string>; maxAgeSeconds?: number }) {
    const handler = serveStatic({ staticDir: tmp, ...opts });
    return createServer((req, res) => {
      if (handler(req, res)) return;
      res.statusCode = 404;
      res.end('not found');
    });
  }

  it('serves index.html for / with no-cache and 200', async () => {
    const server = build();
    const port = await listen(server);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('text/html');
      expect(r.headers.get('cache-control')).toBe('no-cache');
      expect(await r.text()).toContain('<body>root</body>');
    } finally {
      await close(server);
    }
  });

  it('serves a JS asset with content-type + immutable cache', async () => {
    const server = build();
    const port = await listen(server);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/app.js`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('application/javascript');
      expect(r.headers.get('cache-control')).toMatch(/immutable/);
      expect(await r.text()).toContain('console.log');
    } finally {
      await close(server);
    }
  });

  it('resolves a directory request to its index.html', async () => {
    const server = build();
    const port = await listen(server);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/sub/`);
      expect(r.status).toBe(200);
      expect(await r.text()).toContain('<body>sub</body>');
    } finally {
      await close(server);
    }
  });

  it('falls through (handler returns false) when the file is missing', async () => {
    const server = build();
    const port = await listen(server);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/no-such-file.html`);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('not found');
    } finally {
      await close(server);
    }
  });

  it('falls through when a directory has no index.html', async () => {
    const server = build();
    const port = await listen(server);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/empty/`);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('not found');
    } finally {
      await close(server);
    }
  });

  it('honors mimeOverrides', async () => {
    const server = build({ mimeOverrides: { '.json': 'application/x-myapp+json' } });
    const port = await listen(server);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/sub/data.json`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('application/x-myapp+json');
    } finally {
      await close(server);
    }
  });

  it('honors maxAgeSeconds for non-HTML responses', async () => {
    const server = build({ maxAgeSeconds: 60 });
    const port = await listen(server);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/icon.svg`);
      expect(r.status).toBe(200);
      expect(r.headers.get('cache-control')).toBe('public, max-age=60, immutable');
    } finally {
      await close(server);
    }
  });
});
