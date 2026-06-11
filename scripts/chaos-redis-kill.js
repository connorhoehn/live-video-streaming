#!/usr/bin/env node
// chaos-redis-kill.js — kill the Redis pod mid-stream and measure how
// long it takes the LVS cluster to recover.
//
// Exercises:
//   - node-redis v4 auto-reconnect on every SFU pod
//   - LeasedKVLock-backed SingletonManager re-election (recording-gc,
//     channel-reaper, metrics-aggregator, room-membership-sweeper)
//   - RoomMembership write resumption after Redis returns
//   - ChannelRouter duplicate-claim canary
//   - SFU pod stability (must not crash/restart)
//
// Usage:
//   ADMIN_TOKEN=... node scripts/chaos-redis-kill.js \
//     --context arn:aws:eks:us-east-1:123456789012:cluster/sfu-dev \
//     --rooms 10 [--ns live-streaming] [--warmup 10] [--observe 30]

const { execSync } = require('child_process');
const fs = require('fs');

function arg(flag, defValue) {
  const i = process.argv.indexOf(flag);
  return i < 0 ? defValue : process.argv[i + 1];
}

const NS = arg('--ns', 'live-streaming');
const CTX = arg('--context', process.env.KUBECTL_CONTEXT || '');
const CTX_FLAG = CTX ? `--context=${CTX}` : '';
const ROOMS = Number(arg('--rooms', 10));
const WARMUP_SEC = Number(arg('--warmup', 10));
const OBSERVE_SEC = Number(arg('--observe', 30));
const RECOVERY_TIMEOUT_SEC = Number(arg('--recovery-timeout', 90));
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN) {
  console.error('ADMIN_TOKEN env required');
  process.exit(1);
}

function k(args, opts = {}) {
  return execSync(`kubectl ${CTX_FLAG} ${args}`, { encoding: 'utf8', ...opts });
}

function sfuPods() {
  return k(`-n ${NS} get pods -l app=sfu --no-headers -o custom-columns=NAME:.metadata.name,READY:.status.containerStatuses[0].ready,RESTARTS:.status.containerStatuses[0].restartCount --field-selector=status.phase=Running 2>/dev/null`)
    .trim().split('\n').filter(Boolean).map(line => {
      const [name, ready, restarts] = line.split(/\s+/);
      return { name, ready: ready === 'true', restarts: Number(restarts || 0) };
    });
}

function redisPodLine() {
  // Returns "name ready" or null. Pod may briefly be in Pending after force-delete.
  try {
    const line = k(`-n ${NS} get pods -l app=redis --no-headers -o custom-columns=NAME:.metadata.name,READY:.status.containerStatuses[0].ready,PHASE:.status.phase 2>/dev/null`).trim();
    if (!line) return null;
    const [name, ready, phase] = line.split(/\s+/);
    return { name, ready: ready === 'true', phase };
  } catch (_) { return null; }
}

function curlExec(pod, method, path, body, contentType = 'application/json', timeoutMs = 10000) {
  const args = [
    `--context=${CTX}`,
    'exec', '-n', NS, pod, '--',
    'wget', '-qO-', '-S', '--timeout=5', '--tries=1',
    '--method', method,
    '--header', `Authorization: Bearer ${ADMIN_TOKEN}`,
    '--header', `Content-Type: ${contentType}`,
  ];
  if (body != null) args.push('--body-data', body);
  args.push(`http://localhost:3001${path}`);
  try {
    const out = execSync('kubectl ' + args.map(s => `'${s.replace(/'/g, "'\\''")}'`).join(' '), { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs });
    return { status: 200, body: out };
  } catch (err) {
    const stderr = String(err.stderr || '');
    const m = stderr.match(/HTTP\/1\.\d (\d+)/);
    return { status: m ? Number(m[1]) : 0, body: String(err.stdout || ''), raw: stderr, timedOut: err.killed === true };
  }
}

function scrapeMetrics(pod) {
  try {
    const out = k(`-n ${NS} exec ${pod} -- wget -qO- --timeout=5 --tries=1 http://localhost:3001/metrics 2>/dev/null`, { timeout: 15000 });
    return parseProm(out);
  } catch (_) { return {}; }
}

function parseProm(text) {
  const out = {};
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([0-9eE.+-]+)/);
    if (!m) continue;
    const key = m[1] + (m[2] || '');
    out[key] = Number(m[3]);
  }
  return out;
}

function sumMetric(snap, namePrefix) {
  let s = 0; let found = false;
  for (const [k, v] of Object.entries(snap)) {
    if (k === namePrefix || k.startsWith(namePrefix + '{')) { s += v; found = true; }
  }
  return found ? s : null;
}

