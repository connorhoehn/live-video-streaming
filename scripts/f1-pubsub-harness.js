#!/usr/bin/env node
// f1-pubsub-harness.js — cluster-level validator for the F1 redesign
// (PubSubManager subscriber-aware fan-out, snapshot-vs-delta watermark
// separation). Targets sfu-dev EKS.
//
// Why this exists:
//   Original F1 (`dcore 4780b0f8`) silently regressed cross-pod CRDT
//   entity-registry propagation at ≥4 pods. The bug presented as one
//   pod claiming a channel and other pods returning 503
//   `{"error":"no owner pod available"}` on /api/route/:arn. F1's unit
//   tests pre-subscribed before snapshot exchange — the cluster boot
//   path does not — and so the regression survived all in-process
//   tests AND a 3-pod rolling restart. See
//   `~/.claude/projects/.../memory/f1_pubsub_subscriber_aware_regression.md`
//   for the postmortem.
//
// This harness proves the cluster-level invariant the unit tests can't:
// "when pods boot at varying times, subscribe to the entity-registry
// topic at varying times, and one pod publishes an entity claim, every
// other pod must see it within the gossip-convergence window."
//
// Scenarios:
//   1. Steady-state propagation. 5 pods stable for ≥60s. Claim a
//      channel via one pod; within 5s every other pod's /api/route/:arn
//      must return ownerNodeId == claimer (not 503).
//   2. Boot-order race. Force-delete one pod, wait until it reports
//      Ready AND its /api/nodes shows all 5 peers, THEN immediately
//      claim a channel FROM the freshly-booted pod. Within 8s every
//      other pod must route to the freshly-booted pod. This is the
//      exact path F1 broke: the new pod's seq-0 snapshot races its
//      entity-registry subscribe call.
//   3. Rolling restart. `kubectl rollout restart` the statefulset.
//      Wait until all 5 Ready. Claim a channel during the last 30s of
//      the convergence window (the workload pattern that broke
//      wave6-fix8). Assert routing works on every pod within 10s.
//
// Usage:
//   ADMIN_TOKEN=$(kubectl -n live-streaming get secret admin-token \
//     -o jsonpath='{.data.token}' | base64 -d) \
//     node scripts/f1-pubsub-harness.js \
//       --context arn:aws:eks:us-east-1:123456789012:cluster/sfu-dev \
//       [--ns live-streaming] [--sts sfu] [--expected-pods 5] \
//       [--scenario steady|boot|rolling|all]
//
//   node scripts/f1-pubsub-harness.js --dry-run --context test-context
//     (skips kubectl exec — exercises arg parsing + pod discovery only)
//
// Exit codes:
//   0  all scenarios passed
//   1  fatal (bad args, missing env)
//   2  one or more scenarios FAILED
//   3  cluster shape unsuitable (e.g. fewer pods than --expected-pods)

const { execSync } = require('child_process');
const fs = require('fs');

// -------- arg parsing --------------------------------------------------------

function arg(flag, defValue) {
  const i = process.argv.indexOf(flag);
  return i < 0 ? defValue : process.argv[i + 1];
}
function hasFlag(flag) { return process.argv.includes(flag); }

const NS = arg('--ns', 'live-streaming');
const CTX = arg('--context', process.env.KUBECTL_CONTEXT || '');
const CTX_FLAG = CTX ? `--context=${CTX}` : '';
const STS = arg('--sts', 'sfu');
const EXPECTED_PODS = Number(arg('--expected-pods', 5));
const SCENARIO = arg('--scenario', 'all'); // steady | boot | rolling | all
const STEADY_HOLD_SEC = Number(arg('--steady-hold', 60));
const STEADY_PROPAGATION_SEC = Number(arg('--steady-window', 5));
const BOOT_PROPAGATION_SEC = Number(arg('--boot-window', 8));
const ROLLING_PROPAGATION_SEC = Number(arg('--rolling-window', 10));
const ROLLING_TAIL_SEC = Number(arg('--rolling-tail', 30));
const POD_READY_TIMEOUT_SEC = Number(arg('--ready-timeout', 120));
const ROLLOUT_TIMEOUT_SEC = Number(arg('--rollout-timeout', 300));
const DRY_RUN = hasFlag('--dry-run');
const REPORT_DIR = arg('--report-dir', '/tmp');

