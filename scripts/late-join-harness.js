#!/usr/bin/env node
// late-join-harness.js — cluster-level validator for EntityRegistryBootstrapper
// wiring (task #96).
//
// Why this exists:
//   When a pod joins a running cluster, it boots with an empty CRDT entity
//   registry. Without EntityRegistryBootstrapper, the pod's registry is
//   populated only from gossip deltas that arrive AFTER its subscription —
//   it never sees claims that were published before it booted. This harness
//   proves the invariant: a newly-booted pod MUST see pre-existing channel
//   claims within the convergence window, not just claims made after it joined.
//
// Scenarios:
//   1. Late-join sees existing claims.
//      Claim 3 channels from sfu-2. Wait 5s steady-state. Force-delete sfu-4.
//      Wait for sfu-4 Ready + full membership convergence. Assert that within
//      10s of sfu-4 reaching Ready+converged, its /api/route/{arn} returns
//      ownerNodeId=sfu-2 for ALL 3 channels.
//
//   2. Stale-state late-joiner (two simultaneous kills).
//      With the same 3 channels still claimed by sfu-2, force-delete sfu-0
//      AND sfu-1 simultaneously. Wait for both back to Ready+converged.
//      Assert both see the same 3 channels routing to sfu-2 within 10s of
//      each pod's respective Ready+converged moment.
//
// Usage:
//   ADMIN_TOKEN=$(kubectl -n live-streaming get secret admin-token \
//     -o jsonpath='{.data.token}' | base64 -d) \
//     node scripts/late-join-harness.js \
//       --context arn:aws:eks:us-east-1:123456789012:cluster/sfu-dev \
//       [--ns live-streaming] [--sts sfu] [--expected-pods 5] \
//       [--claimer sfu-2] [--channels 3] \
//       [--scenario latejoin|stale|all]
//
//   node scripts/late-join-harness.js --dry-run --context test-context
//     (skips kubectl exec — exercises arg parsing + scenario shape only)
//
// Exit codes:
//   0  all scenarios passed
//   1  fatal (bad args, missing env)
//   2  one or more scenarios FAILED
//   3  cluster shape unsuitable (fewer pods than --expected-pods)

'use strict';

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
const CLAIMER_HINT = arg('--claimer', null);        // override default sfu-2
const CHANNEL_COUNT = Number(arg('--channels', 3)); // channels to claim in setup
const SCENARIO = arg('--scenario', 'all');          // latejoin | stale | all
const STEADY_PROPAGATION_SEC = Number(arg('--steady-window', 5));   // post-claim gossip settle
const LATEJOIN_WINDOW_SEC = Number(arg('--latejoin-window', 10));   // assert window after Ready
const STALE_WINDOW_SEC = Number(arg('--stale-window', 10));         // same for scenario 2
const POD_READY_TIMEOUT_SEC = Number(arg('--ready-timeout', 120));
const MEMBERSHIP_TIMEOUT_SEC = Number(arg('--membership-timeout', 60));
const DRY_RUN = hasFlag('--dry-run');
const REPORT_DIR = arg('--report-dir', '/tmp');

const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN && !DRY_RUN) {
  console.error(
    'ADMIN_TOKEN env required ' +
    `(kubectl -n ${NS} get secret admin-token -o jsonpath='{.data.token}' | base64 -d)`
  );
  process.exit(1);
}
if (!CTX) {
  console.error('--context flag (or KUBECTL_CONTEXT env) is required to prevent colima context drift');
  process.exit(1);
}

// -------- helpers ------------------------------------------------------------

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// -------- kubectl helpers ----------------------------------------------------

function k(args, opts = {}) {
  if (DRY_RUN) return '';
  return execSync(`kubectl ${CTX_FLAG} ${args}`, { encoding: 'utf8', ...opts });
}

