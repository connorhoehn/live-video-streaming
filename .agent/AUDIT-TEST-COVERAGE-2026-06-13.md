# Test Coverage Audit — 2026-06-13

> Read-only audit of `test/` surface against `src/`. Suite is 191 passing / 0 failing as of audit date.
> 227 test files total; 6 integration-only (require live Redis/cluster); 2 e2e (require CI + Playwright).

---

## TL;DR

The suite is wide but not deep. Module-level unit coverage is strong for auth, cluster
coordination, recording lifecycle, WHIP/WHEP protocol, and the lvs-client SDK. The three
largest gaps are: (1) `TransportManager`'s public API surface has zero dedicated tests
despite being on every hot path; (2) `fanoutSnapshot.computePipeOrphanTargets()` is
completely untested despite feeding the `sfu_pipe_orphan_targets` alert gauge; (3) the
WHIP → CRDT-propagate → cross-pod WHEP → 307 → consume end-to-end path exists only as
mocked unit tests, not as a live-cluster integration flow.

---

## Per-Module Coverage Table

| Module | Dedicated test? | Other refs | Gap rating |
|---|---|---|---|
| `src/managers/TransportManager.js` | NO | 32 refs (all via mocks) | **THIN** |
| `src/observability/fanoutSnapshot.js` | NO | 1 ref (`computeFanoutSnapshot` only) | **THIN** |
| `src/mesh/MeshPipeManager.js` | 2 files | 12 refs | MEDIUM |
| `src/recording/RecordingManager.js` | YES (963 LOC) | 10 refs | GOOD |
| `src/recording/TranscriptionJobEnqueuer.js` | YES | 1 ref | GOOD |
| `src/cluster/ChannelRouter.js` | NO (covered by channel-router.test.js + stampede) | 10 refs | MEDIUM |
| `src/cluster/RoomMembership.js` | 2 files (331 + 280 LOC) | 6 refs | GOOD |
| `src/cluster/singletons.js` | YES (singletons.test.js) | multiple | GOOD |
| `src/cluster/placement.js` | YES (cluster/placement.test.js) | multiple | GOOD |
| `src/cluster/strategies/room-affine.js` | YES (strategy-room-affine.test.js) | multiple | GOOD |
| `src/managers/WorkerPool.js` | YES (worker-pool.test.js, 17 cases) | 2 refs | GOOD |
| `src/managers/RouterManager.js` | NO | 2 refs (worker-restart, health) | **THIN** |
| `src/managers/PeerManager.js` | YES (node:test) | 2 refs | MEDIUM |
| `src/managers/CallManager.js` | YES (node:test) | — | MEDIUM |
| `src/managers/RoomManager.js` | YES | multiple | GOOD |
| `src/managers/ProducerReaper.js` | YES (producer-reaper.test.js) | 1 ref | MEDIUM |
| `src/services/qoeCollector.js` | YES (qoe-collector.test.js) | 3 refs | MEDIUM |
| `src/services/webhookDispatcher.js` | YES (webhook-dispatcher.test.js) | 9 refs | GOOD |
| `src/services/quotaEnforcer.js` | YES (quota-enforcer.test.js) | 5 refs | MEDIUM |
| `src/services/channelStore.js` | YES (channel-store.test.js) | 48 refs | GOOD |
| `src/services/signaling-proxy.js` | YES (signaling-proxy.test.js) | 2 refs | MEDIUM |
| `src/services/clusterEventStream.js` | YES (cluster-event-stream.test.js, 834 LOC) | 1 ref | GOOD |
| `src/services/streamHealthMonitor.js` | YES (stream-health-monitor.test.js) | 1 ref | MEDIUM |
| `src/services/accountLimits.js` | YES (account-limits.test.js) | — | GOOD |
| `src/middleware/cognito-auth.js` | NO (covered in sessions.test.js: 3 cases) | 1 ref | **THIN** |
| `src/middleware/rateLimit.js` | YES (rate-limit, rateLimit, redisRateLimiter) | multiple | GOOD |
| `src/middleware/rateLimitProfiles/` | YES (rateLimitProfiles.test.js) | 1 ref | MEDIUM |
| `src/taps/TapManager.js` | YES (tap-manager.test.js) | 2 refs | MEDIUM |
| `src/thumbnails/ThumbnailManager.js` | YES (thumbnail-manager.test.js) | 2 refs | MEDIUM |
| `src/recording/composeLayout.js` | YES (recording/composeLayout.test.js) | 1 ref | MEDIUM |
| `src/recording/DirectConsumerToUdp.js` | YES (DirectConsumerToUdp.test.js) | 1 ref | MEDIUM |
| `src/recording/FfmpegReadySignal.js` | YES (FfmpegReadySignal.test.js) | 1 ref | MEDIUM |
| `src/recording/integrityProbe.js` | YES (recording-integrity-probe.test.js) | 1 ref | MEDIUM |
| `src/recording/RecordingRepair.js` | YES (recording-repair.test.js) | 1 ref | MEDIUM |
| `src/recording/RtpReorderBuffer.js` | YES (RtpReorderBuffer.test.js) | 2 refs | MEDIUM |
| `src/rtmp/RtmpIngestServer.js` | YES (rtmp-ingest.test.js, 438 LOC) | 1 ref | MEDIUM |
| `src/srt/SrtIngestServer.js` | YES (srt/SrtIngestServer.test.js) | 2 refs | MEDIUM |
| `src/storage/index.js` | YES (storage-local + storage-s3-multipart) | — | GOOD |
| `src/hls/HlsMuxer.js` | NO (covered indirectly via timed-metadata) | 3 refs | **THIN** |
| `src/hls/Id3SegmentInjector.js` | YES (id3-segment-injector, hls/id3-segment-injector) | multiple | GOOD |
| `src/hls/llhlsUtils.js` | YES (hls/llhls-utils.test.js) | 1 ref | MEDIUM |
| `src/hls/TimedMetadata.js` | YES (hls/timed-metadata.test.js) | multiple | GOOD |
| `src/dvr/DvrPlaylist.js` | YES (node:test) | 2 refs | GOOD |
| `src/chat/ChatHub.js` | YES (chat-hub.test.js) | multiple | GOOD |
| `src/websocket/events/webrtcEvents.js` | YES (618 LOC) | 1 ref | MEDIUM |
| `src/websocket/events/callEvents.js` | YES | — | MEDIUM |
| `src/websocket/events/roomEvents.js` | YES | — | MEDIUM |
| `src/api/channels/index.js` (WHIP handler) | YES (whip-whep-idempotency, whip-drain-guard, etc.) | many | MEDIUM |
| `src/api/channels/whep.js` | YES (whep.test.js + patch + post-etag) | many | GOOD |
| `src/api/channels/pickoff.js` | YES (api/pickoff-unit.test.js) | 3 refs | MEDIUM |
| `src/api/rooms/createRoom.js` | NO (covered via api/rooms/rooms.test.js) | 10 refs | MEDIUM |
| `src/api/rooms/deleteRoom.js` | NO | 1 ref | **THIN** |
| `src/api/rooms/getRoomInfo.js` | NO | 1 ref | **THIN** |
| `src/api/rooms/joinRoom.js` | NO (covered via api/rooms/rooms.test.js) | 7 refs | MEDIUM |
| `src/diagnostics/transportHealthLog.js` | YES (transport-health-log.test.js) | 1 ref | MEDIUM |
| `src/diagnostics/transportReaper.js` | YES (transport-reaper.test.js) | 1 ref | MEDIUM |
| `src/exporters/CloudWatchExporter.js` | YES (node:test) | 2 refs | MEDIUM |
| `src/auth/cognito-auth.js` | NO (3 cases in sessions.test.js) | 1 ref | **THIN** |
| `src/auth/bearerAuth.js` | YES | multiple | GOOD |
| `src/auth/participantTokens.js` | YES | multiple | GOOD |
| `src/auth/playbackAuth.js` | YES (playback-auth.test.js) | 2 refs | GOOD |
| `packages/lvs-client/src/` | YES (13 test files) | — | GOOD |

