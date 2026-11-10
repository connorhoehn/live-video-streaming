'use strict';

/**
 * Helpers for tests that boot the real `src/server.js` as a child process:
 * free-port selection, a throwaway `redis-server`, log capture and log-line
 * checks, HTTP polling, and guaranteed teardown.
 *
 * Every process started here is registered and SIGKILLed from a
 * process 'exit' hook as a backstop, so a test that times out or throws
 * before its `after` hook still leaves nothing running.
 */

const { spawn, spawnSync } = require('child_process');
const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'src', 'server.js');

// Ports a developer's running stack (or the shared local Redis) may hold.
// Never chosen, even when free right now.
const RESERVED_PORTS = new Set([2020, 3001, 3002, 3003, 3010, 5173, 5199, 6377, 6379, 8080, 9090]);
// Ranges never chosen: local SFU/web ports, the default gossip range, the
// default mediasoup RTC range.
const RESERVED_RANGES = [[3000, 3999], [4100, 4199], [40000, 40100]];

function isReserved(port) {
  if (RESERVED_PORTS.has(port)) return true;
  return RESERVED_RANGES.some(([lo, hi]) => port >= lo && port <= hi);
}

// ── Process registry / backstop ────────────────────────────────────────

const live = new Set();
const tempDirs = new Set();
function killAllLive() {
  for (const child of live) {
    try { child.kill('SIGKILL'); } catch (_) { /* gone */ }
  }
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
}
process.on('exit', killAllLive);
// A signal to the test process itself (runner timeout, Ctrl-C) skips the
// 'exit' hook; kill the children, then die with the conventional code.
let signalHooked = false;
function hookSignals() {
  if (signalHooked) return;
  signalHooked = true;
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(sig, () => { killAllLive(); process.exit(code); });
  }
}

function track(child) {
  hookSignals();
  live.add(child);
  child.once('exit', () => live.delete(child));
  child._closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  return child;
}

// ── Ports ──────────────────────────────────────────────────────────────

/** True when nothing listens on `port` (TCP, all interfaces). */
function isTcpPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen({ port, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/** A TCP port the OS considers free now (bound to 0, read, closed). */
async function freeTcpPort() {
  for (let i = 0; i < 20; i++) {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.once('error', reject);
      srv.listen({ port: 0, exclusive: true }, () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
    });
    if (!isReserved(port)) return port;
  }
  throw new Error('could not find a free TCP port');
}

/** A UDP port the OS considers free now (bound to 0, read, closed). */
async function freeUdpPort() {
  for (let i = 0; i < 20; i++) {
    const port = await new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      sock.once('error', reject);
      sock.bind(0, () => {
        const p = sock.address().port;
        sock.close(() => resolve(p));
      });
    });
    if (!isReserved(port)) return port;
  }
  throw new Error('could not find a free UDP port');
}

/**
 * The cluster (gossip) TCP port is not configurable by env: src/app.js
 * loadConfig derives it as `cluster.baseClusterPort` (config.json, default
 * 4100) + (PORT - 3000). Pick PORT so that PORT and the derived port are
 * both free. Candidates come from 20000-29999, which keeps the derived port
 * (PORT + 1100 with the shipped config) below the OS ephemeral range.
 */
function clusterPortFor(sfuPort) {
  let base = 4100;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config.json'), 'utf8'));
    if (cfg.cluster && Number.isInteger(cfg.cluster.baseClusterPort)) base = cfg.cluster.baseClusterPort;
  } catch (_) { /* default */ }
  return base + (sfuPort - 3000);
}

async function pickSfuPorts(avoid = new Set()) {
  for (let i = 0; i < 200; i++) {
    const port = 20000 + Math.floor(Math.random() * 10000);
    const cluster = clusterPortFor(port);
    if (isReserved(port) || isReserved(cluster) || avoid.has(port) || avoid.has(cluster)) continue;
    if (cluster < 1024 || cluster > 65535) continue;
    if (await isTcpPortFree(port) && await isTcpPortFree(cluster)) return { port, clusterPort: cluster };
  }
  throw new Error('could not find a free SFU port whose derived cluster port is also free');
}