function discoverPods() {
  if (DRY_RUN) {
    return Array.from({ length: EXPECTED_PODS }, (_, i) => `${STS}-${i}`);
  }
  const out = execSync(
    `kubectl ${CTX_FLAG} -n ${NS} get pods -l app=sfu --no-headers` +
    ` -o custom-columns=NAME:.metadata.name --field-selector=status.phase=Running`,
    { encoding: 'utf8' }
  );
  return out.trim().split('\n').filter(Boolean);
}

function podReadyLine(pod) {
  if (DRY_RUN) return { name: pod, ready: true, phase: 'Running' };
  try {
    const line = k(
      `-n ${NS} get pod ${pod} --no-headers` +
      ` -o custom-columns=NAME:.metadata.name,READY:.status.containerStatuses[0].ready,PHASE:.status.phase 2>/dev/null`
    ).trim();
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

// Force-delete a pod. Returns true on success.
function forceDelete(pod) {
  if (DRY_RUN) {
    console.log(`[dry-run] kubectl ${CTX_FLAG} -n ${NS} delete pod ${pod} --grace-period=0 --force`);
    return true;
  }
  try {
    k(`-n ${NS} delete pod ${pod} --grace-period=0 --force 2>&1`, { stdio: 'pipe' });
    return true;
  } catch (err) {
    console.error(`[harness] force-delete ${pod} failed: ${err.message}`);
    return false;
  }
}

// HTTP call from inside a pod via wget (--content-on-error captures 4xx/5xx bodies).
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
    const out = execSync(
      'kubectl ' + args.map(s => `'${s.replace(/'/g, "'\\''")}'`).join(' '),
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs }
    );
    return { status: 200, body: out, raw: '' };
  } catch (err) {
    const stderr = String(err.stderr || '');
    const m = stderr.match(/HTTP\/1\.\d (\d+)/);
    return {
      status: m ? Number(m[1]) : 0,
      body: String(err.stdout || ''),
      raw: stderr,
      timedOut: err.killed === true,
    };
  }
}

function parseLastJson(text) {
  const lines = String(text || '').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try { return JSON.parse(t); } catch (_) { /* fall through */ }
    }
  }
  try { return JSON.parse(String(text)); } catch (_) { return null; }
}

// -------- LVS API shims ------------------------------------------------------

async function createChannel(viaPod) {
  if (DRY_RUN) {
    return `arn:dryrun:owner=${viaPod}:${Math.random().toString(36).slice(2, 10)}`;
  }
  const r = curlExec(viaPod, 'POST', '/api/channels', '{}');
  if (r.status !== 200 && r.status !== 201) {
    throw new Error(`createChannel via ${viaPod}: HTTP ${r.status} body=${r.body}`);
  }
  const j = parseLastJson(r.body);
  if (!j || !j.arn) throw new Error(`createChannel via ${viaPod}: no arn in body=${r.body}`);
  return j.arn;
}

// Degenerate SDP — placement decision fires before SDP parse (pre-WHIP
// middleware). The 400 response is expected and does not mean the claim failed.
const DEGENERATE_SDP = [
  'v=0', 'o=- 1 1 IN IP4 0.0.0.0', 's=-', 't=0 0',
  'a=group:BUNDLE 0', 'a=fingerprint:sha-256 00:11:22:33',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:0', 'a=sendonly', 'a=rtpmap:111 opus/48000/2',
  'a=ice-ufrag:abc', 'a=ice-pwd:def01234567890abcdef0123456',
  'a=setup:actpass',
].join('\n');

function claimChannel(pod, arn) {
  return curlExec(pod, 'POST', `/api/channels/${encodeURIComponent(arn)}/whip`, DEGENERATE_SDP, 'application/sdp', 8000);
}

// Probe /api/route/{arn} from pod — returns { status, ownerNodeId, errorBody }.
// DRY_RUN synthesizes the expected owner from the arn (encoded by createChannel).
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
  return {
    status: r.status,
    ownerNodeId: null,
    errorBody: String(r.body || '').trim() || String(r.raw || '').trim(),
  };
}