const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN && !DRY_RUN) {
  console.error('ADMIN_TOKEN env required (kubectl -n', NS, 'get secret admin-token -o jsonpath="{.data.token}" | base64 -d)');
  process.exit(1);
}
if (!CTX) {
  console.error('--context flag (or KUBECTL_CONTEXT env) is required to prevent colima context drift');
  process.exit(1);
}

// -------- kubectl helpers ----------------------------------------------------

function k(args, opts = {}) {
  if (DRY_RUN) {
    // Honor only the read-only shape probes the dry-run path actually
    // needs. Everything mutating is short-circuited to a benign value.
    return '';
  }
  return execSync(`kubectl ${CTX_FLAG} ${args}`, { encoding: 'utf8', ...opts });
}

function discoverPods() {
  if (DRY_RUN) {
    // Synthesize a plausible cluster shape so downstream logic exercises.
    return Array.from({ length: EXPECTED_PODS }, (_, i) => `${STS}-${i}`);
  }
  const out = execSync(
    `kubectl ${CTX_FLAG} -n ${NS} get pods -l app=sfu --no-headers -o custom-columns=NAME:.metadata.name --field-selector=status.phase=Running`,
    { encoding: 'utf8' }
  );
  return out.trim().split('\n').filter(Boolean);
}

function podReadyLine(pod) {
  if (DRY_RUN) return { name: pod, ready: true, phase: 'Running' };
  try {
    const line = k(`-n ${NS} get pod ${pod} --no-headers -o custom-columns=NAME:.metadata.name,READY:.status.containerStatuses[0].ready,PHASE:.status.phase 2>/dev/null`).trim();
    if (!line) return null;
    const [name, ready, phase] = line.split(/\s+/);
    return { name, ready: ready === 'true', phase };
  } catch (_) { return null; }
}

async function waitForPodReady(pod, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    const info = podReadyLine(pod);
    if (info && info.ready && info.phase === 'Running') return true;
    await sleep(1000);
  }
  return false;
}

// HTTP call from inside a pod via wget. Mirrors topology-bench.js shape.
function curlExec(pod, method, path, body, contentType = 'application/json', timeoutMs = 10000) {
  if (DRY_RUN) return { status: 200, body: '{}', raw: '' };
  const args = [
    `--context=${CTX}`,
    'exec', '-n', NS, pod, '--',
    'wget', '-qO-', '-S', '--timeout=5', '--tries=1', '--content-on-error',
    '--method', method,
    '--header', `Authorization: Bearer ${ADMIN_TOKEN}`,
    '--header', `Content-Type: ${contentType}`,
  ];
  if (body != null) args.push('--body-data', body);
  args.push(`http://localhost:3001${path}`);
  try {
    const out = execSync('kubectl ' + args.map(s => `'${s.replace(/'/g, "'\\''")}'`).join(' '), { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs });
    return { status: 200, body: out, raw: '' };
  } catch (err) {
    const stderr = String(err.stderr || '');
    const m = stderr.match(/HTTP\/1\.\d (\d+)/);
    return { status: m ? Number(m[1]) : 0, body: String(err.stdout || ''), raw: stderr, timedOut: err.killed === true };
  }
}

function parseLastJson(text) {
  // `wget -S` emits headers on stderr, but body lines on stdout. Strip
  // non-JSON noise and grab the trailing object.
  const lines = String(text || '').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try { return JSON.parse(t); } catch (_) { /* fall through */ }
    }
  }
  // Fallback: try the whole body.
  try { return JSON.parse(String(text)); } catch (_) { return null; }
}

// -------- LVS API shims ------------------------------------------------------