/**
 * Every port the server binds with one mediasoup worker: HTTP (PORT), the
 * derived cluster port, WEB_PORT, and the worker's RTC UDP and TCP ports.
 * Plus a port nothing listens on, for pointing REDIS_URL at a dead Redis.
 */
async function allocateServerPorts() {
  const taken = new Set();
  const { port, clusterPort } = await pickSfuPorts(taken);
  taken.add(port); taken.add(clusterPort);
  const distinctTcp = async () => {
    for (;;) {
      const p = await freeTcpPort();
      if (!taken.has(p)) { taken.add(p); return p; }
    }
  };
  const webPort = await distinctTcp();
  const rtcTcpPort = await distinctTcp();
  const closedPort = await distinctTcp();
  let rtcUdpPort;
  for (;;) {
    rtcUdpPort = await freeUdpPort();
    if (!taken.has(rtcUdpPort)) break;
  }
  return { port, clusterPort, webPort, rtcUdpPort, rtcTcpPort, closedPort };
}

// ── Temp dirs ──────────────────────────────────────────────────────────

function makeTempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `lvs-${label}-`));
  tempDirs.add(dir);
  return dir;
}

function removeDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  tempDirs.delete(dir);
}

// ── Child output capture ───────────────────────────────────────────────

function captureLines(child) {
  const lines = [];
  for (const stream of [child.stdout, child.stderr]) {
    let partial = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      partial += chunk;
      const parts = partial.split('\n');
      partial = parts.pop();
      for (const l of parts) if (l.trim()) lines.push(l);
    });
    stream.on('end', () => { if (partial.trim()) lines.push(partial); partial = ''; });
  }
  return lines;
}

/** Parsed view of one log line: pino JSON, or a raw console line. */
function parseLine(line) {
  if (line.startsWith('{')) {
    try {
      const j = JSON.parse(line);
      if (j && typeof j === 'object') return { json: j, level: j.level, msg: String(j.msg || '') };
    } catch (_) { /* raw */ }
  }
  return { json: null, level: null, msg: line };
}

/**
 * Resolve { code, signal } once the child has exited AND its stdio has
 * closed (so every log line is captured), or null after `ms`.
 */
function waitForExit(child, ms) {
  if (!child._closed) {
    child._closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  }
  if (child._closedResult) return Promise.resolve(child._closedResult);
  let timer;
  return Promise.race([
    child._closed.then((r) => { child._closedResult = r; return r; }),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function killHard(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGKILL'); } catch (_) { return; }
  await waitForExit(child, 5000);
}

// ── Redis ──────────────────────────────────────────────────────────────

/** Absolute path of `redis-server` on PATH, or null. */
function findRedisServer() {
  const r = spawnSync('redis-server', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (r.error || r.status !== 0) return null;
  return 'redis-server';
}

function redisPing(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    let buf = '';
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('error', () => done(false));
    sock.once('connect', () => sock.write('PING\r\n'));
    sock.on('data', (d) => { buf += d; if (buf.includes('PONG')) done(true); });
  });
}

/**
 * Start a throwaway redis-server on a free loopback port: no RDB, no AOF,
 * working dir in its own temp dir. Resolves { port, url, stop() }.
 */
async function startRedis() {
  const dir = makeTempDir('boot-smoke-redis');
  const port = await freeTcpPort();
  const child = track(spawn('redis-server', [
    '--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no',
    '--dir', dir, '--protected-mode', 'yes',
  ], { stdio: ['ignore', 'pipe', 'pipe'] }));
  const lines = captureLines(child);
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      if (!(await waitForExit(child, 3000))) await killHard(child);
    }
    removeDir(dir);
  };
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    if (await redisPing(port)) return { port, url: `redis://127.0.0.1:${port}`, stop };
    await sleep(100);
  }
  await stop();
  throw new Error(`throwaway redis-server did not answer PING on ${port}:\n${lines.slice(-20).join('\n')}`);
}