---

## Coverage Gaps — Detail

### Gap 1 (CRITICAL): `TransportManager` public API — zero dedicated tests

`src/managers/TransportManager.js` exports 10 `async` methods:
`createProducerTransport`, `createConsumerTransport`, `createPipeTransport`,
`connectTransport`, `connectPipeTransport`, `createProducer`, `createConsumer`,
`createPipeProducer`, `createPipeConsumer`, `closeTransport`.

The only unit tests that touch `TransportManager` code are:
- `transport-auto-cleanup.test.js` — tests the private `_attachAutoCleanup()` function, not any public method.
- Various mock-based tests pass a fake `transportManager` object with stub methods.

No test exercises the real `TransportManager.createProducerTransport()` → mediasoup
router → WebRtcServer allocation chain. The admission cap (`MAX_TRANSPORTS_PER_POD=1000`),
the 80% warn threshold, the secondary `transportsForArn()` index, and the
`ICE_CONSENT_TIMEOUT_S` wiring are all unverified by tests. This class is on every WHIP
and WHEP hot path.

**Risk:** a port allocation collision in `_createWorker` (silent degradation to TCP-only)
or a secondary-index bug in `transportsForArn()` (breaks `fanoutSnapshot`) can slip
through undetected.

---

### Gap 2 (HIGH): `fanoutSnapshot.computePipeOrphanTargets()` — never called in any test

