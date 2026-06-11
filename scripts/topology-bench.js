#!/usr/bin/env node
// topology-bench.js — multi-hangout placement / allocation / scheduling test.
//
// Drives N independent ARNs against the cluster in parallel, captures
// where each one was placed (room-affine pod), reports the distribution,
// and snapshots before/after placement-decision metrics so you can see
// the allocation + scheduling story for any pod count + room count.
//
// Usage:
//   ADMIN_TOKEN=$(kubectl -n live-streaming get secret admin-token \
//     -o jsonpath='{.data.token}' | base64 -d) \
//     node scripts/topology-bench.js [--rooms 20] [--peers 4] [--ns live-streaming]
//
// Each "room" sends a WHIP against ONE entry pod (round-robin), and
// `peers` additional WHIPs against random pods to exercise placement
// across cold-claim + room-affinity branches. The WHIPs don't need to
// complete end-to-end (we use a degenerate SDP); the placement decision
// fires before SDP parse, so the topology is captured even if WHIP
// itself 400s.

const { execSync } = require('child_process');

function arg(flag, defValue) {
  const idx = process.argv.indexOf(flag);
  if (idx < 0) return defValue;
  return process.argv[idx + 1];
}

const NS = arg('--ns', 'live-streaming');
const CTX = arg('--context', process.env.KUBECTL_CONTEXT || '');
const CTX_FLAG = CTX ? `--context=${CTX}` : '';
const ROOMS = Number(arg('--rooms', 20));
const PEERS = Number(arg('--peers', 4));
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN) {
  console.error('ADMIN_TOKEN env required (kubectl -n', NS, 'get secret admin-token -o jsonpath="{.data.token}" | base64 -d)');
  process.exit(1);
}

// Discover SFU pods.
function discoverPods() {
  const out = execSync(
    `kubectl ${CTX_FLAG} -n ${NS} get pods -l app=sfu --no-headers -o custom-columns=NAME:.metadata.name --field-selector=status.phase=Running`,
    { encoding: 'utf8' }
  );
  return out.trim().split('\n').filter(Boolean);
}