// ── Server ─────────────────────────────────────────────────────────────

// Environment the child inherits from the test process; everything else is
// set explicitly so a developer's shell (REDIS_URL, NODE_ID, SEED_NODES,
// INSECURE_DEV_MODE, LOG_PRETTY, OTLP_*) cannot change what is tested.
const INHERITED_ENV = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'SystemRoot', 'MEDIASOUP_WORKER_BIN'];

/**
 * Spawn `node src/server.js` with a single-node configuration.
 * @param {object} opts
 * @param {object} opts.ports  - from allocateServerPorts()
 * @param {string} opts.redisUrl
 * @param {object} [opts.env]  - extra / overriding env
 * @param {boolean} [opts.processGroup=false] - start the server as the
 *        leader of its own process group, so `signalGroup()` can deliver a
 *        signal to it and its mediasoup-worker children at once (what a
 *        terminal Ctrl-C does)
 * @returns {{ child, lines, baseUrl, wsUrl, tmpDir, tail(n), signalGroup(sig), stop() }}
 */
function startServer({ ports, redisUrl, env = {}, processGroup = false }) {
  const tmpDir = makeTempDir('boot-smoke');
  const sub = (name) => { const d = path.join(tmpDir, name); fs.mkdirSync(d); return d; };
  const childEnv = {};
  for (const k of INHERITED_ENV) if (process.env[k] !== undefined) childEnv[k] = process.env[k];
  Object.assign(childEnv, {
    NODE_ID: 'boot-smoke',
    PORT: String(ports.port),
    WEB_PORT: String(ports.webPort),
    SEED_NODES: '', // empty string = single node; unset falls back to config.json seeds
    REDIS_URL: redisUrl,
    MEDIASOUP_WORKERS: '1',
    MEDIASOUP_RTC_PORT: String(ports.rtcUdpPort),
    MEDIASOUP_RTC_TCP_PORT: String(ports.rtcTcpPort),
    MEDIASOUP_ANNOUNCED_IP: '127.0.0.1',
    RECORDING_DIR: sub('recordings'),
    HLS_DIR: sub('hls'),
    THUMBNAIL_DIR: sub('thumbnails'),
    TAP_TMP_DIR: sub('taps'),
    LOG_LEVEL: 'info',
    DRAIN_TIMEOUT_MS: '3000',
    SHUTDOWN_TEARDOWN_MS: '8000',
  }, env);
  const child = track(spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: processGroup,
  }));
  const lines = captureLines(child);
  const tail = (n = 60) => lines.slice(-n).join('\n');
  const signalGroup = (sig) => process.kill(-child.pid, sig);
  const stop = async () => {
    const workers = workerPids(lines);
    await killHard(child);
    // Backstop: a worker whose parent was SIGKILLed exits on its own when
    // its control channel closes; give it a moment, then make sure.
    await waitForPidsGone(workers, 3000);
    for (const pid of workers) if (pidAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch (_) { /* gone */ } }
    removeDir(tmpDir);
  };
  return {
    child, lines, tail, tmpDir, signalGroup, stop,
    baseUrl: `http://127.0.0.1:${ports.port}`,
    wsUrl: `ws://127.0.0.1:${ports.port}`,
  };
}

// ── Worker processes ───────────────────────────────────────────────────

/** mediasoup-worker pids the server logged ("worker initialized"). */
function workerPids(lines) {
  const pids = [];
  for (const line of lines) {
    const p = parseLine(line);
    if (p.json && p.msg === 'worker initialized' && Number.isInteger(p.json.pid)) pids.push(p.json.pid);
  }
  return pids;
}

/** True while a process with `pid` exists (signal 0 probe). */
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** Resolve the pids still alive after waiting up to `ms` for all to exit. */
async function waitForPidsGone(pids, ms) {
  const deadline = Date.now() + ms;
  let alive = pids.filter(pidAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await sleep(50);
    alive = alive.filter(pidAlive);
  }
  return alive;
}

