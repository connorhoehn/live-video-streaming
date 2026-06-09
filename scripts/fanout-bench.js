#!/usr/bin/env node
//
// scripts/fanout-bench.js — multi-pod SFU fanout benchmark driver.
//
// Spawns synthetic WHIP publishers + WHEP subscribers via the in-cluster
// `wcli` pod, pinned to specific SFU pods to force cross-pod routing, and
// measures the resulting mesh-pipe + consumer fanout from each pod's
// /api/metrics endpoint. Writes a JSONL timeseries + final JSON report.
//
// Built on the audit-9 (observability) + audit-8 (test harness) findings
// in ADR-003. Replaces nothing — coexists with validate-sustained-load.sh
// which is bash-based and global. This one is scenario-driven JSON and
// targets the O(N²) cross-pod fanout specifically.
//
//   ./fanout-bench.js --scenario scripts/scenarios/hangout-smoke.json
//   ./fanout-bench.js --scenario scripts/scenarios/hangout-6peer-cross-pod.json \
//                     --report /tmp/report.json --log /tmp/samples.jsonl
//
// Exit codes:
//   0 — all assertions passed
//   1 — at least one assertion failed
//   2 — invocation error (bad scenario, missing kubectl, etc)

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { scenario: null, report: null, log: null, mode: 'smoke', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--scenario') out.scenario = argv[++i];
    else if (a === '--report') out.report = argv[++i];
    else if (a === '--log') out.log = argv[++i];
    else if (a === '--mode') out.mode = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: fanout-bench.js --scenario PATH [--report PATH] [--log PATH] [--dry-run]');
      process.exit(0);
    } else {
      console.error(`unknown arg: ${a}`);
      process.exit(2);
    }
  }
  if (!out.scenario) {
    console.error('--scenario PATH required');
    process.exit(2);
  }
  return out;
}

// ---------------------------------------------------------------------------
// kubectl helpers (sync — runs from operator machine, not in cluster)
// ---------------------------------------------------------------------------

function kubectl(args, opts = {}) {
  try {
    return execFileSync('kubectl', args, { encoding: 'utf-8', ...opts });
  } catch (err) {
    const msg = err.stderr || err.message;
    throw new Error(`kubectl ${args.join(' ')}: ${msg}`);
  }
}

function discoverPods(ns, labelSelector) {
  const out = kubectl([
    '-n', ns, 'get', 'pods',
    '-l', labelSelector,
    '-o', 'jsonpath={range .items[*]}{.metadata.name},{.status.podIP},{.status.containerStatuses[0].ready}{"\\n"}{end}',
  ]);
  return out.trim().split('\n').filter(Boolean).map((line) => {
    const [name, podIP, ready] = line.split(',');
    return { name, podIP, ready: ready === 'true' };
  });
}

function getSecret(ns, name, key) {
  const enc = kubectl(['-n', ns, 'get', 'secret', name, '-o', `jsonpath={.data.${key}}`]);
  return Buffer.from(enc, 'base64').toString('utf-8');
}

// Run a command inside the wcli pod, capturing stdout. Used for short, sync
// commands (curl, sample-IVF generation). For long-running publish/subscribe
// invocations, use spawnInPod() instead.
function execInPod(ns, podName, cmd) {
  return kubectl(['-n', ns, 'exec', podName, '--', '/bin/sh', '-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'] });
}

