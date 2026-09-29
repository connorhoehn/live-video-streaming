'use strict';
/**
 * The Node process's CPU as a RATE: percent of one core over the interval
 * since the previous sample.
 *
 * `process.cpuUsage()` is cumulative microseconds since the process started.
 * The health payloads used to report `(user + system) / 10000` capped at 100
 * — cumulative CPU seconds ×100 — so after one second of total CPU time it
 * read `cpu: 100` forever, whether the process was idle or pegged
 * (realtime-examples shelf audit C4).
 *
 * The first sample covers the whole life of the process (the same numbers,
 * divided by uptime). Samples closer together than `minWindowMs` reuse the
 * previous reading instead of dividing noise by a tiny interval. Values can
 * exceed 100 on a multi-threaded process (libuv pool, GC threads); they are
 * not capped, because a cap hides exactly the case worth seeing.
 *
 * This is the Node process only; mediasoup workers are separate processes
 * with their own `worker.getResourceUsage()`.
 */

function createCpuRateSampler({
  cpuUsage = () => process.cpuUsage(),
  hrtimeMs = () => Number(process.hrtime.bigint()) / 1e6,
  uptimeMs = () => process.uptime() * 1000,
  minWindowMs = 250,
} = {}) {
  let last = null; // { cpuUs, atMs }
  let lastReading = null; // { percent, windowMs }

  return function sample() {
    const u = cpuUsage();
    const cpuUs = u.user + u.system;
    const atMs = hrtimeMs();
    if (!last) {
      const windowMs = Math.max(1, uptimeMs());
      last = { cpuUs, atMs };
      lastReading = { percent: round2((cpuUs / 1000 / windowMs) * 100), windowMs: Math.round(windowMs) };
      return lastReading;
    }
    const windowMs = atMs - last.atMs;
    if (windowMs < minWindowMs && lastReading) return lastReading;
    const percent = round2((Math.max(0, cpuUs - last.cpuUs) / 1000 / windowMs) * 100);
    last = { cpuUs, atMs };
    lastReading = { percent, windowMs: Math.round(windowMs) };
    return lastReading;
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * The process-wide sampler every health payload reads, so they share one
 * window instead of each dividing by its own.
 */
const sampleProcessCpu = createCpuRateSampler();

module.exports = { createCpuRateSampler, sampleProcessCpu };
