#!/usr/bin/env node
// chaos-pod-kill.js — kill a random SFU pod mid-stream and measure how
// long it takes the cluster to reclaim its orphaned channels.
//
// Exercises:
//   - dcore F4: ResourceRouter._handleNodeLeft + entitiesByOwner index
//   - AutoReclaimPolicy → resource:orphaned events → reclaim cascade
//   - LeasedKVLock channel-owner takeover for the killed pod's channels
//   - MeshPipeManager.teardownPipesForRoom on orphan event
//
// Usage:
//   ADMIN_TOKEN=... node scripts/chaos-pod-kill.js \
//     --context arn:aws:eks:us-east-1:123456789012:cluster/sfu-dev \
//     --rooms 30 --victim sfu-1 [--ns live-streaming]

const { execSync } = require('child_process');

function arg(flag, defValue) {
  const i = process.argv.indexOf(flag);
  return i < 0 ? defValue : process.argv[i + 1];
}

const NS = arg('--ns', 'live-streaming');
const CTX = arg('--context', process.env.KUBECTL_CONTEXT || '');
const CTX_FLAG = CTX ? `--context=${CTX}` : '';
const ROOMS = Number(arg('--rooms', 30));
const VICTIM = arg('--victim', 'sfu-1');
const RECLAIM_TIMEOUT_SEC = Number(arg('--reclaim-timeout', 60));
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN) {
  console.error('ADMIN_TOKEN env required');
  process.exit(1);
}

function k(args, opts = {}) {
  return execSync(`kubectl ${CTX_FLAG} ${args}`, { encoding: 'utf8', ...opts });
}

function pods() {
  return k(`-n ${NS} get pods -l app=sfu --no-headers -o custom-columns=NAME:.metadata.name --field-selector=status.phase=Running`)
    .trim().split('\n').filter(Boolean);
}

function curlExec(pod, method, path, body, contentType = 'application/json') {
  const args = [
    `--context=${CTX}`,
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
    const stderr = String(err.stderr || '');
    const m = stderr.match(/HTTP\/1\.\d (\d+)/);
    return { status: m ? Number(m[1]) : 0, body: String(err.stdout || ''), raw: stderr };
  }
}