function leaderFlagsByGroup(snap) {
  const out = {};
  for (const [k, v] of Object.entries(snap)) {
    if (k.startsWith('dcore_election_leader{')) {
      const m = k.match(/group="([^"]+)"/);
      if (m) out[m[1]] = v;
    }
  }
  return out;
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const degenerateSdp = [
  'v=0', 'o=- 1 1 IN IP4 0.0.0.0', 's=-', 't=0 0',
  'a=group:BUNDLE 0', 'a=fingerprint:sha-256 00:11:22:33',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:0', 'a=sendonly', 'a=rtpmap:111 opus/48000/2',
  'a=ice-ufrag:abc', 'a=ice-pwd:def01234567890abcdef0123456',
  'a=setup:actpass',
].join('\n');

function fireWhip(pod, arn) {
  return curlExec(pod, 'POST', `/api/channels/${encodeURIComponent(arn)}/whip`, degenerateSdp, 'application/sdp', 8000);
}

function classify(r) {
  // 2xx/4xx counted as "responded" (server up). 0 / 5xx / timed-out counted as "failed".
  if (r.timedOut) return 'failed';
  if (r.status >= 200 && r.status < 500) return 'ok';
  return 'failed';
}

async function main() {
  const sfuInit = sfuPods();
  const redisInitInfo = redisPodLine();
  const redisInit = redisInitInfo && redisInitInfo.name;
  console.log(`[redis-chaos] sfu pods: ${sfuInit.map(p => `${p.name}(r=${p.restarts})`).join(', ')}`);
  console.log(`[redis-chaos] redis pod: ${redisInit}`);
  console.log(`[redis-chaos] rooms=${ROOMS} warmup=${WARMUP_SEC}s observe=${OBSERVE_SEC}s recoveryTimeout=${RECOVERY_TIMEOUT_SEC}s`);

  if (sfuInit.length === 0) { console.error('no SFU pods found'); process.exit(1); }
  if (!redisInit) { console.error('no redis pod found'); process.exit(1); }

  const sfu = sfuInit.map(p => p.name);

  // 1) Create N channels.
  const channels = [];
  console.log(`[redis-chaos] creating ${ROOMS} channels...`);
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
  console.log(`[redis-chaos] created ${channels.length}/${ROOMS} channels`);
  if (channels.length === 0) { console.error('channel creation failed; aborting'); process.exit(1); }

  // 2) Fire WHIPs to claim them (placement hits Redis for room-affinity).
  console.log(`[redis-chaos] firing initial WHIPs to claim channels...`);
  for (const arn of channels) {
    fireWhip(sfu[Math.floor(Math.random() * sfu.length)], arn);
  }

  // 3) Warmup before kill.
  console.log(`[redis-chaos] warmup ${WARMUP_SEC}s before kill...`);
  await sleep(WARMUP_SEC * 1000);

  // 4) Snapshot pre-kill metrics across all pods.
  console.log(`[redis-chaos] snapshotting pre-kill metrics...`);
  const preSnap = {};
  for (const p of sfu) preSnap[p] = scrapeMetrics(p);
  const preLeaders = {};
  for (const p of sfu) preLeaders[p] = leaderFlagsByGroup(preSnap[p]);
  console.log(`[redis-chaos] pre-kill leaders:`);
  for (const p of sfu) {
    const groups = Object.entries(preLeaders[p]).filter(([_, v]) => v > 0).map(([g]) => g);
    console.log(`  ${p}: ${groups.length ? groups.join(',') : '(none)'}`);
  }
  const preDupClaim = {};
  for (const p of sfu) preDupClaim[p] = sumMetric(preSnap[p], 'dcore_router_duplicate_claim_total') || 0;
  const preRedirLoop = {};
  for (const p of sfu) preRedirLoop[p] = sumMetric(preSnap[p], 'channel_claim_redirect_loop_avoided_total') || 0;
  const preDeadPod = {};
  for (const p of sfu) preDeadPod[p] = sumMetric(preSnap[p], 'sfu_room_membership_dead_pod_evicted_total') || 0;

  // 5) Kill redis pod.
  console.log(`[redis-chaos] killing redis pod ${redisInit} at t=0...`);
  const killT0 = Date.now();
  try {
    k(`-n ${NS} delete pod ${redisInit} --grace-period=0 --force 2>&1`, { stdio: 'pipe' });
  } catch (err) {
    console.error('delete pod failed:', err.message);
  }

  // 6) Poll for redis pod readiness, while also probing WHIPs against random
  //    channels to measure data-plane impact. The probes are inline (serial)
  //    on a 1.5s cadence so the event loop stays responsive.
  let redisNewName = null;
  let redisReadyAt = null;
  let redisDeletedAt = null;       // moment the old pod is gone or unready
  const whipDuringOutage = { ok: 0, failed: 0 };
  const whipPostRecovery = { ok: 0, failed: 0 };
  const deadline = killT0 + RECOVERY_TIMEOUT_SEC * 1000;
  console.log(`[redis-chaos] polling for redis recovery + probing WHIPs (timeout ${RECOVERY_TIMEOUT_SEC}s)...`);

  let tick = 0;
  while (Date.now() < deadline) {
    tick++;
    const rp = redisPodLine();
    if (rp) {
      if (redisDeletedAt == null && (rp.name !== redisInit || !rp.ready)) {
        redisDeletedAt = (Date.now() - killT0) / 1000;
      }
      if (rp.name !== redisInit && rp.ready) {
        redisNewName = rp.name;
        redisReadyAt = (Date.now() - killT0) / 1000;
        console.log(`[redis-chaos] new redis pod ${rp.name} READY at t+${redisReadyAt.toFixed(1)}s`);
        break;
      }
    }
    // Probe a WHIP each tick to record outage-window failures.
    const arn = channels[Math.floor(Math.random() * channels.length)];
    const pod = sfu[Math.floor(Math.random() * sfu.length)];
    const r = fireWhip(pod, arn);
    if (classify(r) === 'ok') whipDuringOutage.ok++; else whipDuringOutage.failed++;
    if (tick % 3 === 0) {
      const elapsed = ((Date.now() - killT0) / 1000).toFixed(1);
      console.log(`[redis-chaos] t+${elapsed}s redis=${rp ? `${rp.name}(ready=${rp.ready})` : 'missing'} whipDuringOutage=${JSON.stringify(whipDuringOutage)}`);
    }
    await sleep(1000);
  }
  if (redisReadyAt == null) {
    console.error('[redis-chaos] redis pod never became ready within timeout');
  }

  // 7) Observe post-recovery window — keep probing WHIPs.
  console.log(`[redis-chaos] observing ${OBSERVE_SEC}s post-recovery...`);
  const observeDeadline = Date.now() + OBSERVE_SEC * 1000;
  while (Date.now() < observeDeadline) {
    const arn = channels[Math.floor(Math.random() * channels.length)];
    const pod = sfu[Math.floor(Math.random() * sfu.length)];
    const r = fireWhip(pod, arn);
    if (classify(r) === 'ok') whipPostRecovery.ok++; else whipPostRecovery.failed++;
    await sleep(1500);
  }

  // 8) Snapshot post-recovery metrics.
  console.log(`[redis-chaos] snapshotting post-recovery metrics...`);
  const postSnap = {};
  for (const p of sfu) postSnap[p] = scrapeMetrics(p);
  const postLeaders = {};
  for (const p of sfu) postLeaders[p] = leaderFlagsByGroup(postSnap[p]);
  const postDupClaim = {};
  for (const p of sfu) postDupClaim[p] = sumMetric(postSnap[p], 'dcore_router_duplicate_claim_total') || 0;
  const postRedirLoop = {};
  for (const p of sfu) postRedirLoop[p] = sumMetric(postSnap[p], 'channel_claim_redirect_loop_avoided_total') || 0;
  const postDeadPod = {};
  for (const p of sfu) postDeadPod[p] = sumMetric(postSnap[p], 'sfu_room_membership_dead_pod_evicted_total') || 0;

  // 9) Leader reconvergence assessment.
  const groupsSeen = new Set();
  for (const p of sfu) for (const g of Object.keys(preLeaders[p])) groupsSeen.add(g);
  for (const p of sfu) for (const g of Object.keys(postLeaders[p])) groupsSeen.add(g);
  const leadershipReport = {};
  let leadershipChanges = 0;
  for (const g of groupsSeen) {
    const preLeader = sfu.find(p => (preLeaders[p][g] || 0) > 0) || null;
    const postLeader = sfu.find(p => (postLeaders[p][g] || 0) > 0) || null;
    const postCount = sfu.filter(p => (postLeaders[p][g] || 0) > 0).length;
    leadershipReport[g] = { pre: preLeader, post: postLeader, postLeaderCount: postCount };
    if (preLeader && postLeader && preLeader !== postLeader) leadershipChanges++;
  }

  // 10) Pod stability.
  const sfuPost = sfuPods();
  const sfuRestarts = sfuPost.map(p => {
    const before = sfuInit.find(q => q.name === p.name);
    return { name: p.name, ready: p.ready, restartsBefore: before ? before.restarts : null, restartsAfter: p.restarts };
  });
  const podsThatRestarted = sfuRestarts.filter(p => p.restartsBefore != null && p.restartsAfter > p.restartsBefore);

  // 11) Canary deltas.
  let dupClaimDelta = 0;
  for (const p of sfu) dupClaimDelta += (postDupClaim[p] || 0) - (preDupClaim[p] || 0);
  let redirLoopDelta = 0;
  for (const p of sfu) redirLoopDelta += (postRedirLoop[p] || 0) - (preRedirLoop[p] || 0);
  let deadPodDelta = 0;
  for (const p of sfu) deadPodDelta += (postDeadPod[p] || 0) - (preDeadPod[p] || 0);

  // 12) Log signals (since kill window).
  const reconnectSignals = {};
  for (const p of sfu) {
    try {
      const sinceSec = Math.max(120, OBSERVE_SEC + RECOVERY_TIMEOUT_SEC + 30);
      const log = k(`-n ${NS} logs ${p} --since=${sinceSec}s --tail=3000 2>/dev/null`, { timeout: 30000 });
      const reconnect = (log.match(/redis.{0,40}(reconn|ready|connection)/gi) || []).length;
      const leaderChange = (log.match(/(elected|acquired|deposed|leader)/gi) || []).length;
      const econn = (log.match(/ECONNREFUSED|EPIPE|ECONNRESET|client closed|connection lost/g) || []).length;
      reconnectSignals[p] = { reconnect, leaderChange, econn };
    } catch (_) {
      reconnectSignals[p] = { reconnect: 0, leaderChange: 0, econn: 0 };
    }
  }

  // 13) Report.
  console.log('\n=== REDIS CHAOS REPORT ===');
  console.log(`  redis kill → new pod ready:  ${redisReadyAt != null ? redisReadyAt.toFixed(1) + 's' : 'TIMEOUT'}`);
  console.log(`  redis unavailable from:      ${redisDeletedAt != null ? 't+' + redisDeletedAt.toFixed(1) + 's' : 'n/a'}`);
  console.log(`  WHIPs during outage:         ok=${whipDuringOutage.ok} fail=${whipDuringOutage.failed}`);
  console.log(`  WHIPs post-recovery:         ok=${whipPostRecovery.ok} fail=${whipPostRecovery.failed}`);
  console.log(`  duplicate-claim delta:       ${dupClaimDelta}`);
  console.log(`  redirect-loop-avoided delta: ${redirLoopDelta}`);
  console.log(`  dead-pod-evicted delta:      ${deadPodDelta}`);
  console.log(`  SFU pod restarts:            ${podsThatRestarted.length === 0 ? 'none' : podsThatRestarted.map(p => p.name).join(',')}`);
  console.log(`  singleton leader changes:    ${leadershipChanges}`);
  console.log(`  --- leadership per group ---`);
  for (const [g, info] of Object.entries(leadershipReport)) {
    const mark = info.postLeaderCount === 1 ? 'OK' : (info.postLeaderCount === 0 ? 'NONE' : `SPLIT(${info.postLeaderCount})`);
    console.log(`    ${g}: pre=${info.pre || '-'} post=${info.post || '-'} [${mark}]`);
  }
  console.log(`  --- log signals per pod (since kill) ---`);
  for (const [p, sig] of Object.entries(reconnectSignals)) {
    console.log(`    ${p}: reconnect=${sig.reconnect} leader=${sig.leaderChange} errors=${sig.econn}`);
  }

  const report = {
    timestamp: new Date().toISOString(),
    context: CTX, ns: NS, rooms: channels.length,
    redis: { initial: redisInit, recreated: redisNewName, recoveryS: redisReadyAt, unavailableFromS: redisDeletedAt },
    whipDuringOutage, whipPostRecovery,
    deltas: { duplicateClaim: dupClaimDelta, redirectLoopAvoided: redirLoopDelta, deadPodEvicted: deadPodDelta },
    sfuRestarts, podsThatRestarted: podsThatRestarted.map(p => p.name),
    leadershipReport, leadershipChanges,
    logSignals: reconnectSignals,
    preLeaders, postLeaders,
  };
  const reportPath = `/tmp/chaos-redis-kill-${Date.now()}.json`;
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n[redis-chaos] report → ${reportPath}`);

  // 14) Exit code.
  let bad = false;
  if (podsThatRestarted.length > 0) { console.log('FAIL: SFU pod restarted'); bad = true; }
  if (dupClaimDelta > 0) { console.log('FAIL: duplicate-claim metric incremented'); bad = true; }
  if (redisReadyAt == null) { console.log('FAIL: redis never recovered'); bad = true; }
  for (const [g, info] of Object.entries(leadershipReport)) {
    if (info.postLeaderCount > 1) { console.log(`FAIL: split-leader on ${g}`); bad = true; }
    if (info.pre && info.postLeaderCount === 0) { console.log(`FAIL: no leader on ${g} post-recovery`); bad = true; }
  }
  process.exit(bad ? 2 : 0);
}

main().catch(err => { console.error('FATAL:', err && err.message); process.exit(1); });
