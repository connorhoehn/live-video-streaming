'use strict';
// Ports derived from PORT, and the variables that override them.
//
// Local multi-node setups change only PORT, so for 3000..3055 each node gets
// its own 1000-port RTC range: 10000 + (PORT - 3000) * 1000 up to +999. Above
// 3055 that formula leaves the 16-bit port space and below 3000 it goes
// negative, so any other PORT uses 10000-10999 (mediasoup skips ports already
// taken, so nodes on one host can share it).

const FIRST_MAPPED_PORT = 3000;
const LAST_MAPPED_PORT = 3055;
const MAX_PORT = 65535;

function portFromEnv(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PORT) {
    throw new Error(`${name}=${raw} is not a port number (1-${MAX_PORT})`);
  }
  return n;
}

/**
 * The port range mediasoup workers use for transports without a fixed port.
 * @returns {{ min: number, max: number, source: 'env'|'port'|'fallback' }}
 */
function resolveRtcPortRange(sfuPort, env = process.env) {
  const min = portFromEnv(env, 'MEDIASOUP_MIN_PORT');
  const max = portFromEnv(env, 'MEDIASOUP_MAX_PORT');
  if (min !== null || max !== null) {
    if (min === null || max === null) {
      throw new Error('MEDIASOUP_MIN_PORT and MEDIASOUP_MAX_PORT must be set together');
    }
    if (min > max) throw new Error(`MEDIASOUP_MIN_PORT (${min}) is above MEDIASOUP_MAX_PORT (${max})`);
    return { min, max, source: 'env' };
  }
  if (sfuPort >= FIRST_MAPPED_PORT && sfuPort <= LAST_MAPPED_PORT) {
    const base = 10000 + (sfuPort - FIRST_MAPPED_PORT) * 1000;
    return { min: base, max: Math.min(base + 999, MAX_PORT), source: 'port' };
  }
  return { min: 10000, max: 10999, source: 'fallback' };
}

/** The gossip port: CLUSTER_PORT, else baseClusterPort + (PORT - 3000). */
function resolveClusterPort(sfuPort, baseClusterPort = 4100, env = process.env) {
  const fromEnv = portFromEnv(env, 'CLUSTER_PORT');
  if (fromEnv !== null) return fromEnv;
  const port = baseClusterPort + (sfuPort - FIRST_MAPPED_PORT);
  if (port < 1 || port > MAX_PORT) {
    throw new Error(`PORT=${sfuPort} gives gossip port ${port}, which is not valid: set CLUSTER_PORT`);
  }
  return port;
}

module.exports = { resolveRtcPortRange, resolveClusterPort };