// Spawn a long-running command in the wcli pod and stream its stdout/stderr
// into a per-process log buffer. Returns the ChildProcess so callers can
// .kill() on teardown.
function spawnInPod(ns, podName, cmd, label) {
  const child = spawn('kubectl', ['-n', ns, 'exec', podName, '--', '/bin/sh', '-c', cmd], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.label = label;
  child.stdoutBuf = '';
  child.stderrBuf = '';
  child.stdout.on('data', (chunk) => { child.stdoutBuf += chunk.toString('utf-8'); });
  child.stderr.on('data', (chunk) => { child.stderrBuf += chunk.toString('utf-8'); });
  return child;
}

// ---------------------------------------------------------------------------
// SFU control-plane calls (issued from inside wcli pod via curl)
// ---------------------------------------------------------------------------

function urlEncodeArn(arn) {
  return encodeURIComponent(arn);
}

function createChannel(ns, wcliPod, sfuPodName, adminToken, channelName) {
  // Hit the specific SFU pod by hostname (headless service). The first WHIP
  // claim there pins ownership to that pod, which is what the scenario
  // uses to force cross-pod consumer wiring.
  const sfuUrl = `http://${sfuPodName}.sfu:3001`;
  const body = JSON.stringify({ name: channelName });
  const cmd = `curl -sSf -X POST -H 'Authorization: Bearer ${adminToken}' -H 'Content-Type: application/json' -d '${body}' ${sfuUrl}/api/channels`;
  const out = execInPod(ns, wcliPod, cmd);
  return JSON.parse(out);
}

function deleteChannel(ns, wcliPod, sfuPodName, adminToken, arn) {
  const sfuUrl = `http://${sfuPodName}.sfu:3001`;
  const enc = urlEncodeArn(arn);
  const cmd = `curl -sS -X DELETE -H 'Authorization: Bearer ${adminToken}' ${sfuUrl}/api/channels/${enc} -o /dev/null -w '%{http_code}'`;
  try {
    return execInPod(ns, wcliPod, cmd).trim();
  } catch (_) {
    return 'error';
  }
}

function fetchMetrics(ns, wcliPod, sfuPodName) {
  const cmd = `curl -sS http://${sfuPodName}.sfu:3001/api/metrics`;
  try {
    return execInPod(ns, wcliPod, cmd);
  } catch (_) {
    return '';
  }
}

function parsePromText(text, wantPrefixes) {
  const result = {};
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([0-9eE+\-.]+)/);
    if (!m) continue;
    const [, metric, labelStr, value] = m;
    if (!wantPrefixes.some((p) => metric.startsWith(p))) continue;
    const labels = labelStr ? parseLabels(labelStr) : {};
    const key = labelStr ? `${metric}${labelStr}` : metric;
    result[key] = { metric, labels, value: Number(value) };
  }
  return result;
}