function listNodes(pod) {
  if (DRY_RUN) {
    return Array.from({ length: EXPECTED_PODS }, (_, i) => ({ id: `${STS}-${i}`, nodeId: `${STS}-${i}` }));
  }
  const r = curlExec(pod, 'GET', '/api/nodes');
  if (r.status !== 200) return null;
  return parseLastJson(r.body) || null;
}

// Wait until pod reports all EXPECTED_PODS peers via /api/nodes.
// Returns { converged: bool, nodesAtSec: number (from t0), nodeCount: number }.
async function waitForMembershipConvergence(pod, t0, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    const nodes = listNodes(pod);
    if (nodes && nodes.length >= EXPECTED_PODS) {
      return { converged: true, nodesAtSec: (Date.now() - t0) / 1000, nodeCount: nodes.length };
    }
    await sleep(1000);
  }
  const nodes = listNodes(pod);
  return {
    converged: false,
    nodesAtSec: (Date.now() - t0) / 1000,
    nodeCount: nodes ? nodes.length : 0,
  };
}

// -------- propagation assertion ----------------------------------------------
//
// Polls every 500ms until all arns on the given pod resolve to expectedOwner
// (or deadline). Returns per-arn propagation time relative to probeT0.

async function awaitRoutingConvergence(arns, expectedOwner, pod, windowSec) {
  const t0 = Date.now();
  const deadline = t0 + windowSec * 1000;
  const seenAt = {};
  const finalStatus = {};
  const remaining = new Set(arns);

  // First probe immediately to capture cold state.
  for (const arn of arns) {
    const res = probeRoute(pod, arn);
    finalStatus[arn] = res;
    if (res.status === 200 && res.ownerNodeId === expectedOwner) {
      seenAt[arn] = (Date.now() - t0) / 1000;
      remaining.delete(arn);
    }
  }

  while (remaining.size > 0 && Date.now() < deadline) {
    await sleep(500);
    for (const arn of [...remaining]) {
      const res = probeRoute(pod, arn);
      finalStatus[arn] = res;
      if (res.status === 200 && res.ownerNodeId === expectedOwner) {
        seenAt[arn] = (Date.now() - t0) / 1000;
        remaining.delete(arn);
      }
    }
  }

  return {
    seenAt,
    failed: [...remaining],
    finalStatus,
  };
}

// -------- setup: claim CHANNEL_COUNT channels from claimer pod --------------
//
// Shared between both scenarios. Returns { arns, claimer }.

async function setupClaims(pods) {
  const claimer =
    CLAIMER_HINT ||
    pods.find(p => p.endsWith('-2')) ||
    pods[Math.floor(pods.length / 2)];

  console.log(`[setup] claiming ${CHANNEL_COUNT} channels from ${claimer}...`);
  const arns = [];
  for (let i = 0; i < CHANNEL_COUNT; i++) {
    let arn;
    try {
      arn = await createChannel(claimer);
    } catch (err) {
      throw new Error(`createChannel[${i}] failed: ${err.message}`);
    }
    const claimResult = claimChannel(claimer, arn);
    console.log(
      `[setup]   channel ${i + 1}/${CHANNEL_COUNT} arn=${arn} ` +
      `WHIP HTTP ${claimResult.status}`
    );
    arns.push(arn);
  }

  // Wait for steady-state gossip propagation so all pods (including sfu-4 and
  // sfu-0/sfu-1 before they're killed) have seen these claims. This validates
  // task #95 (post-start gossip fix) as a precondition.
  console.log(`[setup] waiting ${STEADY_PROPAGATION_SEC}s for steady-state gossip propagation...`);
  if (!DRY_RUN) await sleep(STEADY_PROPAGATION_SEC * 1000);

  // Sanity check: all 5 pods should already see the claims (verifies task #95).
  console.log('[setup] sanity-checking propagation across all pods...');
  const witnesses = pods.filter(p => p !== claimer);
  let sanityOk = true;
  for (const arn of arns) {
    for (const w of witnesses) {
      const res = probeRoute(w, arn);
      if (res.status !== 200 || res.ownerNodeId !== claimer) {
        console.warn(
          `[setup] WARN: sanity probe ${w} -> arn=${arn.slice(-8)} ` +
          `status=${res.status} ownerNodeId=${res.ownerNodeId || 'null'} ` +
          `(task-#95 propagation not complete — late-join results may be noisy)`
        );
        sanityOk = false;
      }
    }
  }
  if (sanityOk) {
    console.log(`[setup] sanity OK — all ${witnesses.length} witnesses already see all ${arns.length} claims`);
  }

  return { arns, claimer };
}