`src/observability/fanoutSnapshot.js` exports two functions:
- `computeFanoutSnapshot()` — tested by `test/observability/first-media-fanout.test.js` (several cases).
- `computePipeOrphanTargets()` — **zero tests**. This function drives the
  `sfu_pipe_orphan_targets` Prometheus gauge, which is the primary alerting signal for
  stuck `RoomMembership` marks (the viewer-pod cleanup path documented in
  `RUNBOOK-CONSUMER-WIRING-SKEW`).

The function iterates `meshPipeManager.pipedProducers`, collects unique ARNs with piped
producers, then checks whether local consumer transports exist for each. Edge cases
untested: concurrent restart-race mid-iteration (the function has a `try/catch` that
silently returns 0), empty-pipedProducers (should return 0 immediately), and ARNs
with piped producers but zero consumers (should count as 1 orphan).

**Risk:** a regression in `computePipeOrphanTargets()` produces a perpetually-zero gauge
that hides RoomMembership leaks from alerting.

---

### Gap 3 (HIGH): `HlsMuxer` — zero dedicated unit tests

`src/hls/HlsMuxer.js` has no dedicated test file. It is referenced by 3 test files only
as an `EventEmitter` source for `ClusterEventStream`. The actual mux loop (segment
rolling, keyframe detection, TS packet assembly, LLHLS partial segments) is never
exercised by unit tests. The LLHLS segment-roll SLI metric is tested
(`test/observability/hls-segment-roll-sli.test.js`) but against a mock that simulates
the event — not against real `HlsMuxer` output.

**Risk:** a regression in keyframe-aligned segment rolling (the root cause of the
historic "invalid first TS" playback failure) would pass the full unit suite.

---

### Gap 4 (MEDIUM): `RouterManager` — no tests for its routing-table logic

`src/managers/RouterManager.js` manages mediasoup Router objects and cross-router piping
(for multi-worker setups). It has 2 test references: once as a mock in `worker-restart`
and once in the health check. The routing-table lookup, `canConsume()` capability check,
and `createConsumer()` path that selects the owning router for a producer are untested.