function parseLabels(labelStr) {
  // labelStr like '{node_id="sfu-0",reason="viewer_bound"}'
  const out = {};
  const inner = labelStr.slice(1, -1);
  if (!inner) return out;
  for (const pair of inner.split(',')) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const k = pair.slice(0, eq).trim();
    const v = pair.slice(eq + 1).trim().replace(/^"|"$/g, '');
    out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sample IVF (generated inside the wcli pod via ffmpeg)
// ---------------------------------------------------------------------------

const SAMPLE_IVF_PATH = '/tmp/fanout-bench-sample.ivf';

function ensureSampleIvf(ns, wcliPod) {
  const check = `test -f ${SAMPLE_IVF_PATH} && echo present || echo missing`;
  const status = execInPod(ns, wcliPod, check).trim();
  if (status === 'present') return SAMPLE_IVF_PATH;
  // Generate 60s of VP8 at 320x240@15fps. Long enough that even multi-
  // minute scenarios with subscriber-startup ramp still see continuous
  // RTP — wcli publish is single-pass over the IVF, so we'd rather pad
  // than re-encode every run. 60s × 200kbps ≈ 1.5MB on tmpfs.
  const gen = `ffmpeg -hide_banner -loglevel error -f lavfi -i 'testsrc=size=320x240:rate=15:duration=60' -c:v libvpx -b:v 200k -f ivf ${SAMPLE_IVF_PATH}`;
  execInPod(ns, wcliPod, gen);
  return SAMPLE_IVF_PATH;
}

// ---------------------------------------------------------------------------
// Scenario runner
// ---------------------------------------------------------------------------

function nowMs() { return Date.now(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function run(opts) {
  const scenario = JSON.parse(fs.readFileSync(opts.scenario, 'utf-8'));
  const log = opts.log || `/tmp/fanout-bench-${scenario.name}-${Date.now()}.jsonl`;
  const report = opts.report || `/tmp/fanout-bench-${scenario.name}-${Date.now()}.json`;
  const ns = scenario.namespace;
  const sample = (event) => fs.appendFileSync(log, JSON.stringify({ ts: nowMs(), ...event }) + '\n');

  console.log(`[bench] scenario=${scenario.name} ns=${ns}`);
  console.log(`[bench] log=${log}`);

  // 1. Discover SFU + wcli pods.
  const sfuPods = discoverPods(ns, scenario.sfuLabelSelector).filter((p) => p.ready);
  if (sfuPods.length === 0) throw new Error(`no ready SFU pods in ns=${ns} matching ${scenario.sfuLabelSelector}`);
  console.log(`[bench] discovered ${sfuPods.length} SFU pods: ${sfuPods.map((p) => p.name).join(', ')}`);

  const wcliCandidates = discoverPods(ns, scenario.wcliPodSelector).filter((p) => p.ready);
  if (wcliCandidates.length === 0) throw new Error(`no ready wcli pods in ns=${ns} matching ${scenario.wcliPodSelector}`);
  const wcliPod = wcliCandidates[0].name;
  console.log(`[bench] driver wcli pod: ${wcliPod}`);

  // 2. Pull admin token.
  const adminToken = getSecret(ns, scenario.adminTokenSecret, 'token');

  if (opts.dryRun) {
    console.log('[bench] --dry-run: skipping channel creation + traffic.');
    return { dryRun: true, sfuPods, wcliPod };
  }

  // 3. Sample IVF inside the pod.
  ensureSampleIvf(ns, wcliPod);

  // 4. Resolve ownerOrdinal → pod name, fail fast if scenario references
  //    an ordinal we don't have ready.
  function podForOrdinal(ord) {
    const match = sfuPods.find((p) => p.name.endsWith(`-${ord}`));
    if (!match) throw new Error(`scenario references ownerOrdinal=${ord} but no SFU pod -${ord} is ready`);
    return match.name;
  }

  // 5. Create channels. By default one channel per publisher. When a
  //    publisher specifies `sharedChannelWith: 'pub-X'`, it reuses
  //    pub-X's channel ARN — this is how scenarios force multi-WHIP-to-
  //    one-arn cases that exercise room-affinity placement.
  const channels = {};
  const arnsToCleanup = [];
  for (const pub of scenario.publishers) {
    if (pub.sharedChannelWith) {
      const ref = channels[pub.sharedChannelWith];
      if (!ref) throw new Error(`publisher ${pub.id}: sharedChannelWith references unknown publisher ${pub.sharedChannelWith}`);
      channels[pub.id] = { ...ref, ownerPodOverride: podForOrdinal(pub.ownerOrdinal) };
      sample({ kind: 'channel.shared', pub: pub.id, sharedWith: pub.sharedChannelWith, arn: ref.arn });
      console.log(`[bench] channel ${pub.id} ⇢ shares ${pub.sharedChannelWith} (${ref.arn})`);
      continue;
    }
    const pod = podForOrdinal(pub.ownerOrdinal);
    const ch = createChannel(ns, wcliPod, pod, adminToken, `fanout-${scenario.name}-${pub.id}-${crypto.randomBytes(2).toString('hex')}`);
    channels[pub.id] = { ...ch, ownerPod: pod };
    arnsToCleanup.push({ arn: ch.arn, pod });
    sample({ kind: 'channel.created', pub: pub.id, arn: ch.arn, ownerPod: pod });
    console.log(`[bench] channel ${pub.id} → ${pod} (${ch.arn})`);
  }

  // 5b. Capture a "before" snapshot so metricDelta assertions can compute
  //     observed change rather than absolute value. Counters survive
  //     pod-lifetime, so a fresh-cluster scenario sees baseline ≈ 0; a
  //     mid-life scenario sees real baselines and deltas are meaningful.
  const baselineSnapshot = { ts: nowMs(), pods: {} };
  for (const pod of sfuPods) {
    const text = fetchMetrics(ns, wcliPod, pod.name);
    baselineSnapshot.pods[pod.name] = parsePromText(text, scenario.metrics);
  }
  sample({ kind: 'metrics.baseline', ...baselineSnapshot });

  // 6. Spawn publishers. Publisher's WHIP URL targets the pod indicated
  //    by ownerOrdinal — even for shared channels, where the WHIP may
  //    land on a pod that doesn't own the channel-owner lease (this is
  //    the room-affinity 307 path under test).
  const liveProcs = [];
  const startedAt = nowMs();
  for (const pub of scenario.publishers) {
    const targetPod = podForOrdinal(pub.ownerOrdinal);
    const ch = channels[pub.id];
    const whipUrl = `http://${targetPod}.sfu:3001/api/channels/${urlEncodeArn(ch.arn)}/whip`;
    const cmd = `wcli publish --url '${whipUrl}' --stream-key '${ch.streamKey}' --file ${SAMPLE_IVF_PATH}`;
    const proc = spawnInPod(ns, wcliPod, cmd, `publisher:${pub.id}`);
    liveProcs.push(proc);
  }
  console.log(`[bench] ${scenario.publishers.length} publishers launched.`);

  // 7. Give publishers ~3s to establish before subscribers join.
  await sleep(3000);

  // 8. Spawn subscribers.
  for (const sub of scenario.subscribers) {
    const pod = podForOrdinal(sub.ownerOrdinal);
    const ch = channels[sub.subscribesTo];
    if (!ch) throw new Error(`subscriber ${sub.id} references unknown publisher ${sub.subscribesTo}`);
    const whepUrl = `http://${pod}.sfu:3001/api/channels/${urlEncodeArn(ch.arn)}/whep`;
    // --kinds video: wcli publish is video-only, so an audio transceiver
    // in the offer would make the SFU answer with an empty audio m-line
    // (Pion rejects it as `payload type not found`).
    const cmd = `wcli subscribe --url '${whepUrl}' --duration ${scenario.durationSec}s --kinds video`;
    const proc = spawnInPod(ns, wcliPod, cmd, `subscriber:${sub.id}`);
    liveProcs.push(proc);
  }
  console.log(`[bench] ${scenario.subscribers.length} subscribers launched.`);

  // 9. Poll metrics at sampleIntervalSec until durationSec elapses.
  const metricPrefixes = scenario.metrics;
  const samples = [];
  const samplePolls = Math.max(1, Math.floor(scenario.durationSec / scenario.sampleIntervalSec));
  for (let i = 0; i < samplePolls; i += 1) {
    await sleep(scenario.sampleIntervalSec * 1000);
    const tick = { ts: nowMs(), elapsedSec: Math.floor((nowMs() - startedAt) / 1000), pods: {} };
    for (const pod of sfuPods) {
      const text = fetchMetrics(ns, wcliPod, pod.name);
      tick.pods[pod.name] = parsePromText(text, metricPrefixes);
    }
    samples.push(tick);
    sample({ kind: 'metrics', ...tick });
    process.stdout.write(`[bench] t+${tick.elapsedSec}s sampled ${Object.keys(tick.pods).length} pods\n`);
  }

  // 10. Tear down — gather subscriber stdout, kill publishers.
  const subscriberStats = {};
  for (const proc of liveProcs) {
    if (proc.label.startsWith('subscriber:')) {
      const id = proc.label.slice('subscriber:'.length);
      // wcli subscribe exits at --duration; wait for it briefly.
      await new Promise((resolve) => {
        if (proc.exitCode !== null) return resolve();
        proc.once('exit', resolve);
        setTimeout(resolve, 5000);
      });
      subscriberStats[id] = parseSubscribeStdout(proc.stdoutBuf);
      sample({
        kind: 'subscriber.result',
        id,
        stats: subscriberStats[id],
        exitCode: proc.exitCode,
        stdout: (proc.stdoutBuf || '').slice(-400),
        stderr: (proc.stderrBuf || '').slice(-400),
      });
    } else if (proc.exitCode === null) {
      try { proc.kill('SIGTERM'); } catch (_) {}
      sample({
        kind: 'publisher.result',
        id: proc.label.slice('publisher:'.length),
        exitCode: 'killed',
        stdout: (proc.stdoutBuf || '').slice(-400),
        stderr: (proc.stderrBuf || '').slice(-400),
      });
    } else {
      sample({
        kind: 'publisher.result',
        id: proc.label.slice('publisher:'.length),
        exitCode: proc.exitCode,
        stdout: (proc.stdoutBuf || '').slice(-400),
        stderr: (proc.stderrBuf || '').slice(-400),
      });
    }
  }
  await sleep(1000);
  for (const proc of liveProcs) { if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch (_) {} } }

  // 11. Delete channels.
  for (const { arn, pod } of arnsToCleanup) {
    const code = deleteChannel(ns, wcliPod, pod, adminToken, arn);
    sample({ kind: 'channel.deleted', arn, status: code });
  }

  // 12. Evaluate assertions. baselineSnapshot was captured pre-publishers
  //     so metricDelta / minMetricTotal can compute observed change.
  const finalSample = samples[samples.length - 1] || { pods: {} };
  const verdicts = evaluateAssertions(scenario, finalSample, subscriberStats, liveProcs, baselineSnapshot);

  const out = {
    scenario: scenario.name,
    startedAt,
    finishedAt: nowMs(),
    sfuPods: sfuPods.map((p) => p.name),
    wcliPod,
    channels,
    sampleCount: samples.length,
    baselineSnapshot,
    finalSnapshot: finalSample,
    subscriberStats,
    verdicts,
    pass: verdicts.every((v) => v.pass),
  };
  fs.writeFileSync(report, JSON.stringify(out, null, 2));
  console.log(`\n[bench] report → ${report}`);
  printVerdicts(verdicts);
  return out;
}

// Parse wcli subscribe stdout. Lines look like:
//   subscribe: kind=video packets=1234 bytes=56789
function parseSubscribeStdout(text) {
  const stats = {};
  for (const line of text.split('\n')) {
    const m = line.match(/kind=(\S+)\s+packets=(\d+)\s+bytes=(\d+)/);
    if (m) stats[m[1]] = { packets: Number(m[2]), bytes: Number(m[3]) };
  }
  return stats;
}

// Sum the values of a single metric label-set across every pod's snapshot.
// `metricKey` is the literal label-form prom-client emits, e.g.
// `sfu_placement_decision_total{outcome="room_affine"}` (note: prom-client
// also stamps `node_id` as a default label, so we must match against the
// LABELS object, not literal key string).
function sumLabeledMetricAcrossPods(snapshot, metricName, requiredLabels) {
  if (!snapshot || !snapshot.pods) return 0;
  let total = 0;
  for (const pod of Object.values(snapshot.pods)) {
    for (const v of Object.values(pod)) {
      if (v.metric !== metricName) continue;
      let match = true;
      for (const [k, want] of Object.entries(requiredLabels || {})) {
        if (v.labels[k] !== want) { match = false; break; }
      }
      if (match) total += Number(v.value) || 0;
    }
  }
  return total;
}

// Parse a `metric{label="value",label2="v2"}` selector string. Returns
// { metric, labels }.
function parseSelector(sel) {
  const m = sel.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{([^}]*)\})?$/);
  if (!m) return { metric: sel, labels: {} };
  const labels = {};
  if (m[3]) {
    for (const pair of m[3].split(',')) {
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim().replace(/^"|"$/g, '');
      labels[k] = v;
    }
  }
  return { metric: m[1], labels };
}