// -------- scenario 1: late-join sees existing claims -------------------------

async function scenarioLateJoin(pods, arns, claimer) {
  console.log('\n=== Scenario 1: late-join sees existing claims ===');

  // Pick victim: sfu-4 (the last ordinal — most likely to be the "freshest"
  // pod in a StatefulSet rolling update, and the one we're NOT using as
  // claimer). Fall back to any pod that isn't the claimer.
  const victim =
    pods.find(p => p.endsWith('-4')) ||
    pods.filter(p => p !== claimer).pop();

  if (!victim) {
    return { name: 'late-join', pass: false, error: 'could not identify victim pod' };
  }
  console.log(`[latejoin] victim=${victim} claimer=${claimer}`);
  console.log(`[latejoin] force-deleting ${victim}...`);

  const killT0 = Date.now();
  if (!forceDelete(victim)) {
    return { name: 'late-join', pass: false, error: `force-delete ${victim} failed` };
  }

  // Wait for pod to come back Ready.
  console.log(`[latejoin] waiting for ${victim} Ready (timeout ${POD_READY_TIMEOUT_SEC}s)...`);
  const readyOk = await waitForPodReady(victim, POD_READY_TIMEOUT_SEC);
  if (!readyOk) {
    return { name: 'late-join', pass: false, error: `${victim} never reached Ready within ${POD_READY_TIMEOUT_SEC}s` };
  }
  const readyAtSec = (Date.now() - killT0) / 1000;
  console.log(`[latejoin] ${victim} Ready at t+${readyAtSec.toFixed(1)}s`);

  // Wait for membership convergence (all 5 pods visible in /api/nodes).
  console.log(`[latejoin] waiting for ${victim} to see all ${EXPECTED_PODS} peers...`);
  const membership = await waitForMembershipConvergence(victim, killT0, MEMBERSHIP_TIMEOUT_SEC);
  if (!membership.converged) {
    return {
      name: 'late-join',
      pass: false,
      error: `${victim} membership never converged (saw ${membership.nodeCount}/${EXPECTED_PODS} peers)`,
      readyAtSec,
      membershipAtSec: membership.nodesAtSec,
    };
  }
  console.log(
    `[latejoin] ${victim} membership converged at t+${membership.nodesAtSec.toFixed(1)}s ` +
    `(${membership.nodeCount} peers) — probing routes...`
  );

  // T0 for the convergence assertion window starts from Ready+converged moment.
  const convergedAt = Date.now();
  const perArnResults = {};
  for (const arn of arns) {
    const result = await awaitRoutingConvergence([arn], claimer, victim, LATEJOIN_WINDOW_SEC);
    perArnResults[arn] = result;
    const pass = result.failed.length === 0;
    const firstSeen = result.seenAt[arn];
    const fs2 = result.finalStatus[arn];
    console.log(
      `[latejoin]   arn=...${arn.slice(-8)} ${pass ? 'PASS' : 'FAIL'} ` +
      `seenAt=${firstSeen != null ? firstSeen.toFixed(2) + 's' : 'NEVER'} ` +
      `finalStatus=${fs2 ? fs2.status : '?'} ownerNodeId=${fs2 ? (fs2.ownerNodeId || 'null') : '?'}`
    );
  }

  const allPassed = arns.every(arn => perArnResults[arn].failed.length === 0);

  return {
    name: 'late-join',
    pass: allPassed,
    victim,
    claimer,
    arns,
    readyAtSec,
    membershipAtSec: membership.nodesAtSec,
    membershipNodeCount: membership.nodeCount,
    assertWindowSec: LATEJOIN_WINDOW_SEC,
    perArnResults,
  };
}

