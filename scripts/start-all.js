/**
 * start-all.js — Boot a 3-node distributed-core SFU cluster locally.
 *
 * Each SFU node discovers peers via SEED_NODES. sfu1 is the seed for sfu2
 * and sfu3; sfu1 seeds itself so the first node forms a 1-member cluster
 * immediately and the others join once they start.
 *
 * Ports:
 *   sfu1: HTTP 3001, cluster gossip 4101
 *   sfu2: HTTP 3002, cluster gossip 4102
 *   sfu3: HTTP 3003, cluster gossip 4103
 *
 * Admin dashboard (IS_DASHBOARD=true): http://localhost:2020
 * Redis must be running at REDIS_URL (default redis://localhost:6377)
 */

const { spawn } = require('child_process');
const path = require('path');

console.log('🚀 Starting live-video-streaming (distributed-core mode)…\n');

const processes = [];
const running = new Set(); // names of nodes whose process is still up

const colors = {
  sfu1: '\x1b[32m',  // Green
  sfu2: '\x1b[33m',  // Yellow
  sfu3: '\x1b[35m',  // Magenta
  reset: '\x1b[0m',
};

function createLogger(name, color) {
  return (data) => {
    const ts = new Date().toISOString().substr(11, 8);
    data.toString().split('\n').filter(l => l.trim()).forEach(line => {
      console.log(`${color}[${ts}] [${name.toUpperCase()}]${colors.reset} ${line}`);
    });
  };
}

function startProcess(name, command, args, env = {}) {
  console.log(`Starting ${name}…`);
  const child = spawn(command, args, {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, ...env },
    stdio: 'pipe',
  });
  const logger = createLogger(name, colors[name] || colors.reset);
  child.stdout.on('data', logger);
  child.stderr.on('data', logger);
  // Without a listener a failed spawn would crash this script.
  child.on('error', (err) => { running.delete(name); logger(`failed to start: ${err.message}`); });
  child.on('close', (code) => {
    running.delete(name);
    console.log(`${colors[name] || ''}[${name.toUpperCase()}] exited ${code}${colors.reset}`);
  });
  processes.push(child);
  running.add(name);
  return child;
}

// sfu1 seeds itself; sfu2+sfu3 point at sfu1 as seed.
const SEED_NODES_SFU1 = 'localhost:4101';
const SEED_NODES_SFU2 = 'localhost:4101';
const SEED_NODES_SFU3 = 'localhost:4101';

startProcess('sfu1', 'node', ['src/server.js'], {
  NODE_ID: 'sfu1',
  PORT: '3001',
  SEED_NODES: SEED_NODES_SFU1,
  IS_DASHBOARD: 'true',
});

setTimeout(() => {
  startProcess('sfu2', 'node', ['src/server.js'], {
    NODE_ID: 'sfu2',
    PORT: '3002',
    SEED_NODES: SEED_NODES_SFU2,
  });
}, 2000);

setTimeout(() => {
  startProcess('sfu3', 'node', ['src/server.js'], {
    NODE_ID: 'sfu3',
    PORT: '3003',
    SEED_NODES: SEED_NODES_SFU3,
  });
}, 4000);

setTimeout(() => {
  const down = ['sfu1', 'sfu2', 'sfu3'].filter((name) => !running.has(name));
  console.log(down.length === 0
    ? '\n🎉 All nodes started!'
    : `\n❌ Not running: ${down.join(', ')} (see its output above)`);
  console.log('🚀 SFU1: http://localhost:3001/api/health');
  console.log('🚀 SFU2: http://localhost:3002/api/health');
  console.log('🚀 SFU3: http://localhost:3003/api/health');
  console.log('📊 Cluster: http://localhost:3001/api/visualization');
  console.log('🌐 Dashboard: http://localhost:2020');
  console.log('\nPress Ctrl+C to stop all nodes\n');
}, 7000);

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\n🛑 Stopping all nodes…');
  processes.forEach(p => p.kill('SIGTERM'));
  setTimeout(() => { console.log('✅ Done'); process.exit(0); }, 2000);
});
process.on('SIGTERM', () => {
  processes.forEach(p => p.kill('SIGTERM'));
  process.exit(0);
});