async function createChannel(viaPod) {
  if (DRY_RUN) return `arn:dryrun:owner=${viaPod}:${Math.random().toString(36).slice(2, 10)}`;
  const r = curlExec(viaPod, 'POST', '/api/channels', '{}');
  if (r.status !== 200 && r.status !== 201) {
    throw new Error(`createChannel via ${viaPod}: HTTP ${r.status} body=${r.body}`);
  }
  const j = parseLastJson(r.body);
  if (!j || !j.arn) throw new Error(`createChannel via ${viaPod}: no arn in body=${r.body}`);
  return j.arn;
}

// Trigger a placement (claim) via a degenerate WHIP. Placement decision
// fires BEFORE the SDP parse, so a 400 here is fine — the entity-registry
// publish has already happened. See topology-bench.js comment block.
const DEGENERATE_SDP = [
  'v=0', 'o=- 1 1 IN IP4 0.0.0.0', 's=-', 't=0 0',
  'a=group:BUNDLE 0', 'a=fingerprint:sha-256 00:11:22:33',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:0', 'a=sendonly', 'a=rtpmap:111 opus/48000/2',
  'a=ice-ufrag:abc', 'a=ice-pwd:def01234567890abcdef0123456',
  'a=setup:actpass',
].join('\n');

function claimChannelFromPod(pod, arn) {
  return curlExec(pod, 'POST', `/api/channels/${encodeURIComponent(arn)}/whip`, DEGENERATE_SDP, 'application/sdp', 8000);
}

// Returns { status, ownerNodeId, errorBody } per pod.
// In DRY_RUN we stash the expected owner on the arn (encoded into the
// synthetic arn by createChannel) so probes converge — gives a clean
// PASS signal that exercises the assertion path end-to-end.
function probeRoute(pod, arn) {
  if (DRY_RUN) {
    const m = String(arn).match(/owner=([^:]+)/);
    return { status: 200, ownerNodeId: m ? m[1] : pod, errorBody: null };
  }
  const r = curlExec(pod, 'GET', `/api/route/${encodeURIComponent(arn)}`);
  if (r.status === 200) {
    const j = parseLastJson(r.body);
    return { status: 200, ownerNodeId: (j && (j.ownerNodeId || j.owner)) || null, errorBody: null };
  }
  // 5xx — capture body for the report (wget --content-on-error pulls it).
  return { status: r.status, ownerNodeId: null, errorBody: String(r.body || '').trim() || String(r.raw || '').trim() };
}

function listNodes(pod) {
  if (DRY_RUN) {
    return Array.from({ length: EXPECTED_PODS }, (_, i) => ({ id: `${STS}-${i}`, nodeId: `${STS}-${i}` }));
  }
  const r = curlExec(pod, 'GET', '/api/nodes');
  if (r.status !== 200) return null;
  return parseLastJson(r.body) || null;
}

// -------- propagation assertion ---------------------------------------------

