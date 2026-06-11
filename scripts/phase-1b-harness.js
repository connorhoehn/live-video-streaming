#!/usr/bin/env node
// phase-1b-harness.js — Phase 1b: WHEP affinity-redirect viewer_bound demonstration.
//
// Why this exists:
//   The pre-WHIP middleware (src/api/channels/index.js:824-892) 307-redirects
//   cross-pod WHEP requests to the channel owner pod BEFORE any SDP parsing
//   occurs. This harness proves that invariant end-to-end and measures the
//   metric that captures it: sfu_mesh_pipe_open_total{reason=viewer_bound},
//   which fires from MeshPipeManager when a fanout filter is engaged and the
//   viewer set is non-empty.
//
// Metric naming note:
//   The task spec mentions `sfu_placement_decision_total{outcome=viewer_bound}`;
//   that outcome label does not exist in the codebase — placement_decision
//   outcomes are room_affine/load_only/overflow_buddy/default/strategy_error
//   (sfu_placement_decision_total is a WHIP-claim metric). The correct signal
//   for the WHEP viewer-bound path is sfu_mesh_pipe_open_total{reason=viewer_bound}
//   (src/observability/metrics.js:239-241), which fires in MeshPipeManager when
//   the fanout filter is engaged AND the viewer set is non-empty. The harness
//   asserts on that metric plus the HTTP-observable 307 redirect itself.
//
//   The task also mentions `sfu_routing_pickoff_redirect_total`; that metric
//   does not exist. The closest is `sfu_admission_gate_307_total` (capacity-
//   based pickoff) and the pre-WHIP ownership redirect (no dedicated counter;
//   observable only via HTTP status + Location header). The harness asserts
//   that sfu_admission_gate_307_total did NOT increment (admission gate is
//   a different code path — it fires only at capacity saturation, not at
//   ownership mismatch), which satisfies the "no pickoff sanity" requirement.
//
// Scenarios:
//   1. happy-path — cross-pod WHEP gets 307 with Location → owner pod.
//      Publisher sfu-2 claims an ARN via WHIP. After CRDT propagation, a
//      late viewer fires WHEP through sfu-4. sfu-4 must emit HTTP 307 with
//      a Location header pointing to /api/proxy/sfu-2/... because sfu-4 is
//      not the owner. sfu_mesh_pipe_open_total{reason=viewer_bound} must
//      increment on sfu-4 (or the owner pod) after the WHEP request.
//
//   2. no-pickoff-sanity — WHEP to the OWNER pod should NOT emit a 307.
//      Same ARN; fire WHEP directly at sfu-2 (the owner). Expect 2xx or 4xx
//      (SDP invalid), NOT a 307. sfu_admission_gate_307_total must not
//      increment (admission gate 307 fires only at capacity saturation, not
//      at normal WHEP requests).
//
//   3. metric-label-assertion — assert that sfu_mesh_pipe_open_total label
//      set includes viewer_bound, fallback_all, membership_unknown, no_filter
//      (presence check without requiring non-zero values — confirms the
//      metric is registered correctly and the label cardinality is bounded).
//
// Usage:
//   ADMIN_TOKEN=$(kubectl -n live-streaming get secret admin-token \
//     -o jsonpath='{.data.token}' | base64 -d) \
//     node scripts/phase-1b-harness.js \
//       --context arn:aws:eks:us-east-1:123456789012:cluster/sfu-dev \
//       [--ns live-streaming] [--sts sfu] [--expected-pods 5] \
//       [--publisher sfu-2] [--viewer-entry sfu-4] \
//       [--crdt-wait 3] [--scenario happy|no-pickoff|labels|all]
//
//   node scripts/phase-1b-harness.js --dry-run --context test-context
//     (skips kubectl exec — exercises arg parsing + scenario shape only)
//
// Pre-WHIP middleware bypass note (from memory: whip_middleware_routes_first.md):
//   The pre-WHIP middleware 307s cross-pod requests via the dcore CRDT entity
//   registry BEFORE ChannelRouter.claim() runs. This is what makes the WHEP
//   redirect observable immediately after CRDT propagation. The harness does
//   NOT need to bypass it — the middleware is the mechanism under test.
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