---

### Gap 5 (MEDIUM): Recording crash recovery — no tests for pod-death scenario

No test exercises the partial-recording handoff scenario described in Wave 8 (Stream 8.7).
`RecordingManager` tests cover start/stop/tick but not the Redis-persisted active-session
lease refresh or the "sibling pod claims an expired lease and finalizes" path. This is
documented as Wave 8 scope but worth flagging as a current gap.

---

### Gap 6 (LOW): `cognito-auth` middleware — only 3 tests via sessions.test.js

The Cognito JWT middleware's happy path (valid token) has no test. Only the 401 case,
the dev-bypass case, and the bypass-refused-in-prod case are covered.

---

## Integration Test Gaps

### End-to-end paths with no live-cluster integration tests

| Path | Unit coverage | Integration coverage | Gap |
|---|---|---|---|
| WHIP → CRDT propagate → cross-pod WHEP → 307 → consume | Mocked (channel-router-proxy.test.js) | None | WHEP on non-owner pod actually consuming via mesh after 307 |
| Recording pod-death mid-session → sibling recovery | None | None | Stream 8.7 scope |
| RoomMembership eviction after Redis restart | None | chaos-redis-kill.js (k8s only) | No unit-level test |
| WHIP publish → HlsMuxer segment roll → LLHLS manifest validation | None | validate-llhls.sh (k8s only) | No unit-level test |
| Channel reaper triggering while recording is live | Recording tests assume reaper is off | None | Potential ordering bug |
| TranscriptionJobEnqueuer → Python consumer dequeue | Unit: enqueue side only | None | Consumer side entirely |

The existing integration tests (`test/integration/producer-state-loop.test.js`) require
a real HTTP server but no mediasoup. There is one standalone integration entry point
(`test/integration/`) with only one file. The gap between "unit tests with mocks" and
"chaos-pod-kill.js with kubectl" is wide — a mid-tier integration harness (real Express
+ real mediasoup workers + no Kubernetes) is missing for most critical state machines.

---

## Chaos Test Coverage

### Existing chaos scenarios

| Scenario | Script | What it exercises |
|---|---|---|
| Pod kill mid-stream | `scripts/chaos-pod-kill.js` | dcore F4 reclaim + AutoReclaimPolicy + LeasedKVLock takeover |
| Redis kill mid-stream | `scripts/chaos-redis-kill.js` | node-redis reconnect + LeasedKVLock re-election + RoomMembership write resumption |
| Network partition | `scripts/validate-partition.sh` | iptables isolate + majority-writable + TTR <= 15s |

### Missing chaos scenarios

| Scenario | Missing test | Production risk |
|---|---|---|
| **Slow disk during recording** | No test | FFmpeg SIGPIPE or silent segment-skip when `/tmp` fills up; recording appears to run but produces corrupted output |
| **OOM-killed mediasoup worker** | No test (worker-restart.test.js tests the event, not SIGKILL) | All transports on a worker lost simultaneously; mid-call black screen for N sessions |
| **Redis TCP half-open** (connection drops without FIN) | No test | node-redis v4 hangs on next command until socket timeout; LeasedKVLock stops refreshing; singletons stall |
| **DTLS handshake storm** (100+ simultaneous publishes) | No load test for this specific path | Worker pool at capacity + POD_AT_CAPACITY throttle path untested under realistic load |
| **meshPipeManager _scan under membership churn** | No test for concurrent peer add/remove during _scan | Late-join replay fires to a peer that already left; ensurePipe promise resolves to a closed transport |

---

## Concurrency / State Machine Coverage

The Wave 7 state-machine audit (`AUDIT-STATE-MACHINES-2026-06-13.md`) covers races in
detail. From a test perspective, the key concurrency coverage that exists:

- `MeshPipeManager.ensurePipe()` concurrent calls — covered (meshpipe-idempotency.test.js, 3 promises in flight).
- `ChannelRouter._checkClaimWindow()` concurrent claims — covered (anti-stampede-multi-pod.test.js).
- `RecordingManager` concurrent start/stop — covered (recording-manager.test.js).
- `LeasedKVLock` leader election — covered (redis-lease-store.test.js, leader-election-redis-regression.test.js).
- `WorkerPool.getNextWorker()` load-aware selection + POD_AT_CAPACITY — covered (worker-pool.test.js).

**Missing concurrency tests:**
- `TransportManager.createProducerTransport()` concurrent calls (two simultaneous WHIP
  publishes on the same pod racing for the same worker slot).
- `RoomMembership` concurrent `addViewer(arn, podId)` + `removeViewer(arn, podId)`
  (tested sequentially in RoomMembership.test.js but not with concurrent Redis writes).
- `HlsMuxer` segment-boundary race: a new subscriber arriving mid-segment vs the muxer
  rolling to the next segment simultaneously.

---

## lvs-client SDK Coverage

The SDK (`packages/lvs-client/`) has 13 unit test files covering:

| Module | Test file | Coverage |
|---|---|---|
| `client.js` | `client.test.js` | Lifecycle, autoSubscribe, connectionQualityChanged |
| `whep.js` | `whep.test.js` + `whep-ice-restart.test.js` | POST, DELETE, ICE restart ladder |
| `whip.js` | `whip.test.js` | WHIP start/stop lifecycle |
| `quality-monitor.js` | `quality-monitor.test.js` | All 4 quality tiers, tier transitions, stop() |
| `discovery.js` | `discovery.test.js` | Stage WS participant discovery |
| `participant.js` | `participant.test.js` | Participant state mutations |
| `track.js` | `track.test.js` | Track enable/disable |
| `sdp.js` | `sdp.test.js` | SDP munging |
| `emitter.js` | `emitter.test.js` | TypedEventEmitter |
| `jwt.js` | (covered via `token-refresh.test.js`) | Token refresh with expiry |

**Missing SDK tests:**
- `jwt.js` standalone — `token-refresh.test.js` exercises the refresh trigger in
  `LvsClient` but `jwt.parseExpiry()` and `jwt.isNearExpiry()` are not tested in
  isolation. A clock-skew edge case (token with `exp` in the past by less than the
  refresh window) is uncovered.
- `WhepSubscriber.stop()` during ICE restart (PATCH in-flight when caller calls
  `stop()`) — the ICE restart tests cover the happy path and PATCH failure, but not
  the concurrent `stop()` race.
- `LvsClient` reconnect after WebSocket disconnect during WHEP subscription — only
  the ICE-layer disconnect path is tested; a full WebSocket drop (Stage WS server
  restart) is not tested in the unit suite.

---

## Top-5 Integration Tests That Would Catch the Most Production Bugs

### 1. WHIP-publish → CRDT propagate → cross-pod WHEP → 307 → consume (medium effort)

What it tests: publisher on pod-A, subscriber connecting to pod-B. Verifies the
pre-WHIP middleware 307s the subscriber to pod-A, WHEP on pod-A creates a consumer,
and the subscriber receives at least one packet.

Why it catches production bugs: this is the exact path that produces "ghost participant"
(all-ended tracks) in the gateway integration. It exercises the entity-registry mesh
adapter, the CORS `exposedHeaders` constraint, and the WHEP Location header parsing
chain — all of which are currently tested only in isolation by mocked unit tests.

Effort: 1 day. Requires two real Express + mediasoup instances (no Kubernetes).
Implementation sketch: `test/integration/cross-pod-whip-whep.test.js` — spin two
`app.js` instances on separate ports, publish WHIP on pod 1, subscribe WHEP on pod 2,
assert `res.status === 307` then follow Location to pod 1 and assert `res.status === 201`
and producer receipt.

---

### 2. TransportManager full lifecycle — createProducerTransport → produce → consume → close (low effort)

