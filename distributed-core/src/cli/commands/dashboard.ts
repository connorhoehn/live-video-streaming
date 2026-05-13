import * as http from 'node:http';
import * as https from 'node:https';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import { serveStatic } from '../../server/serveStatic';

const PORT = parseInt(process.env.DCORE_DASHBOARD_PORT ?? '9741', 10);
const TOKEN_SECRET = process.env.DCORE_TOKEN_SECRET ?? '';
const STATIC_DIR = path.resolve(__dirname, '../../controlplane/ui/static');

const SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';
const SA_CA_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
const K8S_HOST = process.env.KUBERNETES_SERVICE_HOST ?? 'kubernetes.default.svc';
const K8S_PORT = process.env.KUBERNETES_SERVICE_PORT ?? '443';

const handleStatic = serveStatic({ staticDir: STATIC_DIR });

function getServiceAccountToken(): string {
  try {
    return fs.readFileSync(SA_TOKEN_PATH, 'utf8').trim();
  } catch {
    return '';
  }
}

function getCA(): Buffer | undefined {
  try {
    return fs.readFileSync(SA_CA_PATH);
  } catch {
    return undefined;
  }
}

function proxyToKubeApi(req: http.IncomingMessage, res: http.ServerResponse): void {
  const saToken = getServiceAccountToken();
  const ca = getCA();

  const options: https.RequestOptions = {
    hostname: K8S_HOST,
    port: parseInt(K8S_PORT, 10),
    path: req.url,
    method: req.method,
    headers: {
      ...req.headers,
      host: `${K8S_HOST}:${K8S_PORT}`,
      authorization: `Bearer ${saToken}`,
    },
    ca,
    rejectUnauthorized: !!ca,
  };

  const hdrs = options.headers as Record<string, string | string[] | undefined>;
  delete hdrs['connection'];

  const proxy = https.request(options, (upstream) => {
    res.writeHead(upstream.statusCode ?? 502, upstream.headers);
    upstream.pipe(res);
  });

  proxy.on('error', (err) => {
    console.error('[dashboard] k8s proxy error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream_error', message: err.message }));
    }
  });

  req.pipe(proxy);
}

function handleHealth(_req: http.IncomingMessage, res: http.ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok' }));
}

export function dashboardCommand(): void {
  console.log(`[dashboard] static dir: ${STATIC_DIR}`);
  console.log(`[dashboard] k8s api: https://${K8S_HOST}:${K8S_PORT}`);
  console.log(`[dashboard] token auth: ${TOKEN_SECRET ? 'enabled' : 'disabled (no DCORE_TOKEN_SECRET)'}`);

  const server = http.createServer((req, res) => {
    const pathname = url.parse(req.url ?? '/').pathname ?? '/';

    if (pathname === '/api/health') {
      handleHealth(req, res);
      return;
    }

    if (pathname.startsWith('/api/') || pathname.startsWith('/apis/') || pathname.startsWith('/openapi/')) {
      proxyToKubeApi(req, res);
      return;
    }

    if (handleStatic(req, res)) return;

    // SPA fallback — serve index.html for unmatched routes
    const indexPath = path.join(STATIC_DIR, 'index.html');
    if (fs.existsSync(indexPath)) {
      const content = fs.readFileSync(indexPath);
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache' });
      res.end(content);
    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[dashboard] listening on http://0.0.0.0:${PORT}`);
  });

  process.on('SIGTERM', () => {
    console.log('[dashboard] SIGTERM received, shutting down…');
    server.close(() => process.exit(0));
  });
}