// -------- scenario 2: stale-state late-joiners (simultaneous dual kill) ------

async function scenarioStaleDualKill(pods, arns, claimer) {
  console.log('\n=== Scenario 2: stale-state late-joiners (simultaneous kill of sfu-0 + sfu-1) ===');

  // Victims: sfu-0 and sfu-1. These are the "first" ordinals — they joined
  // before the channels were claimed, so their registries are stale if
  // Bootstrapper isn't wired. Must NOT be the claimer.
  const candidates = pods.filter(p => p !== claimer);
  const victim0 =
    candidates.find(p => p.endsWith('-0')) ||
    candidates[0];
  const victim1 =
    candidates.find(p => p.endsWith('-1') && p !== victim0) ||
    candidates.find(p => p !== victim0);

  if (!victim0 || !victim1) {
    return {
      name: 'stale-dual-kill',
      pass: false,
      error: 'could not identify two victim pods distinct from claimer',
    };
  }
  console.log(`[stale] victims=${victim0},${victim1} claimer=${claimer}`);
  console.log(`[stale] force-deleting both victims simultaneously...`);

  const killT0 = Date.now();
  const del0Ok = forceDelete(victim0);
  const del1Ok = forceDelete(victim1);
  if (!del0Ok || !del1Ok) {
    return {
      name: 'stale-dual-kill',
      pass: false,
      error: `force-delete failed: ${!del0Ok ? victim0 : ''} ${!del1Ok ? victim1 : ''}`.trim(),
    };
  }

  // Wait for both pods independently — track each pod's own t0 from Ready moment.
  async function trackPod(pod) {
    console.log(`[stale] waiting for ${pod} Ready (timeout ${POD_READY_TIMEOUT_SEC}s)...`);
    const readyOk = await waitForPodReady(pod, POD_READY_TIMEOUT_SEC);
    if (!readyOk) {
      return { pod, error: `${pod} never reached Ready within ${POD_READY_TIMEOUT_SEC}s` };
    }
    const readyAtSec = (Date.now() - killT0) / 1000;
    console.log(`[stale] ${pod} Ready at t+${readyAtSec.toFixed(1)}s`);

    console.log(`[stale] waiting for ${pod} to see all ${EXPECTED_PODS} peers...`);
    const membership = await waitForMembershipConvergence(pod, killT0, MEMBERSHIP_TIMEOUT_SEC);
    if (!membership.converged) {
      return {
        pod,
        error: `${pod} membership never converged (saw ${membership.nodeCount}/${EXPECTED_PODS})`,
        readyAtSec,
        membershipAtSec: membership.nodesAtSec,
      };
    }
    console.log(
      `[stale] ${pod} membership converged at t+${membership.nodesAtSec.toFixed(1)}s ` +
      `(${membership.nodeCount} peers) — probing routes...`
    );

    // Assert all arns route to claimer within window from this pod's converged moment.
    const perArnResults = {};
    for (const arn of arns) {
      const result = await awaitRoutingConvergence([arn], claimer, pod, STALE_WINDOW_SEC);
      perArnResults[arn] = result;
      const pass = result.failed.length === 0;
      const firstSeen = result.seenAt[arn];
      const fs2 = result.finalStatus[arn];
      console.log(
        `[stale]   ${pod} arn=...${arn.slice(-8)} ${pass ? 'PASS' : 'FAIL'} ` +
        `seenAt=${firstSeen != null ? firstSeen.toFixed(2) + 's' : 'NEVER'} ` +
        `finalStatus=${fs2 ? fs2.status : '?'} ownerNodeId=${fs2 ? (fs2.ownerNodeId || 'null') : '?'}`
      );
    }

    const podPass = arns.every(arn => perArnResults[arn].failed.length === 0);
    return {
      pod,
      pass: podPass,
      readyAtSec,
      membershipAtSec: membership.nodesAtSec,
      membershipNodeCount: membership.nodeCount,
      perArnResults,
    };
  }

  // Run both pod trackers concurrently — they may reach Ready at different times.
  const [result0, result1] = await Promise.all([trackPod(victim0), trackPod(victim1)]);

  const allPassed = (result0.pass === true) && (result1.pass === true);

  if (result0.error || result1.error) {
    const errs = [result0.error, result1.error].filter(Boolean);
    return { name: 'stale-dual-kill', pass: false, error: errs.join('; '), result0, result1 };
  }

  return {
    name: 'stale-dual-kill',
    pass: allPassed,
    victims: [victim0, victim1],
    claimer,
    arns,
    assertWindowSec: STALE_WINDOW_SEC,
    result0,
    result1,
  };
}