async function awaitPropagation(arn, expectedOwner, witnesses, windowSec) {
  // Polls every 500ms; per pod, record the first wall-clock moment it
  // reports the expected owner. Returns { seenAt: { pod: secondsFromT0 },
  // failed: [pod, ...], finalStatus: { pod: {status, ownerNodeId, errorBody} } }.
  const t0 = Date.now();
  const deadline = t0 + windowSec * 1000;
  const seenAt = {};
  const finalStatus = {};
  const remaining = new Set(witnesses);

  // First probe immediately so the report captures the cold state.
  const firstPass = await Promise.all(witnesses.map(async (pod) => [pod, probeRoute(pod, arn)]));
  for (const [pod, res] of firstPass) {
    finalStatus[pod] = res;
    if (res.status === 200 && res.ownerNodeId === expectedOwner) {
      seenAt[pod] = (Date.now() - t0) / 1000;
      remaining.delete(pod);
    }
  }

  while (remaining.size > 0 && Date.now() < deadline) {
    await sleep(500);
    const probes = await Promise.all([...remaining].map(async (pod) => [pod, probeRoute(pod, arn)]));
    for (const [pod, res] of probes) {
      finalStatus[pod] = res;
      if (res.status === 200 && res.ownerNodeId === expectedOwner) {
        seenAt[pod] = (Date.now() - t0) / 1000;
        remaining.delete(pod);
      }
    }
  }

  return { seenAt, failed: [...remaining], finalStatus };
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// -------- scenarios ----------------------------------------------------------

async function scenarioSteadyState(pods) {
  console.log('\n=== Scenario 1: steady-state propagation ===');
  console.log(`[steady] pods=${pods.join(',')}; holding ${STEADY_HOLD_SEC}s for cluster quiescence...`);
  // Pick a non-leader-ish pod (sfu-2 if present, else middle).
  const claimer = pods.find(p => p.endsWith('-2')) || pods[Math.floor(pods.length / 2)];
  const witnesses = pods.filter(p => p !== claimer);

  if (!DRY_RUN) await sleep(STEADY_HOLD_SEC * 1000);
  let arn, claimResult;
  try {
    arn = await createChannel(claimer);
  } catch (err) {
    console.error(`[steady] createChannel failed: ${err.message}`);
    return { name: 'steady-state', pass: false, error: err.message };
  }
  console.log(`[steady] claimer=${claimer} arn=${arn} — firing WHIP claim...`);
  const claimT0 = Date.now();
  claimResult = claimChannelFromPod(claimer, arn);
  console.log(`[steady] WHIP returned HTTP ${claimResult.status} in ${Date.now() - claimT0}ms — waiting up to ${STEADY_PROPAGATION_SEC}s for fan-out...`);

  const propagation = await awaitPropagation(arn, claimer, witnesses, STEADY_PROPAGATION_SEC);
  const pass = propagation.failed.length === 0;

  return {
    name: 'steady-state',
    pass,
    claimer,
    witnesses,
    arn,
    claimMs: Date.now() - claimT0,
    propagation,
  };
}

async function scenarioBootOrderRace(pods) {
  console.log('\n=== Scenario 2: boot-order race ===');
  // Pick sfu-3 if present (the spec example), else pick the last pod.
  const victim = pods.find(p => p.endsWith('-3')) || pods[pods.length - 1];
  console.log(`[boot] victim=${victim} — force-deleting...`);
  if (!DRY_RUN) {
    try {
      k(`-n ${NS} delete pod ${victim} --grace-period=0 --force 2>&1`, { stdio: 'pipe' });
    } catch (err) {
      console.error(`[boot] delete failed: ${err.message}`);
      return { name: 'boot-order-race', pass: false, error: err.message };
    }
  }
  const killT0 = Date.now();

  console.log(`[boot] waiting for ${victim} to come back Ready (timeout ${POD_READY_TIMEOUT_SEC}s)...`);
  const readyOk = await waitForPodReady(victim, POD_READY_TIMEOUT_SEC);
  if (!readyOk) {
    console.error(`[boot] ${victim} never reached Ready within ${POD_READY_TIMEOUT_SEC}s`);
    return { name: 'boot-order-race', pass: false, error: 'pod never ready' };
  }
  const readyAt = (Date.now() - killT0) / 1000;
  console.log(`[boot] ${victim} Ready at t+${readyAt.toFixed(1)}s; waiting for its /api/nodes to show all ${EXPECTED_PODS}...`);

  // Wait until the new pod itself can see all peers via gossip. This is
  // the precondition the bug needs: the pod is up, has joined membership,
  // but its CRDT subscription hasn't yet flushed.
  const nodesDeadline = Date.now() + POD_READY_TIMEOUT_SEC * 1000;
  let sawAll = false;
  let nodesAt = null;
  while (Date.now() < nodesDeadline) {
    const nodes = listNodes(victim);
    if (nodes && nodes.length >= EXPECTED_PODS) {
      sawAll = true;
      nodesAt = (Date.now() - killT0) / 1000;
      break;
    }
    await sleep(1000);
  }
  if (!sawAll) {
    console.error(`[boot] ${victim} /api/nodes never showed ${EXPECTED_PODS} peers`);
    return { name: 'boot-order-race', pass: false, error: 'membership never reached expected size' };
  }
  console.log(`[boot] ${victim} sees all ${EXPECTED_PODS} peers at t+${nodesAt.toFixed(1)}s — claiming IMMEDIATELY...`);

  // The witness set is post-recovery pods (may not equal pre-kill set if
  // the operator changed shape mid-test).
  const postPods = discoverPods();
  const witnesses = postPods.filter(p => p !== victim);

  let arn;
  try {
    arn = await createChannel(victim);
  } catch (err) {
    console.error(`[boot] createChannel failed: ${err.message}`);
    return { name: 'boot-order-race', pass: false, error: err.message };
  }
  const claimT0 = Date.now();
  const claimResult = claimChannelFromPod(victim, arn);
  console.log(`[boot] claim from ${victim} returned HTTP ${claimResult.status} in ${Date.now() - claimT0}ms — waiting up to ${BOOT_PROPAGATION_SEC}s for fan-out...`);

  const propagation = await awaitPropagation(arn, victim, witnesses, BOOT_PROPAGATION_SEC);
  const pass = propagation.failed.length === 0;

  return {
    name: 'boot-order-race',
    pass,
    victim,
    readyAtSec: readyAt,
    membershipReadyAtSec: nodesAt,
    witnesses,
    arn,
    claimMs: Date.now() - claimT0,
    propagation,
  };
}

async function scenarioRollingRestart(pods) {
  console.log('\n=== Scenario 3: rolling restart ===');
  console.log(`[rolling] issuing kubectl rollout restart statefulset/${STS}...`);
  if (!DRY_RUN) {
    try {
      k(`-n ${NS} rollout restart statefulset/${STS}`, { stdio: 'pipe' });
    } catch (err) {
      console.error(`[rolling] rollout restart failed: ${err.message}`);
      return { name: 'rolling-restart', pass: false, error: err.message };
    }
  }
  const rollT0 = Date.now();

  console.log(`[rolling] waiting for rollout to complete (timeout ${ROLLOUT_TIMEOUT_SEC}s)...`);
  if (!DRY_RUN) {
    try {
      execSync(`kubectl ${CTX_FLAG} -n ${NS} rollout status statefulset/${STS} --timeout=${ROLLOUT_TIMEOUT_SEC}s`, { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      console.error(`[rolling] rollout status reported failure/timeout: ${err.message}`);
      return { name: 'rolling-restart', pass: false, error: 'rollout did not complete' };
    }
  }
  const rolloutMs = Date.now() - rollT0;
  console.log(`[rolling] rollout complete in ${(rolloutMs / 1000).toFixed(1)}s; refreshing pod set...`);

  // After rollout, pod identities are the same (StatefulSet) but their
  // backing containers are fresh. The "last 30s of convergence" pattern
  // is the workload that broke wave6-fix8: convergence isn't binary
  // (rollout-complete != gossip+CRDT-quiesced), so we wait into the
  // tail window before claiming.
  console.log(`[rolling] holding ${ROLLING_TAIL_SEC}s into the convergence tail before claiming...`);
  if (!DRY_RUN) await sleep(ROLLING_TAIL_SEC * 1000);

  const postPods = discoverPods();
  // All post-rollout pods must be Ready before we claim.
  for (const p of postPods) {
    const ok = await waitForPodReady(p, 30);
    if (!ok) {
      console.error(`[rolling] ${p} not Ready after rollout`);
      return { name: 'rolling-restart', pass: false, error: `${p} not ready` };
    }
  }
  // Claim from one pod (sfu-0 is a fine default — first in rolling order
  // means longest "settled" since its restart).
  const claimer = postPods[0];
  const witnesses = postPods.filter(p => p !== claimer);

  let arn;
  try {
    arn = await createChannel(claimer);
  } catch (err) {
    console.error(`[rolling] createChannel failed: ${err.message}`);
    return { name: 'rolling-restart', pass: false, error: err.message };
  }
  const claimT0 = Date.now();
  const claimResult = claimChannelFromPod(claimer, arn);
  console.log(`[rolling] claim from ${claimer} returned HTTP ${claimResult.status} in ${Date.now() - claimT0}ms — waiting up to ${ROLLING_PROPAGATION_SEC}s for fan-out...`);

  const propagation = await awaitPropagation(arn, claimer, witnesses, ROLLING_PROPAGATION_SEC);
  const pass = propagation.failed.length === 0;

  return {
    name: 'rolling-restart',
    pass,
    claimer,
    witnesses,
    arn,
    rolloutMs,
    claimMs: Date.now() - claimT0,
    propagation,
  };
}

// -------- reporting ----------------------------------------------------------

function summarizeScenario(s) {
  if (s.error) {
    console.log(`  [${s.name}] FAIL — ${s.error}`);
    return;
  }
  const seen = s.propagation.seenAt;
  const failed = s.propagation.failed;
  const times = Object.values(seen).sort((a, b) => a - b);
  const verdict = s.pass ? 'PASS' : 'FAIL';
  console.log(`  [${s.name}] ${verdict}`);
  console.log(`    witnesses seen: ${Object.keys(seen).length}/${s.witnesses.length}`);
  if (times.length) {
    console.log(`    propagation: min=${times[0].toFixed(2)}s max=${times[times.length - 1].toFixed(2)}s`);
  }
  if (failed.length) {
    console.log(`    failed pods: ${failed.join(', ')}`);
    for (const p of failed) {
      const fs2 = s.propagation.finalStatus[p];
      if (fs2) {
        const body = (fs2.errorBody || '').replace(/\s+/g, ' ').slice(0, 120);
        console.log(`      ${p}: status=${fs2.status} ownerNodeId=${fs2.ownerNodeId || 'null'} body=${body}`);
      }
    }
  }
}

async function main() {
  console.log(`[f1-harness] context=${CTX || '(default)'} ns=${NS} sts=${STS} expectedPods=${EXPECTED_PODS} scenario=${SCENARIO} dryRun=${DRY_RUN}`);
  const pods = discoverPods();
  console.log(`[f1-harness] discovered ${pods.length} pods: ${pods.join(',')}`);

  if (pods.length < EXPECTED_PODS) {
    console.error(`[f1-harness] cluster shape unsuitable: have ${pods.length}, need ${EXPECTED_PODS}`);
    process.exit(3);
  }
  if (pods.length < 2) {
    console.error(`[f1-harness] need ≥2 pods to test propagation`);
    process.exit(3);
  }

  if (DRY_RUN) {
    console.log('[f1-harness] --dry-run: skipping kubectl exec and sleeps; just validating arg parsing + scenario shape');
  }

  const results = [];
  const want = (n) => SCENARIO === 'all' || SCENARIO === n;

  if (want('steady')) results.push(await scenarioSteadyState(pods));
  if (want('boot'))   results.push(await scenarioBootOrderRace(pods));
  if (want('rolling')) results.push(await scenarioRollingRestart(pods));

  console.log('\n=== SUMMARY ===');
  for (const s of results) summarizeScenario(s);

  const report = {
    timestamp: new Date().toISOString(),
    context: CTX, ns: NS, sts: STS,
    expectedPods: EXPECTED_PODS,
    discoveredPods: pods,
    scenario: SCENARIO,
    dryRun: DRY_RUN,
    results,
  };
  const reportPath = `${REPORT_DIR}/f1-pubsub-harness-${Date.now()}.json`;
  try {
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`\n[f1-harness] report → ${reportPath}`);
  } catch (err) {
    console.error(`[f1-harness] could not write report: ${err.message}`);
  }

  const anyFail = results.some(r => !r.pass);
  if (DRY_RUN) {
    // Dry-run is a smoke test of the harness itself, not a cluster
    // assertion — don't fail CI on synthetic propagation outcomes.
    console.log('[f1-harness] dry-run complete; exit 0 regardless of synthetic scenario results');
    process.exit(0);
  }
  process.exit(anyFail ? 2 : 0);
}

main().catch(err => { console.error('FATAL:', err && err.stack || err); process.exit(1); });