// ── Stage WebSocket ────────────────────────────────────────────────────

/**
 * Open the stage WebSocket for `arn` and subscribe with `token`. Resolves
 * once the server answers `subscribed`. `frames` collects every JSON frame;
 * `closed` resolves { code, reason } when the socket closes.
 */
async function openStageSocket(wsUrl, arn, token, { timeoutMs = 5000 } = {}) {
  const { WebSocket } = require('ws');
  const ws = new WebSocket(`${wsUrl}/api/channels/${encodeURIComponent(arn)}/ws`);
  const frames = [];
  const closed = new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: String(reason) })));
  ws.on('message', (raw) => { try { frames.push(JSON.parse(raw.toString())); } catch (_) { /* not JSON */ } });
  ws.on('error', () => { /* surfaced through `closed` / the subscribe timeout */ });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stage socket did not open')), timeoutMs);
    ws.once('open', () => { clearTimeout(timer); resolve(); });
    ws.once('close', () => { clearTimeout(timer); reject(new Error('stage socket closed before open')); });
  });
  ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'shutdown-observer', token }));
  const waitForFrame = async (type, ms = timeoutMs) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const f = frames.find((x) => x && x.type === type);
      if (f) return f;
      if (Date.now() >= deadline) return null;
      await sleep(20);
    }
  };
  const sub = await waitForFrame('subscribed');
  if (!sub) {
    ws.terminate();
    throw new Error(`stage socket never subscribed; frames: ${JSON.stringify(frames)}`);
  }
  return { ws, frames, closed, waitForFrame, close: () => { try { ws.terminate(); } catch (_) { /* gone */ } } };
}

// ── HTTP ───────────────────────────────────────────────────────────────

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 5000 } = {}) {
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

/**
 * Poll `url` until `accept(response)` is true or the deadline passes.
 * Stops early (resolving null) if `child` exits. Resolves the last response.
 */
async function pollUntil(url, accept, { deadlineMs = 20_000, intervalMs = 150, child } = {}) {
  const deadline = Date.now() + deadlineMs;
  let last = null;
  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) return { ok: false, last, exited: true };
    try {
      last = await request(url, { timeoutMs: 2000 });
      if (accept(last)) return { ok: true, last };
    } catch (_) { /* not listening yet */ }
    await sleep(intervalMs);
  }
  return { ok: false, last, exited: false };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Log checks ─────────────────────────────────────────────────────────

/**
 * Lines that indicate a crash or an error: pino level >= 50, a raw
 * console line from distributed-core's logger at ERROR, or any mention of
 * an uncaught exception / unhandled rejection. `exemptions` is a list of
 * { prefix, reason }; a line whose message starts with `prefix` is allowed.
 */
function errorLines(lines, exemptions = []) {
  const out = [];
  for (const line of lines) {
    const p = parseLine(line);
    const bad = (p.json && typeof p.level === 'number' && p.level >= 50)
      || /^\[(ERROR|FATAL)\]/.test(line)
      || /uncaught ?exception|unhandled ?rejection/i.test(line);
    if (!bad) continue;
    if (exemptions.some((e) => p.msg.startsWith(e.prefix))) continue;
    out.push(line);
  }
  return out;
}

/** Index of the first line whose pino msg (or raw text) starts with `prefix`, or -1. */
function indexOfMsg(lines, prefix) {
  return lines.findIndex((l) => parseLine(l).msg.startsWith(prefix));
}

module.exports = {
  REPO_ROOT,
  allocateServerPorts,
  clusterPortFor,
  errorLines,
  findRedisServer,
  freeTcpPort,
  indexOfMsg,
  killHard,
  makeTempDir,
  openStageSocket,
  parseLine,
  pidAlive,
  pollUntil,
  removeDir,
  request,
  sleep,
  startRedis,
  startServer,
  waitForExit,
  waitForPidsGone,
  workerPids,
};
