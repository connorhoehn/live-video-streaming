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
  'singletons.test.js',
  'flags.test.js',
  'coordination.test.js',
  'quota-enforcer.test.js',
  'viewer-tracker.test.js',
  'circuit-breaker.test.js',
  'middleware/quotaMiddleware.test.js',
  'clip-manager.test.js',
  'playback-auth.test.js',
  'auth/bearerAuth.test.js',
  'auth/participantTokens.test.js',
  'auth/keys.test.js',
  'hls/timed-metadata.test.js',
  'hls/llhls-utils.test.js',
  'api-srt.test.js',
  'api-metrics.test.js',
  'api/producers.test.js',
  'api/rooms.test.js',
  'api/stats.test.js',
  'api/streams.test.js',
  'api/channels/clips.test.js',
  'api/channels/chatBans.test.js',
  'api/admin/disconnect.test.js',
  'services/http-utils.test.js',
  'api/transports.test.js',
  'api-ice-servers.test.js',
  'api-clients.test.js',
  'api-admin-flags.test.js',
  'api-health.test.js',
  'pipe-pull-handler.test.js',
  'sessions-store.test.js',
  'pool-service.test.js',
  'sessions-lobby.test.js',
  'sessions-go-live.test.js',
  'sessions-polls-qa-rsvp.test.js',
  'services-new.test.js',
  'api-me-new.test.js',
  'api-admin-apikeys.test.js',
  'api-chat-pinning.test.js',
  'api-uploads.test.js',
  'api-channels-extras.test.js',
  'api-chat-config.test.js',
  'api-me-social.test.js',
  'api-follow-qoe.test.js',
  'api-followsvc-dataexport.test.js',
  'api-groups.test.js',
  'sessions-moderation.test.js',
  'sessions-engagement.test.js',
  'sessions-misc.test.js',
  'sessions-core.test.js',
  'sessions-breakouts-captions.test.js',
  'sessions-recording-clips.test.js',
  'sessions-ads-analytics.test.js',
  'services-series-audit-geo.test.js',
  'services-scheduled-email-chapters.test.js',
  'workers-push-pool-mod.test.js',
  'api-search-qoe.test.js',
  'api-me-profile-push-admin.test.js',
  'text-moderator.test.js',
  'agent-participant.test.js',
  'ics-builder.test.js',
  'event-bus.test.js',
  'post-recording-summarize.test.js',
  'notification-ws-server.test.js',
  'rotate-keys.test.js',
  'api-create-stream.test.js',
  'api-playback-tokens.test.js',
  'pool-replenish.test.js',
  'post-recording-chapters.test.js',
  'scheduled-session-tracker.test.js',
  'frame-moderator.test.js',
  'stt-worker.test.js',
  'clip-extractor.test.js',
  'block-list-service.test.js',
  'audit-log.test.js',
  'lobby-store.test.js',
  'geo-tracker.test.js',
  'analytics-collector.test.js',
  'api-admin-sessions.test.js',
  'api-sessions-handlers.test.js',
  'rsvp-service.test.js',
  'emoji-resolver.test.js',
  'api-chat-report.test.js',
  'api-session-ops.test.js',
  'api-timed-metadata-handler.test.js',
  'push-dispatcher.test.js',
  'stream-events-hub.test.js',
  'chapter-gen-placement.test.js',
  'cloudwatch-exporter.test.js',
  'peer-load.test.js',
  'log.test.js',
  'jwks.test.js',
  'jwt-metrics.test.js',
  'health.test.js',
  'storage-local.test.js',
  'webhook-dispatcher.test.js',
  'player-shim-metadata.test.js',
  'api-admin-quotas.test.js',
  'api-chat-bans.test.js',
  'api-cluster-snapshot.test.js',
  'api-info.test.js',
  'chat-hub.test.js',
  'chat-tokens.test.js',
  'sdpUtils.test.js',
  'qoe-collector.test.js',
  'auth-edge-cases.test.js',
  'channel-store.test.js',
  'recording-gc.test.js',
  'metrics-prom.test.js',
  'utils-constants.test.js',
  'utils-http.test.js',
  'api-qoe-streams.test.js',
  'middleware-rate-limiter.test.js',
  'api/diag.test.js',
  'api/ice-servers.test.js',
  'audio-level-observer.test.js',
  'coordinator-client.test.js',
  'api/signaling.test.js',
  'api/coordinator.test.js',
  'api-mesh-handlers.test.js',
  'api-pipe-transports.test.js',
  'api-channel-rotatekey-peers.test.js',
  'api-pipe-produce-nodes.test.js',
  'cross-pod-proxy.test.js',
  'channelOwnership.test.js',
  'channelOwnership-epoch.test.js',
  'id3-segment-injector.test.js',
  'cluster-metrics.test.js',
  'admin-cleanup.test.js',
  'metrics-bridge.test.js',
  'self-healing.test.js',
  'StreamEventsHub.test.js',
  'meshpipe-idempotency.test.js',
  'managers/MetricsManager.test.js',
  'managers/PeerManager.test.js',
  'managers/ConfigManager.test.js',
  'managers/RoomManager.test.js',
  'api-endpoints.test.js',
  'api-proxy.test.js',
  'chat-ws-server.test.js',
  'chat-ws.test.js',
  'cluster-snapshot.test.js',
  'entity-registry-gossip.test.js',
  'entity-registry-mesh-adapter.test.js',
  'http-utils.test.js',
  'integration.test.js',
  'lifecycle.test.js',
  'MediaSoupLoadPlacement.test.js',
  'metrics-broadcast-gossip.test.js',
  'participant-tokens.test.js',
  'pipe-pull-gossip-native.test.js',
  'redis-pubsub-duplicate.test.js',
  'timed-metadata.test.js',
  'ViewerTracker.test.js',
  'web-broadcast-reconnect.test.js',
  'whip.test.js',
  'whep.test.js',
  'ws/streamEvents.test.js',
  'admin-disconnect.test.js',
  'hls/id3-segment-injector.test.js',
  'recording-manager.test.js',
  'rtmp-ingest.test.js',
  'srt/SrtIngestServer.test.js',
  'tap-manager.test.js',
  'thumbnail-manager.test.js',
  'dvr/DvrPlaylist.test.js',
  'placement/MediaSoupLoadPlacement.test.js',
  'cluster/lifecycle.test.js',
  'cluster/kernel.test.js',
  'clips/ClipManager.test.js',
  'config/flags.test.js',
  '../player-shim/test/text-metadata-cue.test.js',
  '../web-broadcast-shim/test/stage-lifecycle.test.js',
  // Add more as they're made mockable
];

// Integration tests that require live cluster (excluded from `npm test`)
const INTEGRATION_TESTS = [
  'cluster-test.js',
  'cluster-adapter.test.js',
  'cluster-kernel-smoke.test.js',
  'distributed-core-smoke.test.js',
  'chat-hub-fanout.test.js',
  'api-timed-metadata.test.js',
  // Add more as identified
];

async function runTest(file) {
  return new Promise((resolve, reject) => {
    const testPath = path.join(__dirname, file);
    if (!fs.existsSync(testPath)) {
      console.log(`⚠️  ${file} not found, skipping`);
      return resolve({ file, skipped: true });
    }

    const proc = spawn('node', [testPath], {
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
  if (failed > 0) console.log(`  ❌ Failed: ${failed}`);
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
