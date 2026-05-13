import type http from 'node:http';

// ─── Module mocks (hoisted) ─────────────────────────────────────────────────

let capturedHandler: ((req: any, res: any) => void) | null = null;
let capturedListenCb: (() => void) | null = null;
const mockServer = {
  listen: jest.fn().mockImplementation((_port: any, _host: any, cb?: () => void) => {
    capturedListenCb = cb ?? null;
    return mockServer;
  }),
  close: jest.fn().mockImplementation((cb?: () => void) => { cb?.(); }),
};

jest.mock('node:http', () => ({
  createServer: jest.fn().mockImplementation((handler: any) => {
    capturedHandler = handler;
    return mockServer;
  }),
}));

const mockHttpsRequest = jest.fn();
jest.mock('node:https', () => ({
  request: mockHttpsRequest,
}));

const mockReadFileSync = jest.fn();
const mockExistsSync = jest.fn();
const mockStatSync = jest.fn();
jest.mock('node:fs', () => ({
  readFileSync: mockReadFileSync,
  existsSync: mockExistsSync,
  statSync: mockStatSync,
}));

// ─── Import under test ───────────────────────────────────────────────────────

import { dashboardCommand } from '../../../../src/cli/commands/dashboard';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const STATIC_DIR = '/Users/dev/Projects/distributed-core/src/controlplane/ui/static';

function makeReq(overrides: Partial<{ url: string; method: string; headers: Record<string, string>; pipe: jest.Mock }> = {}): any {
  return {
    url: '/',
    method: 'GET',
    headers: {},
    pipe: jest.fn(),
    ...overrides,
  };
}