What it tests: a unit test for `TransportManager`'s public API with real mediasoup
workers (or a deep stub that exercises the admission cap, secondary index, and
auto-cleanup chain).

Why it catches bugs: the `transportsForArn()` secondary index is used by
`computeFanoutSnapshot()`, which feeds the `sfu_consumer_wiring_skew` alert. A bug in
the index (wrong ARN key, off-by-one on close cleanup) silences the alert.

Effort: 0.5 day. Can use the same mock workers already in `worker-pool.test.js`.

---

### 3. `computePipeOrphanTargets()` unit coverage (low effort)

What it tests: the orphan-counting function against a stub `meshPipeManager.pipedProducers`
and `transportManager`. Cover: empty input → 0, all-with-consumers → 0, one-without-consumers → 1,
concurrent-iteration-throw → 0 (graceful).

Why it catches bugs: the `sfu_pipe_orphan_targets` gauge is the only automated signal for
stuck `RoomMembership` marks. If the function regresses to always returning 0, the
leaking RoomMembership issue becomes invisible until an operator manually inspects debug
endpoints.

Effort: 2 hours. Pure logic test, no mediasoup or Redis required.

---

### 4. WHIP DELETE (session teardown) → room participant cleanup → recording stop (medium effort)

What it tests: a publisher sends WHIP offer, then issues DELETE. Verifies the teardown
chain: transport closed → producer observer fires → room participant removed → recording
session stopped → segment uploaded.

Why it catches bugs: the current `whip-delete-release-guard.test.js` tests only the
idempotency of the DELETE guard, not the downstream cleanup chain. A regression in
`whip.js`'s `producer.observer.once('close')` handler (e.g., the handler not being
registered because of a race with a concurrent transport close) would leave a ghost
participant in the room and a hung recording session.

Effort: 1 day. Requires a real Express server with a stub mediasoup.

---

### 5. Singleton leader re-election after Redis TCP half-open (medium effort)

What it tests: `SingletonManager` with a real Redis client that stalls on commands
(simulated by a proxy that drops ACKs). Verifies that `LeasedKVLock` heartbeat
failures cause the lock to lapse and a sibling process wins the election within the
TTL window.

Why it catches bugs: the split-brain risk documented in `SINGLETON-SPLIT-BRAIN-2026-05-13.md`
was closed by migrating to `LeasedKVLock`, but the "Redis TCP half-open" scenario (where
the connection appears open but commands hang) is not in the chaos scripts or unit tests.
This is the most likely production failure mode during an AWS network event.

Effort: 1.5 days. Requires a proxy that can drop TCP ACKs (e.g., `tcpkali` or a
`net.Server` stub that accepts connections but never responds).

---

## Summary — Top-3 Coverage Holes

1. **`TransportManager` public API** — zero dedicated tests for the class that sits on
   every WHIP/WHEP hot path. The admission cap, secondary ARN index, and auto-cleanup
   chain are all unverified. Highest bang-per-test-file ratio in the codebase.

2. **`computePipeOrphanTargets()`** — the sole automated signal for stuck
   `RoomMembership` marks is never exercised by tests. A two-hour fix that eliminates a
   silent-alert-failure class.

3. **Cross-pod WHIP → WHEP integration** — the end-to-end path that produces the
   "ghost participant / all-ended tracks" bug class in production is only tested with
   mocks. The gap between `channel-router-proxy.test.js` (mocked ChannelRouter) and a
   real two-pod fan-out flow is where the most production bugs have lived.

**Single highest-value integration test to ship first:** cross-pod WHIP → WHEP
(`test/integration/cross-pod-whip-whep.test.js`). It is the only test that would catch
the entity-registry propagation race, the CORS `exposedHeaders` bug, and the WHEP
Location-header parsing chain all in one shot — the three failure classes that have
produced the most WSG-side support incidents.