function ownerOf(arn, viaPod) {
  try {
    const out = k(`-n ${NS} exec ${viaPod} -- wget -qO- --header="Authorization: Bearer ${ADMIN_TOKEN}" "http://localhost:3001/api/route/${encodeURIComponent(arn)}"`);
    const j = JSON.parse(out);
    return j.ownerNodeId || j.owner || null;
  } catch (_) { return null; }
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  const sfu = pods();
  console.log(`[chaos] pods=${sfu.join(',')} victim=${VICTIM} rooms=${ROOMS}`);
  if (!sfu.includes(VICTIM)) { console.error(`victim ${VICTIM} not in alive set`); process.exit(1); }

  // 1) Create N channels (distributed across pods round-robin).
  const channels = [];
  console.log(`[chaos] creating ${ROOMS} channels...`);
  for (let i = 0; i < ROOMS; i++) {
    const entry = sfu[i % sfu.length];
    const r = curlExec(entry, 'POST', '/api/channels', '{}');
    if (r.status === 200) {
      try {
        const j = JSON.parse(r.body.split('\n').filter(l => l.startsWith('{')).pop() || '{}');
        if (j.arn) channels.push(j.arn);
      } catch (_) {}
    }
  }
  console.log(`[chaos] created ${channels.length}/${ROOMS} channels`);

  // 2) Fire WHIPs from random pods to drive placement decisions.
  const degenerateSdp = [
    'v=0', 'o=- 1 1 IN IP4 0.0.0.0', 's=-', 't=0 0',
    'a=group:BUNDLE 0', 'a=fingerprint:sha-256 00:11:22:33',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=mid:0', 'a=sendonly', 'a=rtpmap:111 opus/48000/2',
    'a=ice-ufrag:abc', 'a=ice-pwd:def01234567890abcdef0123456',
    'a=setup:actpass',
  ].join('\n');
  console.log(`[chaos] firing WHIPs to claim channels...`);
  for (const arn of channels) {
    const entry = sfu[Math.floor(Math.random() * sfu.length)];
    curlExec(entry, 'POST', `/api/channels/${encodeURIComponent(arn)}/whip`, degenerateSdp, 'application/sdp');
  }

  // 3) Snapshot pre-kill ownership.
  console.log(`[chaos] snapshotting pre-kill owners...`);
  const viaPod = sfu.find(p => p !== VICTIM);
  const preOwners = {};
  for (const arn of channels) preOwners[arn] = ownerOf(arn, viaPod);
  const preVictim = Object.entries(preOwners).filter(([_, o]) => o === VICTIM).map(([a]) => a);
  console.log(`[chaos] ${preVictim.length} of ${channels.length} channels owned by ${VICTIM}`);
  const preDist = {};
  for (const o of Object.values(preOwners)) preDist[o || 'unknown'] = (preDist[o || 'unknown'] || 0) + 1;
  console.log(`[chaos] pre-kill distribution: ${JSON.stringify(preDist)}`);

  if (preVictim.length === 0) {
    console.error(`[chaos] no channels owned by ${VICTIM} — nothing to reclaim. Try a different victim or more rooms.`);
    process.exit(2);
  }

  // 4) Kill the victim.
  console.log(`[chaos] killing pod ${VICTIM} at t=0...`);
  const killT0 = Date.now();
  k(`-n ${NS} delete pod ${VICTIM} --grace-period=0 --force 2>&1`, { stdio: 'pipe' });

  // 5) Poll for ownership reclaim — wait until each victim-channel has a
  //    NEW owner (≠ VICTIM, ≠ null). Track per-channel reclaim time.
  const reclaimedAt = {};
  const deadline = killT0 + RECLAIM_TIMEOUT_SEC * 1000;
  let remaining = new Set(preVictim);
  console.log(`[chaos] polling for reclaim (timeout ${RECLAIM_TIMEOUT_SEC}s)...`);
  while (remaining.size > 0 && Date.now() < deadline) {
    await sleep(1000);
    const elapsed = Math.round((Date.now() - killT0) / 1000);
    for (const arn of [...remaining]) {
      const owner = ownerOf(arn, viaPod);
      if (owner && owner !== VICTIM) {
        reclaimedAt[arn] = (Date.now() - killT0) / 1000;
        remaining.delete(arn);
      }
    }
    if (elapsed % 5 === 0) {
      console.log(`[chaos] t+${elapsed}s reclaimed=${preVictim.length - remaining.size}/${preVictim.length}`);
    }
  }

  // 6) Wait for victim pod to come back up (StatefulSet recreates).
  console.log(`[chaos] waiting for ${VICTIM} to be Ready again...`);
  const recreateDeadline = Date.now() + 90000;
  while (Date.now() < recreateDeadline) {
    try {
      const ready = k(`-n ${NS} get pod ${VICTIM} --no-headers 2>/dev/null`).trim();
      if (ready.includes('1/1') && ready.includes('Running')) break;
    } catch (_) {}
    await sleep(2000);
  }
  const recreateMs = Date.now() - killT0;

  // 7) Report.
  console.log('\n=== RECLAIM TIMELINE ===');
  const reclaimTimes = Object.values(reclaimedAt).sort((a, b) => a - b);
  if (reclaimTimes.length === 0) {
    console.log('  NO channels reclaimed within timeout — F4/AutoReclaim path not engaging?');
  } else {
    console.log(`  reclaimed: ${reclaimTimes.length}/${preVictim.length}`);
    console.log(`  first:     ${reclaimTimes[0]?.toFixed(2)}s`);
    console.log(`  median:    ${reclaimTimes[Math.floor(reclaimTimes.length / 2)]?.toFixed(2)}s`);
    console.log(`  p95:       ${reclaimTimes[Math.floor(reclaimTimes.length * 0.95)]?.toFixed(2)}s`);
    console.log(`  last:      ${reclaimTimes[reclaimTimes.length - 1]?.toFixed(2)}s`);
    if (remaining.size > 0) console.log(`  unreclaimed: ${remaining.size}`);
  }
  console.log(`  victim pod recovered after: ${(recreateMs / 1000).toFixed(1)}s`);

  // 8) Post-recovery distribution.
  const postPods = pods();
  console.log(`\n[chaos] post-recovery pods: ${postPods.join(',')}`);
  const postViaPod = postPods.find(p => p !== VICTIM) || postPods[0];
  const postOwners = {};
  for (const arn of channels) postOwners[arn] = ownerOf(arn, postViaPod);
  const postDist = {};
  for (const o of Object.values(postOwners)) postDist[o || 'unknown'] = (postDist[o || 'unknown'] || 0) + 1;
  console.log(`[chaos] post-kill distribution: ${JSON.stringify(postDist)}`);

  // 9) Save report.
  const fs = require('fs');
  const reportPath = `/tmp/chaos-pod-kill-${Date.now()}.json`;
  fs.writeFileSync(reportPath, JSON.stringify({
    pods: sfu, victim: VICTIM, rooms: channels.length,
    preDistribution: preDist,
    victimOwned: preVictim.length,
    reclaimedAt,
    reclaimedCount: reclaimTimes.length,
    timeline: { first: reclaimTimes[0], median: reclaimTimes[Math.floor(reclaimTimes.length / 2)], last: reclaimTimes[reclaimTimes.length - 1] },
    recreateMs,
    postDistribution: postDist,
  }, null, 2));
  console.log(`\n[chaos] report → ${reportPath}`);
}

main().catch(err => { console.error('FATAL:', err && err.message); process.exit(1); });