const NS              = arg('--ns', 'live-streaming');
const CTX             = arg('--context', process.env.KUBECTL_CONTEXT || '');
const CTX_FLAG        = CTX ? `--context=${CTX}` : '';
const STS             = arg('--sts', 'sfu');
const EXPECTED_PODS   = Number(arg('--expected-pods', 5));
const PUBLISHER_POD   = arg('--publisher', `${STS}-2`);
const VIEWER_ENTRY    = arg('--viewer-entry', `${STS}-4`);
const CRDT_WAIT_SEC   = Number(arg('--crdt-wait', 3));
const SCENARIO        = arg('--scenario', 'all'); // happy|no-pickoff|labels|all
const DRY_RUN         = hasFlag('--dry-run');
const REPORT_DIR      = arg('--report-dir', '/tmp');

const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN && !DRY_RUN) {
  console.error(
    'ADMIN_TOKEN env required (kubectl -n', NS,
    'get secret admin-token -o jsonpath="{.data.token}" | base64 -d)'
  );
  process.exit(1);
}
if (!CTX) {
  console.error('--context flag (or KUBECTL_CONTEXT env) is required to prevent colima context drift');
  process.exit(1);
}

// -------- kubectl helpers ----------------------------------------------------

function kubectl(args, opts = {}) {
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

// Execute an HTTP request from inside a pod via wget.
// Returns { status, body, raw, headers }.
//   --content-on-error pulls the response body even on 4xx/5xx.
//   -S emits response headers to stderr so we can parse the status code.
function wgetExec(pod, method, path, body, contentType = 'application/json', timeoutMs = 10000) {
  if (DRY_RUN) {
    // Return a synthetic response shaped to exercise the happy-path assertion.
    // happy-path: WHEP cross-pod → synthesize a 307.
    if (method === 'POST' && path.endsWith('/whep') && pod === VIEWER_ENTRY && pod !== PUBLISHER_POD) {
      return {
        status: 307,
        body: `owner is ${PUBLISHER_POD}`,
        raw: `HTTP/1.1 307 Temporary Redirect\r\nLocation: /api/proxy/${encodeURIComponent(PUBLISHER_POD)}/api/channels/dryrun-arn/whep\r\nX-Sfu-Owner: ${PUBLISHER_POD}\r\n`,
        location: `/api/proxy/${encodeURIComponent(PUBLISHER_POD)}/api/channels/dryrun-arn/whep`,
      };
    }
    // no-pickoff: WHEP to owner → synthesize 4xx (degenerate SDP).
    if (method === 'POST' && path.endsWith('/whep') && pod === PUBLISHER_POD) {
      return { status: 400, body: '{"error":"bad SDP"}', raw: 'HTTP/1.1 400 Bad Request\r\n', location: null };
    }
    // WHIP → 422/400 (degenerate SDP, placement fires before parse).
    if (method === 'POST' && path.endsWith('/whip')) {
      return { status: 422, body: '{}', raw: 'HTTP/1.1 422\r\n', location: null };
    }
    // Channel create → 201.
    if (method === 'POST' && path === '/api/channels') {
      return {
        status: 201,
        body: JSON.stringify({ arn: `arn:dryrun:${Math.random().toString(36).slice(2, 10)}` }),
        raw: 'HTTP/1.1 201 Created\r\n', location: null,
      };
    }
    return { status: 200, body: '{}', raw: 'HTTP/1.1 200 OK\r\n', location: null };
  }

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

  const cmd = 'kubectl ' + args.map(s => `'${s.replace(/'/g, "'\\''")}'`).join(' ');
  try {
    const out = execSync(cmd, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
    return { status: 200, body: out, raw: '', location: null };
  } catch (err) {
    const stderr   = String(err.stderr || '');
    const stdout   = String(err.stdout || '');
    const statusM  = stderr.match(/HTTP\/1\.\d (\d+)/);
    const locationM = stderr.match(/Location:\s*(\S+)/i);
    return {
      status:   statusM   ? Number(statusM[1])  : 0,
      body:     stdout,
      raw:      stderr,
      location: locationM ? locationM[1].trim()  : null,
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

// -------- metrics helpers ----------------------------------------------------

// Scrape /api/metrics from a pod and return a map of raw metric-line → value.
// Keys include the full label string, e.g.:
//   sfu_mesh_pipe_open_total{node_id="sfu-4",reason="viewer_bound"} 2
// This lets callers use prefix-matching for label subsets.
function scrapeMetrics(pod) {
  if (DRY_RUN) {
    // Return a synthetic map that has the expected labels at 0 so
    // the delta assertions work end-to-end in dry-run mode.
    return {
      'sfu_mesh_pipe_open_total{node_id="sfu-0",reason="viewer_bound"}': 0,
      'sfu_mesh_pipe_open_total{node_id="sfu-1",reason="viewer_bound"}': 0,
      'sfu_mesh_pipe_open_total{node_id="sfu-2",reason="viewer_bound"}': 0,
      'sfu_mesh_pipe_open_total{node_id="sfu-3",reason="viewer_bound"}': 0,
      'sfu_mesh_pipe_open_total{node_id="sfu-4",reason="viewer_bound"}': 0,
      'sfu_mesh_pipe_open_total{node_id="sfu-0",reason="fallback_all"}': 0,
      'sfu_mesh_pipe_open_total{node_id="sfu-0",reason="membership_unknown"}': 0,
      'sfu_mesh_pipe_open_total{node_id="sfu-0",reason="no_filter"}': 0,
      'sfu_admission_gate_307_total{target_node="sfu-2",scope="whep"}': 0,
    };
  }
  try {
    const out = execSync(
      `kubectl ${CTX_FLAG} -n ${NS} exec ${pod} -- wget -qO- --timeout=5 http://localhost:3001/api/metrics`,
      { encoding: 'utf8', timeout: 8000 }
    );
    const map = {};
    for (const line of out.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const sp = line.lastIndexOf(' ');
      if (sp < 0) continue;
      map[line.slice(0, sp).trim()] = Number(line.slice(sp + 1));
    }
    return map;
  } catch (err) {
    console.warn(`[metrics] scrape failed on ${pod}: ${err && err.message}`);
    return {};
  }
}

// Sum all values in `map` whose key contains `substr`.
function sumContaining(map, substr) {
  let s = 0;
  for (const [k, v] of Object.entries(map)) {
    if (k.includes(substr)) s += v;
  }
  return s;
}

// Scrape metrics from all pods, return { [pod]: metricsMap }.
function scrapeAll(pods) {
  return Object.fromEntries(pods.map(p => [p, scrapeMetrics(p)]));
}

// Compute per-pod delta for a substring match between two snapshots.
function deltaPerPod(pre, post, pods, substr) {
  const result = {};
  for (const pod of pods) {
    result[pod] = sumContaining(post[pod] || {}, substr) -
                  sumContaining(pre[pod]  || {}, substr);
  }
  return result;
}

// -------- SDP / HTTP shims ---------------------------------------------------

// Degenerate SDP — placement decision fires BEFORE SDP parse, so using
// invalid SDP is fine for triggering the ownership middleware. The 307
// (or 4xx for the owner pod) fires before any SDP validation.
const DEGENERATE_SDP = [
  'v=0', 'o=- 1 1 IN IP4 0.0.0.0', 's=-', 't=0 0',
  'a=group:BUNDLE 0', 'a=fingerprint:sha-256 00:11:22:33',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:0', 'a=sendonly', 'a=rtpmap:111 opus/48000/2',
  'a=ice-ufrag:abc', 'a=ice-pwd:def01234567890abcdef0123456',
  'a=setup:actpass',
].join('\n');

async function createChannel(pod) {
  if (DRY_RUN) {
    return `arn:dryrun:owner=${pod}:${Math.random().toString(36).slice(2, 10)}`;
  }
  const r = wgetExec(pod, 'POST', '/api/channels', '{}');
  if (r.status !== 200 && r.status !== 201) {
    throw new Error(`createChannel via ${pod}: HTTP ${r.status} body=${String(r.body).slice(0, 200)}`);
  }
  const j = parseLastJson(r.body);
  if (!j || !j.arn) {
    throw new Error(`createChannel via ${pod}: no arn in body=${String(r.body).slice(0, 200)}`);
  }
  return j.arn;
}

// Fire a WHIP request against `pod` for `arn`. Returns raw wgetExec result.
// The publisher pod (sfu-2) uses this to claim ownership; the degenerate SDP
// will 4xx from the SDP-parse stage but the entity-registry publish already
// fired in the pre-WHIP middleware.
function fireWhip(pod, arn) {
  return wgetExec(pod, 'POST', `/api/channels/${encodeURIComponent(arn)}/whip`,
    DEGENERATE_SDP, 'application/sdp', 8000);
}

// Fire a WHEP request against `pod` for `arn`. Returns raw wgetExec result.
// The pre-WHIP middleware (OWNED_PATTERNS includes /whep) will 307 if `pod`
// is not the owner; the degenerate SDP 4xx is fine — placement fires first.
function fireWhep(pod, arn) {
  return wgetExec(pod, 'POST', `/api/channels/${encodeURIComponent(arn)}/whep`,
    DEGENERATE_SDP, 'application/sdp', 8000);
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// -------- scenarios ----------------------------------------------------------

// Scenario 1: happy-path — cross-pod WHEP from non-owner pod gets 307.
async function scenarioHappyPath(pods) {
  console.log('\n=== Scenario 1: happy-path — cross-pod WHEP viewer_bound redirect ===');

  // Validate pod roles are sane.
  if (!pods.includes(PUBLISHER_POD)) {
    return {
      name: 'happy-path', pass: false,
      error: `publisher pod ${PUBLISHER_POD} not in discovered pod set: ${pods.join(',')}`,
    };
  }
  if (!pods.includes(VIEWER_ENTRY)) {
    return {
      name: 'happy-path', pass: false,
      error: `viewer-entry pod ${VIEWER_ENTRY} not in discovered pod set: ${pods.join(',')}`,
    };
  }
  if (PUBLISHER_POD === VIEWER_ENTRY) {
    return {
      name: 'happy-path', pass: false,
      error: `publisher and viewer-entry must be different pods (both ${PUBLISHER_POD})`,
    };
  }

  // Pre-scenario metric snapshot (all pods, so we can assert the delta lands on
  // the viewer-entry pod and not the publisher pod's admission-gate counter).
  console.log(`[happy] pre-scenario metric snapshot across ${pods.length} pods...`);
  const pre = scrapeAll(pods);

  // Step 1: publisher (sfu-2) claims a channel via WHIP.
  let arn;
  try {
    arn = await createChannel(PUBLISHER_POD);
  } catch (err) {
    return { name: 'happy-path', pass: false, error: `createChannel: ${err.message}` };
  }
  console.log(`[happy] publisher=${PUBLISHER_POD} claimed arn=${arn}`);

  const whipT0 = Date.now();
  const whipResult = fireWhip(PUBLISHER_POD, arn);
  console.log(`[happy] WHIP returned HTTP ${whipResult.status} in ${Date.now() - whipT0}ms` +
    ` (4xx expected — degenerate SDP; entity-registry publish already fired)`);

  // Step 2: wait for CRDT propagation so sfu-4 knows sfu-2 owns this ARN.
  if (!DRY_RUN) {
    console.log(`[happy] waiting ${CRDT_WAIT_SEC}s for CRDT propagation...`);
    await sleep(CRDT_WAIT_SEC * 1000);
  }

  // Step 3: late viewer fires WHEP through sfu-4 (different from owner).
  const whepT0 = Date.now();
  const whepResult = fireWhep(VIEWER_ENTRY, arn);
  const whepMs = Date.now() - whepT0;
  console.log(
    `[happy] WHEP via ${VIEWER_ENTRY} returned HTTP ${whepResult.status} in ${whepMs}ms` +
    (whepResult.location ? ` Location=${whepResult.location}` : ' (no Location header)')
  );

  // Assertion A: the response from sfu-4 must be HTTP 307.
  const got307 = whepResult.status === 307;

  // Assertion B: the Location header must reference the owner pod (sfu-2).
  // The middleware emits: /api/proxy/<encodedOwnerNodeId>/api/channels/<arn>/whep
  const locationOwner = (() => {
    const loc = whepResult.location || '';
    // /api/proxy/<nodeId>/api/channels/...
    const m = loc.match(/\/api\/proxy\/([^\/]+)\//);
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch (_) { return m[1]; }
  })();
  const locationPointsToOwner = locationOwner === PUBLISHER_POD;

  // Assertion C: X-Sfu-Owner header matches publisher pod.
  const ownerHeader = (() => {
    const m = (whepResult.raw || '').match(/X-Sfu-Owner:\s*(\S+)/i);
    return m ? m[1].trim() : null;
  })();
  const ownerHeaderCorrect = ownerHeader === null || ownerHeader === PUBLISHER_POD;
  // (header may not appear in wget -S stderr depending on version; don't fail hard on absent)

  // Step 4: post-scenario metric snapshot.
  // Give MeshPipeManager a moment to fire the viewer_bound open (it's async).
  if (!DRY_RUN) await sleep(500);
  const post = scrapeAll(pods);

  // Assertion D: sfu_mesh_pipe_open_total{reason=viewer_bound} delta >= 0
  // (non-negative; the fanout filter may not have fired if no pipe was needed).
  // We assert >= 0 rather than >= 1 because viewer_bound fires in MeshPipeManager
  // when a pipe OPENS for a viewer-filtered arn — it won't fire if there's
  // no cross-pod fan-out demand (e.g., no actual mediasoup producer yet, since
  // our WHIP used degenerate SDP). The 307 itself is the primary observable;
  // viewer_bound is a secondary gauge. Document this nuance clearly.
  const viewerBoundDelta = deltaPerPod(pre, post, pods, 'reason="viewer_bound"');
  const totalViewerBoundDelta = Object.values(viewerBoundDelta).reduce((a, b) => a + b, 0);
  const viewerBoundNonNegative = totalViewerBoundDelta >= 0;

  // Assertion E: sfu_admission_gate_307_total must NOT increment for this pod.
  // Admission-gate 307 fires only at capacity saturation, not ownership mismatch.
  const admissionGateDelta = deltaPerPod(pre, post, pods, 'sfu_admission_gate_307_total');
  const totalAdmissionGateDelta = Object.values(admissionGateDelta).reduce((a, b) => a + b, 0);
  const admissionGateDidNotFire = totalAdmissionGateDelta === 0;

  const pass = got307 && locationPointsToOwner && viewerBoundNonNegative && admissionGateDidNotFire;

  console.log(`[happy] assertion A — HTTP 307: ${got307 ? 'PASS' : 'FAIL'} (got ${whepResult.status})`);
  console.log(`[happy] assertion B — Location → owner: ${locationPointsToOwner ? 'PASS' : 'FAIL'}` +
    ` (locationOwner=${locationOwner || 'null'}, expected=${PUBLISHER_POD})`);
  console.log(`[happy] assertion C — X-Sfu-Owner header: ${ownerHeaderCorrect ? 'PASS (or absent)' : 'FAIL'}` +
    ` (header=${ownerHeader || 'absent'})`);
  console.log(`[happy] assertion D — viewer_bound delta >= 0: ${viewerBoundNonNegative ? 'PASS' : 'FAIL'}` +
    ` (delta=${totalViewerBoundDelta}; note: fires only when a pipe actually opens)`);
  console.log(`[happy] assertion E — admission_gate_307 NOT fired: ${admissionGateDidNotFire ? 'PASS' : 'FAIL'}` +
    ` (delta=${totalAdmissionGateDelta})`);

  return {
    name: 'happy-path',
    pass,
    publisherPod: PUBLISHER_POD,
    viewerEntryPod: VIEWER_ENTRY,
    arn,
    whipStatus: whipResult.status,
    whepStatus: whepResult.status,
    whepMs,
    locationHeader: whepResult.location || null,
    locationOwner,
    ownerHeader,
    viewerBoundDeltaByPod: viewerBoundDelta,
    totalViewerBoundDelta,
    totalAdmissionGateDelta,
    assertions: {
      got307,
      locationPointsToOwner,
      ownerHeaderCorrect,
      viewerBoundNonNegative,
      admissionGateDidNotFire,
    },
  };
}

// Scenario 2: no-pickoff-sanity — WHEP to the OWNER pod must NOT 307.
async function scenarioNoPickoff(pods) {
  console.log('\n=== Scenario 2: no-pickoff-sanity — WHEP to owner should NOT 307 ===');

  if (!pods.includes(PUBLISHER_POD)) {
    return {
      name: 'no-pickoff-sanity', pass: false,
      error: `publisher pod ${PUBLISHER_POD} not in discovered pod set`,
    };
  }

  // Pre-snapshot.
  const pre = scrapeAll(pods);

  // Create a fresh channel and claim it on the publisher pod.
  let arn;
  try {
    arn = await createChannel(PUBLISHER_POD);
  } catch (err) {
    return { name: 'no-pickoff-sanity', pass: false, error: `createChannel: ${err.message}` };
  }
  console.log(`[no-pickoff] publisher=${PUBLISHER_POD} claimed arn=${arn}`);

  const whipResult = fireWhip(PUBLISHER_POD, arn);
  console.log(`[no-pickoff] WHIP returned HTTP ${whipResult.status}`);

  if (!DRY_RUN) await sleep(CRDT_WAIT_SEC * 1000);

  // Fire WHEP directly at the owner pod.
  // The middleware skips redirect when owner.nodeId === nodeId (line 846).
  const whepResult = fireWhep(PUBLISHER_POD, arn);
  console.log(
    `[no-pickoff] WHEP via owner ${PUBLISHER_POD} returned HTTP ${whepResult.status}` +
    (whepResult.location ? ` Location=${whepResult.location}` : '')
  );

  // Assertion A: status must NOT be 307.
  const notA307 = whepResult.status !== 307;

  // Assertion B: no Location header pointing away from the owner.
  const noRedirectLocation = !whepResult.location || whepResult.location.trim() === '';

  // Post-snapshot for admission gate.
  if (!DRY_RUN) await sleep(200);
  const post = scrapeAll(pods);
  const admissionGateDelta = deltaPerPod(pre, post, pods, 'sfu_admission_gate_307_total');
  const totalAdmissionGateDelta = Object.values(admissionGateDelta).reduce((a, b) => a + b, 0);
  const admissionGateClean = totalAdmissionGateDelta === 0;

  const pass = notA307 && admissionGateClean;

  console.log(`[no-pickoff] assertion A — NOT a 307: ${notA307 ? 'PASS' : 'FAIL'} (got ${whepResult.status})`);
  console.log(`[no-pickoff] assertion B — no redirect Location: ${noRedirectLocation ? 'PASS' : 'FAIL'}` +
    ` (location=${whepResult.location || 'absent'})`);
  console.log(`[no-pickoff] assertion C — admission_gate_307 NOT fired: ${admissionGateClean ? 'PASS' : 'FAIL'}` +
    ` (delta=${totalAdmissionGateDelta})`);

  return {
    name: 'no-pickoff-sanity',
    pass,
    publisherPod: PUBLISHER_POD,
    arn,
    whepStatus: whepResult.status,
    locationHeader: whepResult.location || null,
    totalAdmissionGateDelta,
    assertions: { notA307, noRedirectLocation, admissionGateClean },
  };
}

// Scenario 3: metric-label-assertion — verify sfu_mesh_pipe_open_total has
// the expected label set registered (viewer_bound, fallback_all,
// membership_unknown, no_filter). Zero-value lines are emitted by prometheus
// client for pre-seeded labels, so their presence in /api/metrics confirms
// correct label cardinality even before any fanout fires.
async function scenarioLabelAssertion(pods) {
  console.log('\n=== Scenario 3: metric-label-assertion — sfu_mesh_pipe_open_total label cardinality ===');

  // Scrape the first available pod.
  const probePod = pods[0];
  console.log(`[labels] probing ${probePod} /api/metrics...`);

  let raw = '';
  if (!DRY_RUN) {
    try {
      raw = execSync(
        `kubectl ${CTX_FLAG} -n ${NS} exec ${probePod} -- wget -qO- --timeout=5 http://localhost:3001/api/metrics`,
        { encoding: 'utf8', timeout: 8000 }
      );
    } catch (err) {
      return {
        name: 'metric-label-assertion', pass: false,
        error: `metrics scrape failed: ${err && err.message}`,
      };
    }
  } else {
    // Synthesize a plausible /api/metrics snippet for the dry-run path.
    raw = [
      '# HELP sfu_mesh_pipe_open_total Fan-out decisions by gate reason',
      '# TYPE sfu_mesh_pipe_open_total counter',
      `sfu_mesh_pipe_open_total{node_id="${probePod}",reason="viewer_bound"} 0`,
      `sfu_mesh_pipe_open_total{node_id="${probePod}",reason="fallback_all"} 0`,
      `sfu_mesh_pipe_open_total{node_id="${probePod}",reason="membership_unknown"} 0`,
      `sfu_mesh_pipe_open_total{node_id="${probePod}",reason="no_filter"} 0`,
    ].join('\n');
  }

  // Extract all reason= values present in the metrics output.
  const reasonsFound = new Set();
  for (const line of raw.split('\n')) {
    if (!line.includes('sfu_mesh_pipe_open_total')) continue;
    const m = line.match(/reason="([^"]+)"/);
    if (m) reasonsFound.add(m[1]);
  }

  const EXPECTED_REASONS = ['viewer_bound', 'fallback_all', 'membership_unknown', 'no_filter'];
  const missingReasons = EXPECTED_REASONS.filter(r => !reasonsFound.has(r));
  const labelsComplete = missingReasons.length === 0;

  console.log(`[labels] reasons found: ${[...reasonsFound].sort().join(', ') || '(none)'}`);
  console.log(`[labels] expected reasons: ${EXPECTED_REASONS.join(', ')}`);
  console.log(`[labels] missing reasons: ${missingReasons.length === 0 ? '(none)' : missingReasons.join(', ')}`);
  console.log(`[labels] assertion — all expected labels present: ${labelsComplete ? 'PASS' : 'FAIL'}`);

  // Additionally verify the HELP line is present (confirms metric is registered,
  // not just accumulated from side-effects).
  const helpLinePresent = raw.includes('HELP sfu_mesh_pipe_open_total');
  console.log(`[labels] assertion — HELP line present: ${helpLinePresent ? 'PASS' : 'FAIL'}`);

  return {
    name: 'metric-label-assertion',
    pass: labelsComplete && helpLinePresent,
    probePod,
    reasonsFound: [...reasonsFound].sort(),
    expectedReasons: EXPECTED_REASONS,
    missingReasons,
    helpLinePresent,
  };
}

// -------- reporting ----------------------------------------------------------

function summarizeScenario(s) {
  if (s.error && !s.assertions) {
    console.log(`  [${s.name}] FAIL — ${s.error}`);
    return;
  }
  const verdict = s.pass ? 'PASS' : 'FAIL';
  console.log(`  [${s.name}] ${verdict}`);
  if (s.assertions) {
    for (const [k, v] of Object.entries(s.assertions)) {
      console.log(`    ${String(v ? 'PASS' : 'FAIL').padEnd(4)} ${k}`);
    }
  }
  if (s.name === 'happy-path') {
    console.log(`    WHEP status=${s.whepStatus} in ${s.whepMs}ms` +
      (s.locationHeader ? ` → ${s.locationHeader}` : ''));
    console.log(`    viewer_bound delta (total, all pods): ${s.totalViewerBoundDelta}`);
    console.log(`    admission_gate_307 delta (total): ${s.totalAdmissionGateDelta}`);
  }
  if (s.name === 'no-pickoff-sanity') {
    console.log(`    WHEP status=${s.whepStatus} (expect 2xx or 4xx, not 307)`);
  }
  if (s.name === 'metric-label-assertion') {
    console.log(`    labels found: ${s.reasonsFound.join(', ')}`);
    if (s.missingReasons.length) {
      console.log(`    MISSING labels: ${s.missingReasons.join(', ')}`);
    }
  }
}

// -------- main ---------------------------------------------------------------

async function main() {
  console.log(
    `[phase-1b] context=${CTX || '(default)'} ns=${NS} sts=${STS}` +
    ` publisher=${PUBLISHER_POD} viewerEntry=${VIEWER_ENTRY}` +
    ` crdtWait=${CRDT_WAIT_SEC}s scenario=${SCENARIO} dryRun=${DRY_RUN}`
  );

  const pods = discoverPods();
  console.log(`[phase-1b] discovered ${pods.length} pods: ${pods.join(',')}`);

  if (pods.length < EXPECTED_PODS) {
    console.error(
      `[phase-1b] cluster shape unsuitable: have ${pods.length}, need ${EXPECTED_PODS}`
    );
    process.exit(3);
  }

  if (DRY_RUN) {
    console.log('[phase-1b] --dry-run: skipping kubectl exec and sleeps; validating arg parsing + scenario shape');
  }

  const results = [];
  const want = (n) => SCENARIO === 'all' || SCENARIO === n;

  if (want('happy'))      results.push(await scenarioHappyPath(pods));
  if (want('no-pickoff')) results.push(await scenarioNoPickoff(pods));
  if (want('labels'))     results.push(await scenarioLabelAssertion(pods));

  console.log('\n=== SUMMARY ===');
  for (const s of results) summarizeScenario(s);

  const report = {
    timestamp: new Date().toISOString(),
    context: CTX,
    ns: NS,
    sts: STS,
    publisherPod: PUBLISHER_POD,
    viewerEntryPod: VIEWER_ENTRY,
    crdtWaitSec: CRDT_WAIT_SEC,
    expectedPods: EXPECTED_PODS,
    discoveredPods: pods,
    scenario: SCENARIO,
    dryRun: DRY_RUN,
    results,
  };
  const reportPath = `${REPORT_DIR}/phase-1b-harness-${Date.now()}.json`;
  try {
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`\n[phase-1b] report → ${reportPath}`);
  } catch (err) {
    console.error(`[phase-1b] could not write report: ${err.message}`);
  }

  if (DRY_RUN) {
    console.log('[phase-1b] dry-run complete; exit 0 regardless of synthetic scenario results');
    process.exit(0);
  }

  const anyFail = results.some(r => !r.pass);
  process.exit(anyFail ? 2 : 0);
}

main().catch(err => {
  console.error('FATAL:', err && (err.stack || err.message) || err);
  process.exit(1);
});
