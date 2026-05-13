import http from 'http';
import { MetricsRegistry } from 'distributed-core';

const metrics = new MetricsRegistry();
metrics.gauge('dc_up').set(1);
metrics.gauge('dc_build_info', { version: '0.1.0', workload: 'my-service', owner: 'platform-team' }).set(1);

const requestTotal = metrics.counter('dc_request_total');
const requestDuration = metrics.histogram('dc_request_duration_seconds', [0.01, 0.05, 0.1, 0.5, 1, 2, 5]);

let ready = false;

const app = http.createServer((req, res) => {
  const start = Date.now();
  const method = req.method ?? 'GET';
  const path = req.url ?? '/';

  if (path === '/healthz') {
    const status = ready ? 200 : 503;
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end(ready ? 'ok' : 'not ready');
    return;
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ message: 'hello from my-service' }));

  const elapsed = (Date.now() - start) / 1000;
  requestTotal.inc({ method, path, status: '200' });
  requestDuration.observe(elapsed, { method, path });
});

const metricsServer = http.createServer((req, res) => {
  if (req.url === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(metrics.formatPrometheus());
    return;
  }
  res.writeHead(404);
  res.end();
});

app.listen(8080, () => {
  ready = true;
  console.log('app listening on :8080');
});

metricsServer.listen(9090, () => {
  console.log('metrics listening on :9090');
});

process.on('SIGTERM', () => {
  ready = false;
  app.close(() => process.exit(0));
});