// -------- reporting ----------------------------------------------------------

function summarizeScenario(s) {
  const verdict = s.pass ? 'PASS' : 'FAIL';
  if (s.error && !s.perArnResults && !s.result0) {
    console.log(`  [${s.name}] FAIL — ${s.error}`);
    return;
  }
  console.log(`  [${s.name}] ${verdict}`);

  // Scenario 1 (late-join) shape.
  if (s.perArnResults) {
    const results = Object.values(s.perArnResults);
    const passed = results.filter(r => r.failed.length === 0).length;
    const times = results.flatMap(r => Object.values(r.seenAt)).sort((a, b) => a - b);
    console.log(`    channels: ${passed}/${results.length} converged within ${s.assertWindowSec}s`);
    if (times.length) {
      console.log(`    propagation: min=${times[0].toFixed(2)}s max=${times[times.length - 1].toFixed(2)}s`);
    }
    if (s.victim) {
      console.log(`    victim=${s.victim} readyAt=${s.readyAtSec?.toFixed(1)}s membershipAt=${s.membershipAtSec?.toFixed(1)}s`);
    }
    for (const [arn, r] of Object.entries(s.perArnResults)) {
      if (r.failed.length > 0) {
        const fs2 = r.finalStatus[arn];
        const body = (fs2?.errorBody || '').replace(/\s+/g, ' ').slice(0, 120);
        console.log(`    FAILED arn=...${arn.slice(-8)}: status=${fs2?.status} ownerNodeId=${fs2?.ownerNodeId || 'null'} body=${body}`);
      }
    }
  }

  // Scenario 2 (stale-dual-kill) shape.
  if (s.result0 || s.result1) {
    for (const pr of [s.result0, s.result1].filter(Boolean)) {
      if (pr.error) {
        console.log(`    ${pr.pod}: ERROR — ${pr.error}`);
        continue;
      }
      const results = Object.values(pr.perArnResults || {});
      const passed = results.filter(r => r.failed.length === 0).length;
      const times = results.flatMap(r => Object.values(r.seenAt)).sort((a, b) => a - b);
      const podVerdict = pr.pass ? 'PASS' : 'FAIL';
      console.log(
        `    ${pr.pod}: ${podVerdict} channels=${passed}/${results.length} ` +
        `readyAt=${pr.readyAtSec?.toFixed(1)}s membershipAt=${pr.membershipAtSec?.toFixed(1)}s`
      );
      if (times.length) {
        console.log(`      propagation: min=${times[0].toFixed(2)}s max=${times[times.length - 1].toFixed(2)}s`);
      }
      for (const [arn, r] of Object.entries(pr.perArnResults || {})) {
        if (r.failed.length > 0) {
          const fs2 = r.finalStatus[arn];
          const body = (fs2?.errorBody || '').replace(/\s+/g, ' ').slice(0, 120);
          console.log(`      FAILED arn=...${arn.slice(-8)}: status=${fs2?.status} ownerNodeId=${fs2?.ownerNodeId || 'null'} body=${body}`);
        }
      }
    }
  }
}

