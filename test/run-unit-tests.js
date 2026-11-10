#!/usr/bin/env node
/**
 * Unit test runner (hub#818)
 *
 * Runs tests that don't require external dependencies (Redis, cluster, mediasoup).
 * Integration tests are excluded and should be run separately with a live cluster.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

// Unit tests that can run standalone with mocks
const UNIT_TESTS = [
  'recording-locks.test.js',
  'recording-profile.test.js',
  'cluster/strategies-registry.test.js',
  'cluster/strategy-room-affine.test.js',
  'singletons.test.js',
  'flags.test.js',
  'coordination.test.js',
  'quota-enforcer.test.js',
  'viewer-tracker.test.js',
  'circuit-breaker.test.js',
  'middleware/quotaMiddleware.test.js',
  'middleware/redisRateLimiter.test.js',
  'middleware/traceContext.test.js',
  'middleware/cognitoServiceToken.test.js',
  'middleware/httpHardening.test.js',
  // Wave 9 Layer 2 — per-tenant rate-limit primitive (unwired)
  'middleware/tenantRateLimit.test.js',
  'observability/first-media-fanout.test.js',
  'observability/hls-segment-roll-sli.test.js',
  'observability/metricsMiddleware.test.js',
  'observability/qoe-histograms.test.js',
  'clip-manager.test.js',
  'playback-auth.test.js',
  'auth/bearerAuth.test.js',
  'auth/participantTokens.test.js',
  'auth/keys.test.js',
  'auth/adminAuth.test.js',
  'auth/opsAuth.test.js',
  'hls/timed-metadata.test.js',
  'hls/llhls-utils.test.js',
  'api-metrics.test.js',
  'whep-pt-alignment.test.js',
  'rate-limit.test.js',
  'api/channels/playbackTokens.test.js',
  'api/channels/clips.test.js',
  'api/channels/createRetry.test.js',
  'api/admin/cleanup.test.js',
  'api/admin/channels.test.js',
  'api/admin/diagnose.test.js',
  'api/admin/keys.test.js',
  'api/admin/quotas.test.js',
  'account-limits.test.js',
  'api/channels/producers.test.js',
  'api/channels/chatTokens.test.js',
  'api/channels/timedMetadata.test.js',
  'api/channels/chat-events.test.js',
  'api/channels/stream-actions.test.js',
  'api/channels/participantTokens.test.js',
  'api/chat-rooms.test.js',
  'api/stages/stages.test.js',
  'api/sessions/sessions.test.js',
  'api/sessions/sessions-alias.test.js',
  'api/channels/chatBans.test.js',
  'api/channels/participantReap.test.js',
  'api/channels/whep.test.js',
  'api/channels/whep-simulcast.test.js',
  'api/channels/whep-layers.test.js',
  'whep-patch.test.js',
  'whep-patch-integration.test.js',
  'whep-patch-edges.test.js',
  'whep-post-etag-and-delete.test.js',
  'api/producers/producers.test.js',
  'api/health.test.js',
  'api/ice-servers.test.js',
  'api/cluster/snapshot.test.js',
  'api/stats/getStats.test.js',
  'api/jwks-metrics.test.js',
  'admin-cleanup.test.js',
  'channel-store.test.js',
  'channel-store-bucket.test.js',
  'entity-registry-mesh-adapter.test.js',
  'metrics-bridge.test.js',
  'worker-pool.test.js',
  'cluster/peerLoad.test.js',
  'cluster/channel-router.test.js',
  'cluster/channel-router-stampede.test.js',
  'channel-ownership-router.test.js',
  'chat-ws-server.test.js',
  'chat-ws.test.js',
  'chat-ws-token-channel-binding.test.js',
  'chat-ws-ban-enforcement.test.js',
  'cluster-metrics.test.js',
  'api/admin/disconnect.test.js',
  'auth-edge-cases.test.js',
  'cluster/kernel.test.js',
  'cluster/lifecycle.test.js',
  'hls/id3-segment-injector.test.js',
  'log.test.js',
  'whip-sdp-utils.test.js',
  'whip/simulcastParser.test.js',
  // Lives under scripts/fuzz/ next to the harness it validates. Was never
  // registered here, which let its corpus assertion rot invisibly against
  // the rid-simulcast parser (0fab8f5) — caught + fixed 2026-08-17.
  '../scripts/fuzz/whip-sdp-fuzz.test.js',
  'sdp-utils-msid-colon.test.js',
  'api/event-subscriptions.test.js',
  'stream-health-monitor.test.js',
  // Wired hub#2160 — all verified standalone-green 2026-05-06
  'admin-disconnect.test.js',
  'api-chat-bans.test.js',
  'api-chat-tokens.test.js',
  'api-channel-read-streamkey.test.js',
  'api-cluster-snapshot.test.js',
  'api-health.test.js',
  'cpu-rate.test.js',
  'api-proxy.test.js',
  'chat-hub.test.js',
  'cluster-snapshot.test.js',
  'hls-id3-injector.test.js',
  'http-utils.test.js',
  'jwks.test.js',
  'jwt-metrics.test.js',
  'MediaSoupLoadPlacement.test.js',
  'mesh-pipe-dcore-transport.test.js',
  'meshpipe-idempotency.test.js',
  'metrics-prom.test.js',
  'participant-tokens.test.js',
  'peer-load.test.js',
  'qoe-collector.test.js',
  'quota-middleware.test.js',
  'quota-viewer-over-admission.test.js',
  'rateLimit.test.js',
  'recording-gc.test.js',
  'recording-gc-resumable.test.js',
  'recording-integrity-probe.test.js',
  'recording-manager.test.js',
  'recording-screen-identity.test.js',
  'recording-token-seat.test.js',
  'recording-repair.test.js',
  'recording-state-push.test.js',
  'recording-upload-retry.test.js',
  'redis-pubsub-duplicate.test.js',
  'rtmp-ingest.test.js',
  'services/sessionStore.test.js',
  'services/denyList.test.js',
  'services/signaling-proxy.test.js',
  'services/cluster-event-stream.test.js',
  'core/web-server.test.js',
  'utils-free-udp-port.test.js',
  'workers/denyListWatcher.test.js',
  'auth/memberId.test.js',
  'wave5-contract.test.js',
  'self-healing.test.js',
  'worker-restart.test.js',
  'storage-local.test.js',
  'storage-s3-multipart.test.js',
  'transcription-enqueuer.test.js',
  'anti-stampede-multi-pod.test.js',
  'StreamEventsHub.test.js',
  'tap-manager.test.js',
  'thumbnail-manager.test.js',
  'utils-http.test.js',
  'ViewerTracker.test.js',
  'web-broadcast-reconnect.test.js',
  'webhook-dispatcher.test.js',
  'whep.test.js',
  'whip-whep-idempotency.test.js',
  'whip-drain-guard.test.js',
  'whip-supersede-publisher.test.js',
  'channel-router-proxy.test.js',
  'idempotency-middleware.test.js',
  'event-declarations.test.js',
  // Producer/schema drift guard — validates a fixture per EMIT SITE
  // against src/event-declarations.js (audit 2026-09-07).
  'event-declaration-payloads.test.js',
  'loop-parser.test.js',
  'loop-escalator.test.js',
  'lvs-client.test.js',
  // Registered 2026-06-01 — were orphan (existed in test/ but not run).
  'channel-reaper.test.js',
  // State-machine P0 — zombie CLAIMED channel sweep (AUDIT-STATE-MACHINES-2026-06-13 #3).
  'zombie-channel-sweep.test.js',
  'chat-tokens.test.js',
  'health.test.js',
  'managers/RoomManager.test.js',
  'producer-reaper.test.js',
  'transport-reaper.test.js',
  'transport-health-log.test.js',
  'id3-segment-injector.test.js',
  'stage-ws-server.test.js',
  'cluster-adapter-bind.test.js',
  'cluster-adapter-getalivenodes.test.js',
  'cluster-adapter-peer-messaging.test.js',
  'transport-auto-cleanup.test.js',
  'streamEvents-cluster.test.js',
  'streamEvents-targeted.test.js',
  'timed-metadata.test.js',
  'lifecycle.test.js',
  'clips/ClipManager.test.js',
  'srt/SrtIngestServer.test.js',
  'ws/streamEvents.test.js',
  'mesh-pipe-idempotency.test.js',
  'recording-gc-cloud.test.js',
  // Registered 2026-06-01 — node:test runner style (see NODE_TEST_FILES).
  'managers/ConfigManager.test.js',
  'managers/PeerManager.test.js',
  'dvr/DvrPlaylist.test.js',
  'api/admin/disconnect-session.test.js',
  'api/debug/cluster-membership.test.js',
  'api/debug/aggregate.test.js',
  'api/debug/state.test.js',
  'api/debug/auth-gate.test.js',
  'api/cluster/topology-auth-gate.test.js',
  'api/debug/placement.test.js',
  'api/debug/singletons.test.js',
  'exporters/CloudWatchExporter.test.js',
  // hub#1366/#1404/#1418/#1429 — node:test files. These were added only
  // to NODE_TEST_FILES in prior commits; without a UNIT_TESTS entry the
  // runner silently skipped them. Listed here so `npm test` actually
  // invokes them.
  'api/admission-gate-307.test.js',
  'api/pickoff-unit.test.js',
  'api/cors-expose-headers.test.js',
  'cluster/placement.test.js',
  'api/channels/hls-unit.test.js',
  'api/channels/transports-unit.test.js',
  'api/calls-unit.test.js',
  'managers/CallManager.test.js',
  'websocket/dashboard-auth.test.js',
  'api/legacy-surface-auth.test.js',
  'api/sessions/sessions-service-auth.test.js',
  'api/channels/recordings-auth.test.js',
  'api/event-subscriptions-auth.test.js',
  'security/committed-secrets.test.js',
  'api/channels/channel-routes-auth.test.js',
  'api/channels/channel-delete-cascade.test.js',
  'api/sessions/session-channels-private.test.js',
  'api/webhook-targets.test.js',
  'api/channels/transport-channel-binding.test.js',
  'auth/token-hardening.test.js',
  'auth/token-type-separation.test.js',
  // Wave 8 Security P0 — JWT-in-query-param Bearer migration (AUDIT-SECURITY-2026-06-13 #1)
  'auth/query-token-playback.test.js',
  'auth/query-token-chat-ws.test.js',
  // Closes Audit-8 #1 gap (AUDIT-TEST-COVERAGE-2026-06-13): TransportManager public API
  'managers/transport-manager.test.js',
  // Wave 8 Performance — prebuilt chat WS error buffers + alive-set O(1) lookup
  // (AUDIT-PERFORMANCE-2026-06-13 wins 1+2)
  'perf-alive-set-linear-scan.test.js',
  // AUDIT-CROSS-REPO-2026-06-13 #3 — composedUrl staleness fix
  'api/recordings/composed-url.test.js',
  // Audit-8 most-risk integration gap: cross-pod WHIP→WHEP end-to-end
  // (AUDIT-TEST-COVERAGE-2026-06-13 Gap 3). Two real Express servers,
  // shared entity registry (CRDT memory mode), no Redis/mediasoup required.
  'integration/cross-pod-whip-whep.test.js',
  // Wave 8 Stream 8.7 — recording crash recovery
  'recording-session-registry.test.js',
  'recording-sweeper.test.js',
  'recording-manager-crash-recovery.test.js',
  // v3.2 — first-RTP reaper for the STATIC startup cohort. Fails if a
  // recording started against an already-disconnected publisher's surviving
  // producers is allowed to keep a header-only 796-byte leg in tracks[].
  // Spawns real ffmpeg; ~20s.
  'recording/first-rtp-static-cohort.test.js',
  // DTLS role-mapping regression contract (bug f161753, 2026-06-13).
  // Fails if dtlsRoleFromOffer is re-inverted (setup:actpass→'server' collision path).
  'integration/whip-dtls-role-contract.test.js',
  // Wave 9 Layer 1 — auth-gate GET /api/channels + GET /api/channels/:arn/ready
  // (WSG-INTEGRATION-SCOPE-2026-06-13 §3b browser-direct LVS route gaps).
  'api/channels/auth-gate-browse.test.js',
  // Wave 9 Layer 1 — health/info/stats/producers auth gate (audit finding #5).
  // /api/health stays public (k8s probe); /api/health/detailed + /info + /stats/* + /producers gated.
  'api/health-info-stats-auth-gate.test.js',
  // F7 audit fix: pipe-produce must use producer.id (not pipeConsumer.id).
  'mesh/MeshPipeManager-pipe-produce-id.test.js',
  // Lane V1 — fenced channel lease: owner killed, ownership moves once,
  // pipes rebuilt idempotently, stale owner's writes rejected.
  'channel-owner-failover-fenced.test.js',
  // Wave 9.5: sfu_pipe_orphan_targets gauge — silent-regression guard.
  'mesh/pipe-orphan-targets.test.js',
  // Wave 9.6: HlsMuxer mux loop — _tick state machine, cooldown, dedup, watchdog.
  'hls/hls-muxer-mux-loop.test.js',
  // Wave 9.4 / H18 — WorkerPool workerEvicted + TransportManager handle eviction
  'managers/worker-pool-eviction.test.js',
  // 2026-10 — room-affine worker placement + honest cap env parsing
  // (fake workers; the second file spawns 2 real mediasoup workers and
  // skips itself if the worker binary is unavailable).
  'managers/worker-placement.test.js',
  'managers/worker-placement-mediasoup.test.js',
  // Wave 9.7 — distributed-core pin bump compat (arnHash hex, closedSet API, createGuardedHistogram, LeasedKVLock)
  'integration/dcore-bump-compat.test.js',
];

// NOTE: api/channels/auth-gate-browse.test.js is also registered above in UNIT_TESTS.

// Integration tests that require live cluster (excluded from `npm test`)
const INTEGRATION_TESTS = [
  'cluster-test.js',
  'cluster-adapter.test.js',
  'cluster-kernel-smoke.test.js',
  'distributed-core-smoke.test.js',
  'chat-hub-fanout.test.js',
  'api-timed-metadata.test.js',
];

// Tests that use Node's built-in `node:test` runner (describe/it/beforeEach).
// Invoked with `node --test <file>` instead of `node <file>` so describe/it
// resolve from the test runner's globals + per-suite assertion reporting works.
const NODE_TEST_FILES = [
  'config/insecureDev.test.js',
  'api/insecure-dev-mode.test.js',
  'observability/metricsMiddleware.test.js',
  'observability/qoe-histograms.test.js',
  'auth/opsAuth.test.js',
  'auth/adminAuth.test.js',
  'managers/ConfigManager.test.js',
  'managers/PeerManager.test.js',
  'dvr/DvrPlaylist.test.js',
  'api/admin/disconnect-session.test.js',
  'api/debug/cluster-membership.test.js',
  'api/debug/aggregate.test.js',
  'api/debug/state.test.js',
  'api/debug/auth-gate.test.js',
  'api/cluster/topology-auth-gate.test.js',
  'api/debug/placement.test.js',
  'api/debug/singletons.test.js',
  'exporters/CloudWatchExporter.test.js',
  'whep-sustained-pli.test.js',
  'whip-delete-release-guard.test.js',
  'api/admission-gate-307.test.js',
  'api/pickoff-unit.test.js',
  'api/cors-expose-headers.test.js',
  'cluster/placement.test.js',
  'singletons.test.js',
  'api/channels/hls-unit.test.js',
  'api/channels/transports-unit.test.js',
  'api/calls-unit.test.js',
  'managers/CallManager.test.js',
  'websocket/dashboard-auth.test.js',
  'api/legacy-surface-auth.test.js',
  'api/sessions/sessions-service-auth.test.js',
  'api/channels/recordings-auth.test.js',
  'api/event-subscriptions-auth.test.js',
  'security/committed-secrets.test.js',
  'api/channels/channel-routes-auth.test.js',
  'api/channels/channel-delete-cascade.test.js',
  'api/sessions/session-channels-private.test.js',
  'api/webhook-targets.test.js',
  'api/channels/transport-channel-binding.test.js',
  'auth/token-hardening.test.js',
  'auth/token-type-separation.test.js',
  // Closes Audit-8 #1 gap (AUDIT-TEST-COVERAGE-2026-06-13): TransportManager public API
  'managers/transport-manager.test.js',
  // F7 audit fix: pipe-produce must use producer.id (not pipeConsumer.id).
  'mesh/MeshPipeManager-pipe-produce-id.test.js',
  // Lane V1 — fenced channel lease: owner killed, ownership moves once,
  // pipes rebuilt idempotently, stale owner's writes rejected.
  'channel-owner-failover-fenced.test.js',
  // Wave 9.5: sfu_pipe_orphan_targets gauge — silent-regression guard.
  'mesh/pipe-orphan-targets.test.js',
  // Wave 9.6: HlsMuxer mux loop — _tick state machine, cooldown, dedup, watchdog.
  'hls/hls-muxer-mux-loop.test.js',
  // Wave 9.4 / H18 — WorkerPool workerEvicted + TransportManager handle eviction
  'managers/worker-pool-eviction.test.js',
  // 2026-10 — room-affine worker placement + honest cap env parsing
  // (fake workers; the second file spawns 2 real mediasoup workers and
  // skips itself if the worker binary is unavailable).
  'managers/worker-placement.test.js',
  'managers/worker-placement-mediasoup.test.js',
  // Wave 9 Layer 1 — auth-gate GET /api/channels + GET /api/channels/:arn/ready
  'api/channels/auth-gate-browse.test.js',
  // Wave 9 Layer 1 — health/info/stats/producers auth gate (audit finding #5).
  'api/health-info-stats-auth-gate.test.js',
  // v3.2 — first-RTP reaper for the static startup cohort.
  'recording/first-rtp-static-cohort.test.js',
];

async function runTest(file) {
  return new Promise((resolve, reject) => {
    const testPath = path.join(__dirname, file);
    if (!fs.existsSync(testPath)) {
      console.log(`⚠️  ${file} not found, skipping`);
      return resolve({ file, skipped: true });
    }

    const useNodeTest = NODE_TEST_FILES.includes(file);
    const args = useNodeTest ? ['--test', testPath] : [testPath];
    const proc = spawn('node', args, {
      stdio: 'inherit',
      cwd: path.join(__dirname, '..')
    });

    proc.on('close', (code) => {
      if (code === 0) {
        resolve({ file, passed: true });
      } else {
        resolve({ file, passed: false, exitCode: code });
      }
    });

    proc.on('error', (err) => {
      reject({ file, error: err.message });
    });
  });
}

async function main() {
  console.log('🧪 Running unit tests (no external dependencies required)\n');

  const results = [];
  for (const file of UNIT_TESTS) {
    const result = await runTest(file);
    results.push(result);
  }

  console.log('\n📊 Test Summary:');
  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed && !r.skipped).length;
  const skipped = results.filter(r => r.skipped).length;

  console.log(`  ✅ Passed: ${passed}`);
  if (failed > 0) {
    console.log(`  ❌ Failed: ${failed}`);
    const failedFiles = results.filter(r => !r.passed && !r.skipped);
    for (const r of failedFiles) {
      console.log(`     - ${r.file} (exit ${r.exitCode})`);
    }
  }
  if (skipped > 0) console.log(`  ⚠️  Skipped: ${skipped}`);

  if (failed > 0) {
    console.log('\nSome tests failed.');
    process.exit(1);
  }

  console.log('\n✅ All unit tests passed!');
  console.log('\nTo run integration tests (requires live cluster):');
  console.log('  npm run test:integration');
  process.exit(0);
}

main().catch(err => {
  console.error('Test runner failed:', err);
  process.exit(1);
});