function makeRes(): any {
  return {
    writeHead: jest.fn(),
    end: jest.fn(),
    headersSent: false,
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('dashboardCommand()', () => {
  let logSpy: jest.SpyInstance;
  let processOnSpy: jest.SpyInstance;
  const capturedSignalListeners: Record<string, (...args: any[]) => void> = {};

  beforeEach(() => {
    jest.clearAllMocks();
    capturedHandler = null;
    capturedListenCb = null;
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    processOnSpy = jest.spyOn(process, 'on').mockImplementation((event: string | symbol, listener: any) => {
      capturedSignalListeners[event as string] = listener;
      return process;
    });

    // Default fs mocks: SA token and CA not available
    mockReadFileSync.mockImplementation((p: string) => {
      if (p === '/var/run/secrets/kubernetes.io/serviceaccount/token') return 'sa-token';
      if (p === '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt') return Buffer.from('ca-cert');
      throw new Error('ENOENT');
    });
    mockExistsSync.mockReturnValue(false);
    mockStatSync.mockReturnValue({ isDirectory: () => false });
  });

  afterEach(() => {
    logSpy.mockRestore();
    jest.spyOn(console, 'error').mockRestore?.();
    processOnSpy.mockRestore();
  });

  // ─── startup ─────────────────────────────────────────────────────────────

  describe('startup', () => {
    it('creates an HTTP server', () => {
      const { createServer } = require('node:http');
      dashboardCommand();
      expect(createServer).toHaveBeenCalledTimes(1);
    });

    it('listens on port 9741 by default', () => {
      dashboardCommand();
      expect(mockServer.listen).toHaveBeenCalledWith(9741, '0.0.0.0', expect.any(Function));
    });

    it('logs static dir and k8s api on startup', () => {
      dashboardCommand();
      capturedListenCb?.();
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('static dir'));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('k8s api'));
    });

    it('registers SIGTERM handler', () => {
      dashboardCommand();
      expect(capturedSignalListeners['SIGTERM']).toBeDefined();
    });

    it('SIGTERM handler closes the server', () => {
      const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      dashboardCommand();
      capturedSignalListeners['SIGTERM']?.();
      expect(mockServer.close).toHaveBeenCalledTimes(1);
      exitSpy.mockRestore();
    });
  });

  // ─── health endpoint ──────────────────────────────────────────────────────

  describe('/api/health route', () => {
    it('responds 200 with { status: "ok" }', () => {
      dashboardCommand();
      const req = makeReq({ url: '/api/health' });
      const res = makeRes();
      capturedHandler?.(req, res);
      expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'application/json' }));
      expect(res.end).toHaveBeenCalledWith(JSON.stringify({ status: 'ok' }));
    });
  });

  // ─── k8s API proxy ────────────────────────────────────────────────────────

  describe('k8s API proxy routes', () => {
    beforeEach(() => {
      const mockProxy = { on: jest.fn(), pipe: jest.fn() };
      const mockUpstream = { statusCode: 200, headers: {}, pipe: jest.fn() };
      mockHttpsRequest.mockImplementation((_opts: any, cb: any) => {
        cb?.(mockUpstream);
        return mockProxy;
      });
    });

    it('proxies /api/... routes to k8s', () => {
      dashboardCommand();
      const req = makeReq({ url: '/api/pods' });
      const res = makeRes();
      capturedHandler?.(req, res);
      expect(mockHttpsRequest).toHaveBeenCalledTimes(1);
    });

    it('proxies /apis/... routes to k8s', () => {
      dashboardCommand();
      const req = makeReq({ url: '/apis/apps/v1/deployments' });
      const res = makeRes();
      capturedHandler?.(req, res);
      expect(mockHttpsRequest).toHaveBeenCalledTimes(1);
    });

    it('proxies /openapi/... routes to k8s', () => {
      dashboardCommand();
      const req = makeReq({ url: '/openapi/v2' });
      const res = makeRes();
      capturedHandler?.(req, res);
      expect(mockHttpsRequest).toHaveBeenCalledTimes(1);
    });

    it('includes Bearer token in proxy request', () => {
      dashboardCommand();
      const req = makeReq({ url: '/api/pods' });
      capturedHandler?.(req, makeRes());
      const opts = mockHttpsRequest.mock.calls[0][0];
      expect((opts.headers as any).authorization).toContain('Bearer');
    });

    it('handles proxy error and responds 502', () => {
      const mockProxy = { on: jest.fn(), pipe: jest.fn() };
      mockHttpsRequest.mockImplementation((_opts: any, _cb: any) => mockProxy);
      // Capture the error handler
      mockProxy.on.mockImplementation((event: string, cb: any) => {
        if (event === 'error') cb(new Error('connection refused'));
      });

      dashboardCommand();
      const req = makeReq({ url: '/api/pods' });
      const res = makeRes();
      capturedHandler?.(req, res);

      expect(res.writeHead).toHaveBeenCalledWith(502, expect.objectContaining({ 'Content-Type': 'application/json' }));
    });
  });

  // ─── static file serving ─────────────────────────────────────────────────

  describe('static file serving', () => {
    it('serves an existing static file with correct MIME type', () => {
      const fileContent = Buffer.from('<html>hello</html>');
      mockExistsSync.mockReturnValue(true);
      mockStatSync.mockReturnValue({ isDirectory: () => false });
      mockReadFileSync.mockReturnValue(fileContent);

      dashboardCommand();
      const req = makeReq({ url: '/index.html' });
      const res = makeRes();
      capturedHandler?.(req, res);

      expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'text/html' }));
      expect(res.end).toHaveBeenCalledWith(fileContent);
    });

    it('serves .js files with application/javascript', () => {
      const jsContent = Buffer.from('console.log("hi")');
      mockExistsSync.mockReturnValue(true);
      mockStatSync.mockReturnValue({ isDirectory: () => false });
      mockReadFileSync.mockReturnValue(jsContent);

      dashboardCommand();
      const req = makeReq({ url: '/app.js' });
      const res = makeRes();
      capturedHandler?.(req, res);

      expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'application/javascript' }));
    });

    it('rejects path traversal with 403', () => {
      dashboardCommand();
      const req = makeReq({ url: '/../../../etc/passwd' });
      const res = makeRes();
      capturedHandler?.(req, res);
      expect(res.writeHead).toHaveBeenCalledWith(403);
    });

    it('serves index.html when path is a directory', () => {
      const indexContent = Buffer.from('<html>index</html>');
      mockExistsSync.mockImplementation((p: string) => p.endsWith('index.html'));
      mockStatSync.mockReturnValue({ isDirectory: () => true });
      mockReadFileSync.mockReturnValue(indexContent);

      dashboardCommand();
      const req = makeReq({ url: '/subdir/' });
      const res = makeRes();
      capturedHandler?.(req, res);

      expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'text/html' }));
    });
  });

  // ─── SPA fallback ────────────────────────────────────────────────────────

  describe('SPA fallback', () => {
    it('serves index.html for unmatched routes when it exists', () => {
      const indexContent = Buffer.from('<html>spa</html>');
      // Static file not found for the route, but index.html exists as fallback
      mockExistsSync.mockImplementation((p: string) => p.endsWith('index.html'));
      mockReadFileSync.mockReturnValue(indexContent);

      dashboardCommand();
      const req = makeReq({ url: '/some-spa-route' });
      const res = makeRes();
      capturedHandler?.(req, res);

      expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'text/html' }));
      expect(res.end).toHaveBeenCalledWith(indexContent);
    });

    it('responds 404 when no index.html fallback exists', () => {
      mockExistsSync.mockReturnValue(false);

      dashboardCommand();
      const req = makeReq({ url: '/no-such-route' });
      const res = makeRes();
      capturedHandler?.(req, res);

      expect(res.writeHead).toHaveBeenCalledWith(404);
    });
  });

  // ─── getServiceAccountToken / getCA (indirect) ────────────────────────────

  describe('service account token and CA', () => {
    it('uses empty token when SA token file is missing', () => {
      mockReadFileSync.mockImplementation((p: string) => {
        if (p === '/var/run/secrets/kubernetes.io/serviceaccount/token') throw new Error('ENOENT');
        if (p === '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt') throw new Error('ENOENT');
        throw new Error('ENOENT');
      });

      const mockProxy = { on: jest.fn(), pipe: jest.fn() };
      mockHttpsRequest.mockReturnValue(mockProxy);

      dashboardCommand();
      const req = makeReq({ url: '/api/pods' });
      capturedHandler?.(req, makeRes());

      const opts = mockHttpsRequest.mock.calls[0][0];
      expect((opts.headers as any).authorization).toBe('Bearer ');
      expect(opts.ca).toBeUndefined();
      expect(opts.rejectUnauthorized).toBe(false);
    });

    it('includes CA bundle when SA CA file is present', () => {
      const caBuf = Buffer.from('ca-cert-data');
      mockReadFileSync.mockImplementation((p: string) => {
        if (p === '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt') return caBuf;
        return 'token-data';
      });

      const mockProxy = { on: jest.fn(), pipe: jest.fn() };
      mockHttpsRequest.mockReturnValue(mockProxy);

      dashboardCommand();
      const req = makeReq({ url: '/api/pods' });
      capturedHandler?.(req, makeRes());

      const opts = mockHttpsRequest.mock.calls[0][0];
      expect(opts.ca).toBe(caBuf);
      expect(opts.rejectUnauthorized).toBe(true);
    });
  });
});