// Run a curl from a pod, return { status, body }.
function curlFrom(pod, method, path, body, contentType = 'application/json') {
  const args = [
    ...(CTX_FLAG ? [CTX_FLAG] : []),
    'exec', '-n', NS, pod, '--',
    'wget', '-qO-', '-S',
    '--method', method,
    '--header', `Authorization: Bearer ${ADMIN_TOKEN}`,
    '--header', `Content-Type: ${contentType}`,
  ];
  if (body != null) args.push('--body-data', body);
  args.push(`http://localhost:3001${path}`);
  try {
    const out = execSync('kubectl ' + args.map(s => `'${s.replace(/'/g, "'\\''")}'`).join(' '), { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    return { status: 200, body: out };
  } catch (err) {
    // wget returns non-zero on 4xx/5xx but we still want the body
    const stderr = String(err.stderr || '');
    const stdout = String(err.stdout || '');
    const m = stderr.match(/HTTP\/1\.\d (\d+)/);
    return { status: m ? Number(m[1]) : 0, body: stdout, raw: stderr };
  }
}

function metricMap(pod) {
  const out = execSync(`kubectl ${CTX_FLAG} -n ${NS} exec ${pod} -- wget -qO- http://localhost:3001/api/metrics`, { encoding: 'utf8' });
  const m = {};
  for (const line of out.split('\n')) {
    if (line.startsWith('#') || !line.trim()) continue;
    const sp = line.indexOf(' ');
    if (sp < 0) continue;
    m[line.slice(0, sp)] = Number(line.slice(sp + 1));
  }
  return m;
}

function sumMatching(m, prefix) {
  let s = 0;
  for (const k of Object.keys(m)) if (k.startsWith(prefix)) s += m[k];
  return s;
}

async function main() {
  const pods = discoverPods();
  console.log(`[topo] pods=${pods.join(',')} rooms=${ROOMS} peers/room=${PEERS}`);
  if (pods.length === 0) { console.error('no sfu pods'); process.exit(1); }

  // Pre-snapshot metrics per pod.
  const pre = Object.fromEntries(pods.map(p => [p, metricMap(p)]));

  // Create rooms in parallel via admin API on round-robined entry pods.
  console.log(`[topo] creating ${ROOMS} channels...`);
  const t0 = Date.now();
  const channelResults = await Promise.all(
    Array.from({ length: ROOMS }, async (_, i) => {
      const entry = pods[i % pods.length];
      const r = curlFrom(entry, 'POST', '/api/channels', '{}', 'application/json');
      if (r.status !== 200 && r.status !== 201) return { i, entry, arn: null, status: r.status };
      let arn = null;
      try {
        const j = JSON.parse(r.body.split('\n').filter(l => l.startsWith('{')).pop() || '{}');
        arn = j.arn;
      } catch (_) {}
      return { i, entry, arn, status: r.status };
    })
  );
  const createMs = Date.now() - t0;
  const created = channelResults.filter(c => c.arn);
  console.log(`[topo] created=${created.length}/${ROOMS} in ${createMs}ms`);

  // For each room, fire WHIPs from `peers` random pods to exercise
  // placement (cold-claim on first, room-affinity on subsequent).
  console.log(`[topo] firing ${PEERS * created.length} WHIPs (placement exercise)...`);
  const degenerateSdp = [
    'v=0', 'o=- 1 1 IN IP4 0.0.0.0', 's=-', 't=0 0',
    'a=group:BUNDLE 0', 'a=fingerprint:sha-256 00:11:22:33',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=mid:0', 'a=sendonly', 'a=rtpmap:111 opus/48000/2',
    'a=ice-ufrag:abc', 'a=ice-pwd:def01234567890abcdef0123456',
    'a=setup:actpass',
  ].join('\n');
  const t1 = Date.now();
  const whips = [];
  for (const { arn } of created) {
    for (let p = 0; p < PEERS; p++) {
      const entry = pods[Math.floor(Math.random() * pods.length)];
      whips.push(curlFrom(entry, 'POST', `/api/channels/${encodeURIComponent(arn)}/whip`, degenerateSdp, 'application/sdp'));
    }
  }
  // Note: degenerate SDP triggers 400 from the post-parser fix, which is
  // fine — placement decision fires BEFORE SDP parse (in the pre-WHIP
  // middleware). The 400/4xx is the expected response for invalid SDP.
  const whipMs = Date.now() - t1;
  console.log(`[topo] WHIPs settled in ${whipMs}ms; 2xx=${whips.filter(r => r.status >= 200 && r.status < 300).length} 4xx=${whips.filter(r => r.status >= 400 && r.status < 500).length} 5xx=${whips.filter(r => r.status >= 500).length}`);

  // Query owner for each arn via /api/route/<arn>.
  console.log(`[topo] resolving owners...`);
  const owners = {};
  for (const { arn } of created) {
    const entry = pods[0];
    try {
      const out = execSync(`kubectl ${CTX_FLAG} -n ${NS} exec ${entry} -- wget -qO- --header="Authorization: Bearer ${ADMIN_TOKEN}" "http://localhost:3001/api/route/${encodeURIComponent(arn)}"`, { encoding: 'utf8' });
      const j = JSON.parse(out);
      owners[arn] = j.ownerNodeId || j.owner || 'unknown';
    } catch (err) {
      owners[arn] = 'error';
    }
  }
  const distribution = {};
  for (const arn of Object.keys(owners)) {
    const o = owners[arn];
    distribution[o] = (distribution[o] || 0) + 1;
  }

  // Post-snapshot metrics.
  const post = Object.fromEntries(pods.map(p => [p, metricMap(p)]));

  // Report.
  console.log('\n=== ALLOCATION ===');
  console.log('Owner distribution across pods:');
  for (const p of pods) {
    const ct = distribution[p] || 0;
    const bar = '█'.repeat(Math.round(ct / Math.max(1, ROOMS) * 30));
    console.log(`  ${p.padEnd(8)} ${String(ct).padStart(3)} ${bar}`);
  }
  console.log(`  unknown  ${String(distribution.unknown || 0).padStart(3)}`);
  console.log(`  error    ${String(distribution.error   || 0).padStart(3)}`);

  console.log('\n=== PLACEMENT DECISIONS (post - pre) ===');
  const outcomes = ['room_affine', 'load_only', 'overflow_buddy', 'default', 'strategy_error'];
  for (const o of outcomes) {
    let pre_sum = 0, post_sum = 0;
    for (const p of pods) {
      pre_sum  += sumMatching(pre[p],  `sfu_placement_decision_total{outcome="${o}"`);
      post_sum += sumMatching(post[p], `sfu_placement_decision_total{outcome="${o}"`);
    }
    console.log(`  ${o.padEnd(16)} ${post_sum - pre_sum}`);
  }

  console.log('\n=== SCHEDULING SIGNALS ===');
  let antiStampede_pre = 0, antiStampede_post = 0;
  let proxyHops_pre = 0, proxyHops_post = 0;
  for (const p of pods) {
    antiStampede_pre  += sumMatching(pre[p],  'channel_claim_redirect_loop_avoided_total');
    antiStampede_post += sumMatching(post[p], 'channel_claim_redirect_loop_avoided_total');
    proxyHops_pre  += sumMatching(pre[p],  'channel_forward_proxied_total{kind="whip"');
    proxyHops_post += sumMatching(post[p], 'channel_forward_proxied_total{kind="whip"');
  }
  console.log(`  anti-stampede fires:  ${antiStampede_post - antiStampede_pre}`);
  console.log(`  cross-pod WHIP proxy hops (kind=whip):  ${proxyHops_post - proxyHops_pre}`);

  console.log('\n=== TIMING ===');
  console.log(`  channel create wall-clock: ${createMs}ms (${(createMs / ROOMS).toFixed(1)}ms/channel)`);
  console.log(`  WHIP burst wall-clock:     ${whipMs}ms (${(whipMs / (ROOMS * PEERS)).toFixed(1)}ms/WHIP)`);

  // Persist full report
  const fs = require('fs');
  const reportPath = `/tmp/topology-bench-${Date.now()}.json`;
  fs.writeFileSync(reportPath, JSON.stringify({
    rooms: ROOMS, peers: PEERS, pods,
    createMs, whipMs,
    distribution, owners,
    metricsDelta: {
      placementByOutcome: Object.fromEntries(outcomes.map(o => [o, pods.reduce((s, p) => s + (sumMatching(post[p], `sfu_placement_decision_total{outcome="${o}"`) - sumMatching(pre[p], `sfu_placement_decision_total{outcome="${o}"`)), 0)])),
      antiStampede: antiStampede_post - antiStampede_pre,
      proxyHops: proxyHops_post - proxyHops_pre,
    }
  }, null, 2));
  console.log(`\n[topo] report → ${reportPath}`);
}

main().catch(err => { console.error('FATAL:', err && err.message); process.exit(1); });