// -------- main ---------------------------------------------------------------

async function main() {
  console.log(
    `[late-join-harness] context=${CTX || '(default)'} ns=${NS} sts=${STS}` +
    ` expectedPods=${EXPECTED_PODS} channels=${CHANNEL_COUNT}` +
    ` scenario=${SCENARIO} dryRun=${DRY_RUN}`
  );

  const pods = discoverPods();
  console.log(`[late-join-harness] discovered ${pods.length} pods: ${pods.join(',')}`);

  if (pods.length < EXPECTED_PODS) {
    console.error(
      `[late-join-harness] cluster shape unsuitable: have ${pods.length} pods, need ${EXPECTED_PODS}` +
      ` (use --expected-pods to override)`
    );
    process.exit(3);
  }
  if (pods.length < 3) {
    console.error('[late-join-harness] need ≥3 pods (claimer + at least 2 victims)');
    process.exit(3);
  }

  if (DRY_RUN) {
    console.log(
      '[late-join-harness] --dry-run: skipping kubectl exec and sleeps;' +
      ' validating arg parsing + scenario shape only'
    );
  }

  // Shared setup: claim channels from the claimer pod.
  let arns, claimer;
  try {
    ({ arns, claimer } = await setupClaims(pods));
  } catch (err) {
    console.error(`[late-join-harness] setup failed: ${err.message}`);
    process.exit(1);
  }
  console.log(`[late-join-harness] setup complete — claimer=${claimer} arns=[${arns.map(a => '...' + a.slice(-8)).join(',')}]`);

  const results = [];
  const want = (n) => SCENARIO === 'all' || SCENARIO === n;

  if (want('latejoin')) {
    results.push(await scenarioLateJoin(pods, arns, claimer));
  }
  if (want('stale')) {
    // Scenario 2 runs against the SAME claims — sfu-2 still owns them.
    // If scenario 1 ran first, sfu-4 just came back and the cluster is
    // still at EXPECTED_PODS. If scenario 1 was skipped, the claims are
    // still fresh from setup.
    results.push(await scenarioStaleDualKill(pods, arns, claimer));
  }

  console.log('\n=== SUMMARY ===');
  for (const s of results) summarizeScenario(s);

  const report = {
    timestamp: new Date().toISOString(),
    context: CTX,
    ns: NS,
    sts: STS,
    expectedPods: EXPECTED_PODS,
    discoveredPods: pods,
    claimer,
    channelCount: CHANNEL_COUNT,
    arns,
    scenario: SCENARIO,
    dryRun: DRY_RUN,
    config: {
      steadyPropagationSec: STEADY_PROPAGATION_SEC,
      latejoinWindowSec: LATEJOIN_WINDOW_SEC,
      staleWindowSec: STALE_WINDOW_SEC,
      podReadyTimeoutSec: POD_READY_TIMEOUT_SEC,
      membershipTimeoutSec: MEMBERSHIP_TIMEOUT_SEC,
    },
    results,
  };

  const reportPath = `${REPORT_DIR}/late-join-harness-${Date.now()}.json`;
  try {
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`\n[late-join-harness] report → ${reportPath}`);
  } catch (err) {
    console.error(`[late-join-harness] could not write report: ${err.message}`);
  }

  const anyFail = results.some(r => !r.pass);
  if (DRY_RUN) {
    console.log('[late-join-harness] dry-run complete; exit 0 regardless of synthetic scenario results');
    process.exit(0);
  }
  process.exit(anyFail ? 2 : 0);
}

main().catch(err => { console.error('FATAL:', err && err.stack || err); process.exit(1); });