function evaluateAssertions(scenario, finalSample, subscriberStats, liveProcs, baselineSnapshot) {
  const a = scenario.assertions || {};
  const verdicts = [];

  if (a.minMembersAlive) {
    const pods = Object.keys(finalSample.pods || {});
    verdicts.push({
      name: 'minMembersAlive',
      pass: pods.length >= a.minMembersAlive,
      observed: pods.length,
      expected: `>= ${a.minMembersAlive}`,
    });
  }

  if (a.no5xxInDriver) {
    const offenders = [];
    for (const proc of liveProcs) {
      if (/HTTP\/\S+ 5\d\d|status code: 5\d\d|status=5\d\d/i.test(proc.stderrBuf + proc.stdoutBuf)) {
        offenders.push(proc.label);
      }
    }
    verdicts.push({
      name: 'no5xxInDriver',
      pass: offenders.length === 0,
      observed: offenders.length,
      expected: '0',
      offenders,
    });
  }

  // metricDelta — observed change in a metric label-set across all pods,
  // between baselineSnapshot (captured pre-publishers) and finalSample.
  // Use this when you want to know "did this counter INCREASE by at least N
  // because of what the scenario did," rather than "what's the total."
  // Shape: { 'sfu_X{outcome="room_affine"}': { minIncrease, maxIncrease } }
  if (a.metricDelta && baselineSnapshot) {
    for (const [sel, bounds] of Object.entries(a.metricDelta)) {
      const { metric, labels } = parseSelector(sel);
      const before = sumLabeledMetricAcrossPods(baselineSnapshot, metric, labels);
      const after = sumLabeledMetricAcrossPods(finalSample, metric, labels);
      const delta = after - before;
      if (bounds.minIncrease != null) {
        verdicts.push({
          name: `metricDelta(${sel}).minIncrease`,
          pass: delta >= bounds.minIncrease,
          observed: delta,
          expected: `>= ${bounds.minIncrease}`,
        });
      }
      if (bounds.maxIncrease != null) {
        verdicts.push({
          name: `metricDelta(${sel}).maxIncrease`,
          pass: delta <= bounds.maxIncrease,
          observed: delta,
          expected: `<= ${bounds.maxIncrease}`,
        });
      }
    }
  }

  // metricFinal — absolute value (sum or max across pods) at the end.
  // Shape: { 'sfu_X{label="v"}': { minTotal, maxAcrossPods } }
  if (a.metricFinal) {
    for (const [sel, bounds] of Object.entries(a.metricFinal)) {
      const { metric, labels } = parseSelector(sel);
      if (bounds.minTotal != null) {
        const total = sumLabeledMetricAcrossPods(finalSample, metric, labels);
        verdicts.push({
          name: `metricFinal(${sel}).minTotal`,
          pass: total >= bounds.minTotal,
          observed: total,
          expected: `>= ${bounds.minTotal}`,
        });
      }
      if (bounds.maxAcrossPods != null) {
        let maxV = 0;
        for (const pod of Object.values(finalSample.pods || {})) {
          for (const v of Object.values(pod)) {
            if (v.metric !== metric) continue;
            let match = true;
            for (const [k, want] of Object.entries(labels)) {
              if (v.labels[k] !== want) { match = false; break; }
            }
            if (match) maxV = Math.max(maxV, Number(v.value) || 0);
          }
        }
        verdicts.push({
          name: `metricFinal(${sel}).maxAcrossPods`,
          pass: maxV <= bounds.maxAcrossPods,
          observed: maxV,
          expected: `<= ${bounds.maxAcrossPods}`,
        });
      }
    }
  }

  if (a.minSubscribePacketsPerKind) {
    // Only count kinds the producer actually had — wcli stamps a row per
    // requested transceiver (audio,video) even when one has 0 packets
    // because the producer didn't publish that kind. Min over only the
    // non-zero kinds is the "did any media at all flow" gate; if the
    // subscriber wanted N kinds and zero flowed, that's still caught by
    // the empty-counts branch.
    const below = Object.entries(subscriberStats).filter(([, kinds]) => {
      const liveCounts = Object.values(kinds).map((k) => k.packets).filter((n) => n > 0);
      return liveCounts.length === 0 || Math.min(...liveCounts) < a.minSubscribePacketsPerKind;
    });
    verdicts.push({
      name: 'minSubscribePacketsPerKind',
      pass: below.length === 0,
      observed: `${below.length}/${Object.keys(subscriberStats).length} below threshold`,
      expected: `>= ${a.minSubscribePacketsPerKind}`,
      below: below.slice(0, 5).map(([id]) => id),
    });
  }

  return verdicts;
}

function printVerdicts(verdicts) {
  console.log('\n=== verdicts ===');
  for (const v of verdicts) {
    const mark = v.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${v.name}: observed=${JSON.stringify(v.observed)} expected=${v.expected}`);
    if (!v.pass && v.offenders) console.log(`         offenders: ${v.offenders.slice(0, 5).join(', ')}`);
    if (!v.pass && v.below) console.log(`         below: ${v.below.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

(async () => {
  const opts = parseArgs(process.argv.slice(2));

  let result = null;
  const teardownOnce = (signal) => {
    process.stderr.write(`\n[bench] received ${signal}, cleanup proceeds in finally\n`);
    process.exitCode = 130;
  };
  process.on('SIGINT', () => teardownOnce('SIGINT'));
  process.on('SIGTERM', () => teardownOnce('SIGTERM'));

  try {
    result = await run(opts);
    process.exit(result.pass ? 0 : 1);
  } catch (err) {
    console.error(`[bench] FATAL: ${err.message}`);
    if (err.stack) console.error(err.stack);
    process.exit(2);
  }
})();
