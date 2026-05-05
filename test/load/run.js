#!/usr/bin/env node
'use strict';

/**
 * Sustained-load test harness: N WHIP publishers × M WHEP viewers.
 *
 * Exercises WHIP/WHEP signaling endpoints at HTTP level to measure server-side
 * capacity for transport creation, SDP processing, and consumer fanout. No
 * browser required — validates the signaling bottleneck path.
 *
 * IVS-parity target: 50 WHIP × 500 WHEP (10 viewers per publisher).
 *
 * Usage:
 *   LOAD_PUBLISHERS=50 LOAD_VIEWERS=500 node test/load/run.js
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { makeWhipOffer, makeWhepOffer } = require('./sdp-fixtures');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3901';
const NUM_PUBLISHERS = parseInt(process.env.LOAD_PUBLISHERS, 10) || 5;
const NUM_VIEWERS = parseInt(process.env.LOAD_VIEWERS, 10) || 50;
const SOAK_DURATION_S = parseInt(process.env.SOAK_DURATION_S, 10) || 60;
const RAMP_DELAY_MS = parseInt(process.env.RAMP_DELAY_MS, 10) || 50;
const CHANNEL_PREFIX = process.env.CHANNEL_PREFIX || 'loadtest';
const STREAM_KEY = process.env.STREAM_KEY || '';
const CONCURRENCY = parseInt(process.env.CONCURRENCY, 10) || 20;

const parsed = new URL(BASE_URL);
const httpModule = parsed.protocol === 'https:' ? https : http;

const results = {
  whipLatencies: [],
  whepLatencies: [],
  whipErrors: [],
  whepErrors: [],
  healthSamples: [],
};

function request(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const opts = {
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: {
        'Content-Type': 'application/sdp',
        'Content-Length': Buffer.byteLength(body),
        ...headers,
      },
    };

    const start = process.hrtime.bigint();
    const req = httpModule.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const latencyMs = Number(process.hrtime.bigint() - start) / 1e6;
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString(),
          latencyMs,
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error('timeout'));
    });
    req.write(body);
    req.end();
  });
}

function healthCheck() {
  return new Promise((resolve) => {
    const url = new URL('/api/health', BASE_URL);
    const req = httpModule.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch {
          resolve({ status: 'error' });
        }
      });
    });
    req.on('error', () => resolve({ status: 'error' }));
    req.setTimeout(5000, () => { req.destroy(); resolve({ status: 'timeout' }); });
  });
}

async function ensureChannel(arn) {
  const url = new URL(`/api/channels`, BASE_URL);
  const body = JSON.stringify({ arn, name: arn });
  return new Promise((resolve) => {
    const opts = {
      method: 'POST',
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    };
    const req = httpModule.request(opts, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(0));
    req.write(body);
    req.end();
  });
}

async function publishWhip(channelArn, index) {
  const sdp = makeWhipOffer({ channelIndex: index });
  const path = `/api/channels/${encodeURIComponent(channelArn)}/whip`;
  const headers = {};
  if (STREAM_KEY) headers['Authorization'] = `Bearer ${STREAM_KEY}`;

  try {
    const res = await request('POST', path, sdp, headers);
    if (res.status === 201) {
      results.whipLatencies.push(res.latencyMs);
      return { ok: true, location: res.headers.location, latencyMs: res.latencyMs };
    }
    results.whipErrors.push({ status: res.status, body: res.body.slice(0, 200) });
    return { ok: false, status: res.status };
  } catch (err) {
    results.whipErrors.push({ error: err.message });
    return { ok: false, error: err.message };
  }
}

async function subscribeWhep(channelArn, viewerIndex) {
  const sdp = makeWhepOffer({ viewerIndex });
  const path = `/api/channels/${encodeURIComponent(channelArn)}/whep`;
  const headers = {};
  if (STREAM_KEY) headers['Authorization'] = `Bearer ${STREAM_KEY}`;

  try {
    const res = await request('POST', path, sdp, headers);
    if (res.status === 201) {
      results.whepLatencies.push(res.latencyMs);
      return { ok: true, location: res.headers.location, latencyMs: res.latencyMs };
    }
    results.whepErrors.push({ status: res.status, body: res.body.slice(0, 200) });
    return { ok: false, status: res.status };
  } catch (err) {
    results.whepErrors.push({ error: err.message });
    return { ok: false, error: err.message };
  }
}

async function runWithConcurrency(tasks, limit) {
  const results = [];
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (idx < tasks.length) {
      const i = idx++;
      results[i] = await tasks[i]();
      if (RAMP_DELAY_MS > 0) await sleep(RAMP_DELAY_MS);
    }
  });
  await Promise.all(workers);
  return results;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const i = Math.floor(sorted.length * p);
  return sorted[Math.min(i, sorted.length - 1)];
}

function printReport() {
  const whipSorted = [...results.whipLatencies].sort((a, b) => a - b);
  const whepSorted = [...results.whepLatencies].sort((a, b) => a - b);

  console.log('\n' + '='.repeat(60));
  console.log('  LOAD TEST REPORT');
  console.log('='.repeat(60));
  console.log(`\n  Target: ${NUM_PUBLISHERS} WHIP publishers, ${NUM_VIEWERS} WHEP viewers`);
  console.log(`  Soak duration: ${SOAK_DURATION_S}s`);
  console.log(`  Base URL: ${BASE_URL}`);

  console.log('\n  WHIP (Publish) Signaling:');
  console.log(`    Success: ${results.whipLatencies.length}/${NUM_PUBLISHERS}`);
  console.log(`    Errors:  ${results.whipErrors.length}`);
  if (whipSorted.length) {
    console.log(`    P50:     ${percentile(whipSorted, 0.5).toFixed(1)}ms`);
    console.log(`    P95:     ${percentile(whipSorted, 0.95).toFixed(1)}ms`);
    console.log(`    P99:     ${percentile(whipSorted, 0.99).toFixed(1)}ms`);
    console.log(`    Max:     ${whipSorted[whipSorted.length - 1].toFixed(1)}ms`);
  }

  console.log('\n  WHEP (Subscribe) Signaling:');
  console.log(`    Success: ${results.whepLatencies.length}/${NUM_VIEWERS}`);
  console.log(`    Errors:  ${results.whepErrors.length}`);
  if (whepSorted.length) {
    console.log(`    P50:     ${percentile(whepSorted, 0.5).toFixed(1)}ms`);
    console.log(`    P95:     ${percentile(whepSorted, 0.95).toFixed(1)}ms`);
    console.log(`    P99:     ${percentile(whepSorted, 0.99).toFixed(1)}ms`);
    console.log(`    Max:     ${whepSorted[whepSorted.length - 1].toFixed(1)}ms`);
  }

  if (results.healthSamples.length) {
    const memories = results.healthSamples
      .map(h => h.memory || h.memoryPercent || 0)
      .filter(m => m > 0);
    const connections = results.healthSamples.map(h => h.connections || 0);
    console.log('\n  Health (during soak):');
    console.log(`    Samples:        ${results.healthSamples.length}`);
    if (memories.length) {
      console.log(`    Peak memory:    ${Math.max(...memories).toFixed(1)}%`);
    }
    if (connections.length) {
      console.log(`    Peak conns:     ${Math.max(...connections)}`);
    }
  }

  // Error details (first 5)
  if (results.whipErrors.length) {
    console.log('\n  WHIP Errors (first 5):');
    results.whipErrors.slice(0, 5).forEach((e, i) => {
      console.log(`    ${i + 1}. ${JSON.stringify(e)}`);
    });
  }
  if (results.whepErrors.length) {
    console.log('\n  WHEP Errors (first 5):');
    results.whepErrors.slice(0, 5).forEach((e, i) => {
      console.log(`    ${i + 1}. ${JSON.stringify(e)}`);
    });
  }

  // Pass/Fail criteria
  console.log('\n  ' + '-'.repeat(56));
  const whipSuccessRate = results.whipLatencies.length / NUM_PUBLISHERS;
  const whepSuccessRate = NUM_VIEWERS > 0 ? results.whepLatencies.length / NUM_VIEWERS : 1;
  const whepP99 = whepSorted.length ? percentile(whepSorted, 0.99) : 0;

  const checks = [
    { name: 'WHIP success rate >= 95%', pass: whipSuccessRate >= 0.95 },
    { name: 'WHEP success rate >= 95%', pass: whepSuccessRate >= 0.95 },
    { name: 'WHEP P99 latency < 3000ms', pass: whepP99 < 3000 },
  ];

  let allPass = true;
  for (const c of checks) {
    const mark = c.pass ? 'PASS' : 'FAIL';
    if (!c.pass) allPass = false;
    console.log(`  [${mark}] ${c.name}`);
  }

  console.log('\n' + '='.repeat(60));
  console.log(allPass ? '  RESULT: PASS' : '  RESULT: FAIL');
  console.log('='.repeat(60) + '\n');

  process.exitCode = allPass ? 0 : 1;
}

async function main() {
  console.log(`Load test: ${NUM_PUBLISHERS} WHIP x ${NUM_VIEWERS} WHEP against ${BASE_URL}`);
  console.log(`Soak: ${SOAK_DURATION_S}s | Ramp delay: ${RAMP_DELAY_MS}ms | Concurrency: ${CONCURRENCY}`);

  // Distribute viewers across publishers
  const viewersPerPublisher = Math.ceil(NUM_VIEWERS / NUM_PUBLISHERS);
  const channels = [];
  for (let i = 0; i < NUM_PUBLISHERS; i++) {
    channels.push(`${CHANNEL_PREFIX}-${i}`);
  }

  // Phase 1: Ensure channels exist
  console.log('\n[Phase 1] Creating channels...');
  for (const arn of channels) {
    await ensureChannel(arn);
  }
  console.log(`  Created ${channels.length} channels`);

  // Phase 2: Publish (WHIP)
  console.log(`\n[Phase 2] Publishing ${NUM_PUBLISHERS} WHIP streams...`);
  const whipTasks = channels.map((arn, i) => () => publishWhip(arn, i));
  const whipResults = await runWithConcurrency(whipTasks, CONCURRENCY);
  const whipOk = whipResults.filter(r => r && r.ok).length;
  console.log(`  ${whipOk}/${NUM_PUBLISHERS} publishers succeeded`);

  if (whipOk === 0) {
    console.error('\n  FATAL: No publishers succeeded. Aborting.');
    printReport();
    return;
  }

  // Phase 3: Subscribe (WHEP)
  console.log(`\n[Phase 3] Subscribing ${NUM_VIEWERS} WHEP viewers...`);
  const whepTasks = [];
  let viewerIdx = 0;
  for (let pubIdx = 0; pubIdx < channels.length; pubIdx++) {
    if (!whipResults[pubIdx] || !whipResults[pubIdx].ok) continue;
    const count = Math.min(viewersPerPublisher, NUM_VIEWERS - viewerIdx);
    for (let v = 0; v < count && viewerIdx < NUM_VIEWERS; v++) {
      const arn = channels[pubIdx];
      const vi = viewerIdx++;
      whepTasks.push(() => subscribeWhep(arn, vi));
    }
  }
  const whepResults = await runWithConcurrency(whepTasks, CONCURRENCY);
  const whepOk = whepResults.filter(r => r && r.ok).length;
  console.log(`  ${whepOk}/${NUM_VIEWERS} viewers succeeded`);

  // Phase 4: Soak — poll health
  console.log(`\n[Phase 4] Soak test (${SOAK_DURATION_S}s)...`);
  const soakEnd = Date.now() + SOAK_DURATION_S * 1000;
  let checkCount = 0;
  while (Date.now() < soakEnd) {
    await sleep(5000);
    const h = await healthCheck();
    results.healthSamples.push(h);
    checkCount++;
    if (checkCount % 6 === 0) {
      const elapsed = Math.round((Date.now() - (soakEnd - SOAK_DURATION_S * 1000)) / 1000);
      console.log(`  [${elapsed}s] health=${h.status || 'unknown'}, conns=${h.connections || 'N/A'}`);
    }
  }

  // Phase 5: Report
  printReport();
}

main().catch((err) => {
  console.error('Load test crashed:', err);
  process.exitCode = 1;
});
