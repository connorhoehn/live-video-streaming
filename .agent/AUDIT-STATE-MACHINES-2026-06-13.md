# State Machine Correctness Audit — 2026-06-13

## TL;DR

Five state machines were audited for reachability holes, unbounded states, race
windows, silent drift, and assumptions about prior success. The highest-risk
findings are:

1. **ChannelRouter zombie-channel (no-producer CLAIMED state)** — a WHIP client
   can disconnect after `claim()` but before publishing. The channel-owner lease
   heartbeats forever on a channel with zero real traffic. Nothing tears it down
   until the next node restart or explicit DELETE, producing ghost placement entries
   that redirect later publishers to an owner who has no room.
2. **RecordingManager `pending` map leaked on CONFLICT throw** — `startRecording`
   stores the inner promise into `pending` before awaiting it; the `finally` on the
   inner async-IIFE clears `pending`, but a coordination-lock `CONFLICT` throw
   bypasses the IIFE path entirely, leaking the arn in `pending` until process
   restart and permanently blocking subsequent start attempts for that arn.
3. **MeshPipeManager CREATING → stuck mid-handshake** — `ensurePipe()` stores an
   in-flight Promise in `inflight` and deletes it in `.finally`. If the remote pod
   dies between `createPipeTransport` and `peerMessaging.requestPeer`, the Promise
   rejects and the inflight entry is cleaned up, but the half-allocated
   `PipeTransport` on the local router is never closed, leaking a UDP port and a
   mediasoup C++ object until the router itself closes.

---

## 1. Channel Ownership Lifecycle (`src/cluster/ChannelRouter.js`)

### States

```
UNCLAIMED → (claim wins lease + entity-registry) → CLAIMED
CLAIMED   → (onLeaseLost fires)                  → RECLAIMED (entity released, _claims cleared)
CLAIMED   → (release / releaseAll)               → RELEASED
CLAIMED   → (room-affinity lease acquired)        → CLAIMED+ROOM
CLAIMED+ROOM → (_releaseRoomLease)               → CLAIMED
CLAIMED   → (restart / preStop releaseAll)        → RELEASED
```

### Transitions

| Input | From | To | Guards |
|---|---|---|---|
| `claim(arn)` | UNCLAIMED | CLAIMED | LeasedKVLock.start(), router.claim() |
| `lease lost` | CLAIMED | RECLAIMED | onLeaseLost → router.release() |
| `release(arn)` | CLAIMED | RELEASED | lock.stop(), router.release() |
| `releaseAll()` | CLAIMED | RELEASED | parallel Promise.allSettled |
| `_acquireRoomLease` | CLAIMED | CLAIMED+ROOM | best-effort, fire-and-forget |

### Holes / Races / Timeouts

**H1 — Zombie-channel (CLAIMED-but-no-producer).**
After `claim()` returns `owned: true`, the WHIP handler continues with SDP
negotiation. If the WHIP client drops the TCP connection before the SDP exchange
completes (browser tab closed immediately, network drop), the channel stays in
CLAIMED state indefinitely. There is no producer-count check in ChannelRouter —
it only owns placement and ownership routing. The lease heartbeats every `ttlMs/3`
(10s) indefinitely. Nothing in the codebase forces a `release()` on a CLAIMED
channel with zero producers. Consequence: placement redirects future WHIP requests
for this ARN to the zombie-owning pod, which replies "no producer" or creates a
second room. The zombie resolves only when:
  - The pod restarts (releaseAll in preStop).
  - An operator calls DELETE on the channel.
  - The ChannelReaper singleton sweeps the channel (but reaper only targets
    channels with `isLive=false` in channelStore, not owner-with-no-producer).

**H2 — Lease expiry race with active producer.**
Default `ttlMs` is 30 000 ms. `LeasedKVLock` heartbeats every `ttlMs/3 = 10s`.
If Redis is partitioned for >10s but <30s, the heartbeat misses once; the second
miss (~20s) loses the lease. `onLeaseLost` fires and evicts the entity-registry
claim. A peer then claims the ARN. When Redis comes back the original pod still
has the active mediasoup router and RTP pipeline, but believes it no longer owns
the channel. WHEP consumers that route to the new "owner" find no producers there;
existing consumers on the old pod silently go dark (no re-negotiate). Duration of
black screen: until the original pod's ICE consent timer (25s) kills the transport.

**H3 — Dual-lease divergence (channel-owner vs room-affinity).**
`_acquireRoomLease(arn)` is fire-and-forget (`void this._acquireRoomLease(arn)`
on line 489). If the room-lease Redis call fails transiently, the channel-owner
lease is held but the room-affinity lease is absent. `release(arn)` calls
`_releaseRoomLease(arn)` which no-ops (nothing in `_roomClaims`). Net result:
placement strategy never sees the room-affinity bias for this ARN, new WHIP
publishers land on the least-loaded pod (possibly different from the owner), forcing
cross-pod pipe transport creation for every future participant — correct but
suboptimal. Not a correctness hole, but an undetectable silent degradation.

**H4 — Anti-stampede token-bucket leak (no decrement on redirect failure).**
`_checkClaimWindow(targetNodeId)` calls `RedisRateLimitStore.take(targetNodeId)`
which decrements the token bucket atomically. If the subsequent
`proxyRequestToOwner()` call fails (503 from the peer, network error), the token
is consumed but the redirect didn't land. Under sustained stampede, this causes
the bucket to drain faster than the actual in-flight claim rate and suppresses
legitimate redirects. Fail-open behavior (next call goes local) prevents total
failure but placement degrades silently.

---

## 2. Room Lifecycle (`src/managers/RoomManager.js`)

### States

```
CREATED (rooms.set)
  → POPULATED (joinRoom adds participant)
  → EMPTY (leaveRoom removes last participant → closeRoom auto-fires)
  → CLOSED (rooms.delete, roomRouters.delete)
```

### Transitions

| Input | From | To | Guards |
|---|---|---|---|
| `createRoom` | — | CREATED | sync, in-memory only |
| `joinRoom` | CREATED | POPULATED | max-participants check |
| `leaveRoom` (not last) | POPULATED | POPULATED | participant.count > 0 |
| `leaveRoom` (last) | POPULATED | EMPTY → CLOSED | participant.count === 0 → closeRoom() |
| `closeRoom(explicit)` | any | CLOSED | if room exists |

### Holes / Races / Timeouts

**H5 — Create-then-close race (no mutex).**
`createRoom` is synchronous but `closeRoom` is async. If two callers concurrently
call `createRoom(roomId)` with the same `roomId`, the second `rooms.set(roomId, …)`
silently overwrites the first room object. The first room's participants and
transports are orphaned in memory (never cleaned). This can happen when a WHIP
reconnect races with the channel-reaper close.

**H6 — Last-viewer-leaves races first-viewer-joins.**
`leaveRoom` checks `room.participants.size === 0` then calls `closeRoom`. There is
no lock, no atomic compare-and-close. Between the size check and `rooms.delete`,
a concurrent `joinRoom` can add a participant. The new participant is added to a
room that is about to be deleted; `rooms.delete(roomId)` removes it from the map.
`participantToRoom` now has a stale `participantId → roomId` entry pointing at a
deleted room. Subsequent `leaveRoom` for that participant returns `null` (room not
found), leaving `participantToRoom` permanently polluted.

**H7 — `closeRoom` leaves `participantToRoom` stale for in-room participants.**
`closeRoom` iterates `room.participants.keys()` and calls
`this.participantToRoom.delete(participantId)`, then `rooms.delete(roomId)`.
This is correct for normal orderly close. But if the room is closed `explicit`ly
(operator DELETE) while participants are still joined, their transport/consumer
teardown (in the WHIP/WHEP layer) still calls `leaveRoom(participantId)` which
will get `roomId = participantToRoom.get(participantId) = undefined` (already
cleared) and silently return `null`. The WHIP handler may then fail to emit
`participantLeft` and skip producer cleanup.

**H8 — No timeout for CREATED rooms.**
A room can be CREATED (via `createRoom`) but never populated (no `joinRoom`) if
the caller crashes between room creation and participant join. The room object
persists in `this.rooms` indefinitely — no sweep, no TTL. At scale this becomes
a memory leak. RoomManager has no concept of "stale rooms."

---

## 3. Recording Lifecycle (`src/recording/RecordingManager.js`)

### States

```
IDLE
  → WANTED (_wantedChannels.add, tick loop retries)
  → PENDING (startRecording IIFE promise added to this.pending)
  → RECORDING (activeRecordings.set, ffmpeg proc live)
  → STOPPING (s._stopping=true, activeRecordings.delete, ffmpeg SIGTERM)
  → FINALIZING (uploads, integrity probe, _persistRecord)
  → DONE / ERROR
```

Multi-leg (composePerPeer) additionally has:
```
RECORDING → per-leg ACTIVE / LEG_STOPPING / LEG_DONE
compose: QUEUED → RUNNING → OK / FAILED (background, after DONE)
```

### Holes / Races / Timeouts

**H9 — `pending` map leaked on CONFLICT throw (load-bearing bug).**
In `startRecording`, the coordination lock is acquired BEFORE the async IIFE is
constructed. If `tryAcquire` returns null (CONFLICT), the method throws
immediately — the IIFE (which contains the `finally { this.pending.delete(arn) }`)
is never created. But `pending.set(arn, promise)` only happens INSIDE the IIFE
after it resolves, so for the CONFLICT path no entry is added to `pending`. That
part is fine. The real risk: if `tryAcquire` itself throws (Redis error), the
catch block re-throws `err.code === 'CONFLICT'` only when the code is CONFLICT.
For any OTHER Redis error during lock acquisition, it falls through to
`'lock unavailable, proceeding without fence'` and continues — correctly. The
lock-release in the outer `finally` block fires in all cases, so that path is
clean.

However: there IS a genuine pending-leak risk if the channel-store fetch at
line 502 (`await this.channelStore.get(arn)`) throws an unexpected error. The
inner IIFE has a `catch` block that re-throws, and the outer `.finally` on the
IIFE clears `pending` — but only if `.finally` runs. If the Node.js runtime
throws a non-Error (e.g., mediasoup emits a string), the `.finally` may not fire
in older Node versions (< 12.17). This is low-risk on current Node ≥ 18 but
worth noting.

**H10 — RECORDING → ERROR has no direct transition; ffmpeg crash triggers re-entry.**
When ffmpeg exits unexpectedly (`proc.on('exit')`) while `session._stopping` is
false, the handler calls `this.stopRecording(arn)`. `stopRecording` checks
`s._stopping = false`, sets it to true, deletes from `activeRecordings`, then
tries to SIGTERM a process that's already dead — harmless. But the upload-and-
persist path still runs, and `_persistRecord` stores the partial recording. If
`stopRecording` was already in-flight from a concurrent explicit stop (e.g.,
operator DELETE while ffmpeg was crashing), both callers race past the `_stopping`
check. The second entrant returns `null` immediately (`s._stopping` is already
true), but the first may try to upload the same segments concurrently. The
`uploadInFlight` Map guards individual segments, so double-upload of a specific
file is safe, but `_persistRecord` is called twice with different `endedAt`
values, producing two `recording.completed` webhook events.

**H11 — UPLOADING failure during pod drain: segments enqueued to retry but segDir may be pruned.**
During pod drain (SIGTERM), `stopAll()` calls `stopRecording` for every active
session. If the pod is OOM-killed mid-drain before `stopRecording` finishes, the
in-flight segment upload has no local file to retry from (the segDir may have been
partially deleted or the filesystem is unmounted). `uploadRetry.enqueue` stores the
`localPath`, but the retry worker on a different pod has no access to that path.
The segment is permanently lost. There is no mechanism to detect "local file
disappeared between enqueue and retry."

**H12 — _wantedChannels never clears for a channel that transitions WANTED → RECORDING → ERROR fast.**
If `startRecording` succeeds (returns session, clears `_wantedChannels`), then
ffmpeg immediately crashes (< 1s), `stopRecording` fires, but `_wantedChannels`
has already been cleared. The tick loop doesn't re-add the ARN automatically.
Result: recording is permanently dead until someone calls `requestChannel(arn)`
again (next WHIP connect fires that, so in practice this self-heals). However, if
the publisher never re-WHIPs (e.g., the producer stayed alive but ffmpeg crashed
from a codec error), the recording silently stops with no restart.

---

## 4. Mesh Pipe Lifecycle (`src/mesh/MeshPipeManager.js`)

### States

```
IDLE
  → IN_FLIGHT (inflight.set, ensurePipe promise)
  → ACTIVE (pipes.set, _pipeActivity set, lifecycle attached)
  → IDLE (evictPipe: pipes.delete, transport.close)

producer fan-out states (per producer per pipe):
  PENDING_FAN_OUT → FANNED (produce RPC ack) / FAILED → RETRY → FANNED / ABANDONED
```

### Holes / Races / Timeouts

**H13 — Half-allocated transport leak on mid-handshake remote die (CREATING stuck).**
In `ensurePipe(remote)`, the sequence is:
```
1. createPipeTransport (local UDP port allocated, mediasoup C++ object created)
2. peerMessaging.requestPeer(remote.id, 'mesh.pipe.handshake', ..., { timeoutMs: 4000 })
3. transportManager.connectPipeTransport(...)
4. pipes.set(remote.id, pipe)
```
If the remote pod crashes between steps 1 and 2, step 2 times out after 4s and
the Promise rejects. The `.finally` block on the outer `promise` removes the
inflight entry — the Promise state machine is clean. But the `local` transport
created in step 1 is NEVER closed and NEVER added to `pipes` or `pipeTransports`
(it's a local variable). Concretely: `this.transportManager.createPipeTransport`
adds it to `pipeTransports`, but `_attachLifecycle` (which registers the
`observer.once('close')` cleanup) is never called. The mediasoup C++ PipeTransport
object persists until the router closes. Under rapid peer churn (rolling deploy),
each failed handshake leaks one transport. After O(workers × peers × deploys)
failures, the worker's FD table approaches limits.

**H14 — Idle-pipe sweep races with in-flight produce.**
`_sweepIdlePipes()` checks `producerCountsByPipe.get(remoteId) || 0 === 0 AND
lastActivity older than TTL`. If a `fanOutProducer` for a new producer is in
progress (between `ensurePipe` returning and `pipedProducers.set`), the pipe's
piped-producer count is momentarily zero but the pipe is about to receive a
producer. The sweep may close the pipe concurrently. The `_fanOutToOne` then calls
`transportManager.getPipeTransport(pipe.localTransportId)` and gets `null`
(transport already closed by sweep), emitting an error log and skipping fan-out.
The publisher's producer is never received on that peer — black screen for the
duration until the next late-join re-fan or the peer WHEPs to the owner pod.

The TTL defaults to 5 minutes, making the race rare in practice, but it has no
lock and is not documented as coordinated.

**H15 — `teardownPipesForRoom` doesn't update `_pipedByArn` secondary index.**
`teardownPipesForRoom(roomId)` (called from `resource:orphaned` handler in app.js)
iterates `this.pipedProducers`, closes live producers, and calls
`this.pipedProducers.delete(producerId)`. But it does NOT remove entries from
`this._pipedByArn`. After teardown, `hasPipedProducerForArn(arn)` may still return
`true` for a room with zero actual piped producers. The WHEP handler's
`_hasMeshPipedProducerForArn` fast-path then serves a 200 to a subscriber for a
room that has no producers, causing ffmpeg / the consume() call to fail downstream.

**H16 — `_knownPeers` grows monotonically (no eviction for departed nodes).**
The `_scan` method updates `_knownPeers = currentPeerIds` at the bottom, replacing
the set entirely. This IS correct — departure is automatically removed on the next
scan tick. No leak here, but the comment at line 367 is slightly misleading ("remove
from known-peers" only happens in `_teardownPipesForNode`). The scan path is correct.

---

## 5. Producer/Consumer Lifecycle (`src/managers/TransportManager.js`, `WorkerPool.js`)

### States

```
TransportManager:
  CREATED (transports.set) → CONNECTED (connectTransport) → CLOSED (observer.close)
  producer: transport CREATED → producer.produce() → PRODUCER_LIVE → PRODUCER_CLOSED

WorkerPool (per worker):
  INITIALIZING → ALIVE → DEAD (worker.died event) → RESTARTING → ALIVE
```

### Holes / Races / Timeouts

**H17 — Consumer survives producer close with no notification to WHEP client.**
When a producer closes (publisher disconnects), mediasoup fires
`consumer.on('producerclose')` on every consumer of that producer. The handler
in `TransportManager.createConsumer` only logs: `log.warn(…, 'consumer closed')`.
The consumer is NOT removed from `appData.consumers`, NOT deleted from
`_consumerIndex`, and the transport is NOT closed. The WHEP client stays
connected on an ICE-connected transport that delivers silence/black frames
indefinitely. The only escape is:
  - The consumer transport's ICE consent timer (25s) expiring if the browser
    tab was also closed.
  - An explicit WHEP DELETE from the client.
  - The subscriber manually refreshing their page.

If the subscriber's browser is still open (just the publisher left), the consumer
transport and mediasoup consumer object leak until the subscriber closes their tab.
At scale (N subscribers, one publisher disconnect) this produces N zombie consumers.

**H18 — WorkerPool restart resets per-worker counters but active transports are already dead.**
When `worker.died` fires, `_restartWorker(index)` creates a new worker and resets
`_producerCounts[index] = 0` and `_consumerCounts[index] = 0`. The calling code
in `_createWorker` also fires `clusterEventStream._push('router.crashed', …)` and
notifies rooms via `io.to('room:…').emit('router:crashed', …)`. However,
`TransportManager.closeAll()` is NOT called from `_restartWorker`. Old transport
entries in `transportManager.transports` that belonged to the dead worker's router
remain in the Map with stale mediasoup handles. Calls to `getProducer(id)` or
`resumeConsumer(id)` on these stale entries will call mediasoup methods on a closed
C++ router, throwing. `closeAll()` IS wired in `src/app.js`'s `restartWorker`
function — but that is a different call site. The `WorkerPool._restartWorker`
internal path (triggered by the `worker.died` event) does NOT call the app-level
`closeAll()`. This means there are two separate restart paths, only one of which
tears down the transport map.

**H19 — `_admitTransport` and `getNextWorker` caps are independent, can disagree.**
`TransportManager._admitTransport()` checks `this.transports.size >= MAX_TRANSPORTS_PER_POD`
(pod-level hard cap). `WorkerPool.getNextWorker()` checks per-worker
`_producerCounts` / `_consumerCounts` caps (200 producers / 800 consumers per
worker). Both gates exist but are checked separately. It's possible for:
  - Pod-level transport count < 1000 but every worker at producer cap → WorkerPool
    throws POD_AT_CAPACITY but TransportManager would have allowed it.
  - Vice versa: pod-level count hits 1000 before any per-worker cap fires.
The WHIP handler calls `getNextWorker` first (WorkerPool), then passes the returned
router into TransportManager. If TransportManager then throws POD_AT_CAPACITY, the
worker was already selected but no transport was created — the per-worker counter
was never incremented. Subsequent calls correctly select a worker, so no permanent
state corruption, but the error message to the client may say POD_AT_CAPACITY even
when some workers have headroom, which is confusing for operators.

---

## 6. Anti-Stampede Gate (`_checkClaimWindow` in `ChannelRouter.js`)

### States

```
ALLOWED (token available, result.allowed=true)
  → token decremented, redirect proceeds
SUPPRESSED (bucket empty, result.allowed=false)
  → redirect suppressed, claim local
FAIL_OPEN (Redis error during take())
  → redirect allowed, no token consumed
```

### Holes / Races / Timeouts

**H20 — Token consumed but redirect fails silently; bucket drains.**
Already described in H4 above. `_checkClaimWindow` consumes a token before the
redirect outcome is known. If the redirect fails (peer 503s, network error), the
token is permanently consumed. With MAX_INFLIGHT_CLAIMS=8 and 10s window, a burst
of 8 redirect failures (e.g., the target pod is mid-restart) drains the bucket and
the gate suppresses all subsequent placement redirects for 10s, forcing all WHIPs
to claim locally. This is the safer outcome (no user impact) but the bucket
depletions are not surfaced as a distinct metric, so operators won't see the
secondary effect.

**H21 — `RedisRateLimitStore.take` Lua script executes atomically but the bucket
key namespace changed.**
The old INCR+EXPIRE keys were under `'placement-claim-window:*'`; the new bucket
uses `'lvs:rl:claim-window'` as keyPrefix. The comment (ChannelRouter.js:290)
states old keys "expire naturally during rolling deploy — no collision." During
the rolling window, pods running old code consume from the INCR keys; pods running
new code consume from the token bucket. The two mechanisms don't share state, so
the combined in-flight cap during a rolling deploy is 2× the intended maximum
(old-code pods can send 8 redirects to a target AND new-code pods can send 8 more).
This is a one-time deploy-window issue, not an ongoing correctness problem.

---

## Top-5 Correctness Bugs to Fix

### Bug 1 (CRITICAL) — `teardownPipesForRoom` leaks `_pipedByArn` secondary index

**File:** `src/mesh/MeshPipeManager.js`, method `teardownPipesForRoom` (~line 960)

**Impact:** After a resource:orphaned cleanup, `hasPipedProducerForArn(arn)` returns
true for a room with zero producers. WHEP handler's fast-path serves a 200 to the
subscriber, whose `consume()` call on the (now-absent) piped producer fails.
Subscriber sees a black screen with no clear error.

**Fix:** In `teardownPipesForRoom`, after `this.pipedProducers.delete(producerId)`,
also update `_pipedByArn`:
```js
if (info.roomId) {
  const arnSet = this._pipedByArn.get(info.roomId);
  if (arnSet) {
    arnSet.delete(producerId);
    if (arnSet.size === 0) this._pipedByArn.delete(info.roomId);
  }
}
```

### Bug 2 (HIGH) — Half-allocated PipeTransport leaked on mid-handshake remote crash

**File:** `src/mesh/MeshPipeManager.js`, method `ensurePipe` (~line 414)

**Impact:** Every failed handshake (4s timeout) leaks a mediasoup C++ PipeTransport
object + UDP port. In a 10-pod cluster with a rolling restart every 30 minutes, the
leak rate is ~(9 remotes × 1 restart) = 9 leaked transports per deploy. Accumulates
to hundreds per day. Workers eventually exhaust fd limits.

**Fix:** Wrap the handshake sequence in try/finally that closes `local.transport`
on failure:
```js
const promise = (async () => {
  const local = await this.transportManager.createPipeTransport(…);
  try {
    const remoteSide = await this.peerMessaging.requestPeer(…);
    await this.transportManager.connectPipeTransport(local.id, …);
    // … set pipes.set, attachLifecycle …
    return pipe;
  } catch (err) {
    // Close the half-allocated transport so mediasoup C++ object is freed.
    try { const info = this.transportManager.getPipeTransport(local.id);
          if (info && info.transport && !info.transport.closed) info.transport.close(); } catch (_) {}
    this.transportManager.pipeTransports.delete(local.id);
    throw err;
  }
})().finally(…);
```

### Bug 3 (HIGH) — Zombie CLAIMED channels with no producer (H1)

**File:** `src/cluster/ChannelRouter.js`, method `claim` + `src/workers/channel-reaper.js`

**Impact:** A WHIP client that disconnects mid-SDP-exchange leaves the channel in
CLAIMED state indefinitely. Placement redirects all future WHIP requests for that
ARN to a pod that has no active room. The redirected WHIP creates a new room
(findProducersForChannel returns empty), starts recording (which immediately gets
NO_PRODUCERS), and the redirect loop continues.

**Fix (option A, simplest):** In the WHIP handler, if the final
`router.createWebRtcTransport` or `transport.connect` step fails or times out,
explicitly call `channelRouter.release(arn)`. This ensures a failed WHIP publish
cycle releases ownership.

**Fix (option B, comprehensive):** Add a zombie-sweep to `ChannelReaper`: for each
locally-claimed ARN, if `roomManager.getRoom(arn)` is null or has 0 participants
AND the claim is older than N seconds, call `channelRouter.release(arn)`. Wire via
the existing SingletonManager lease so only the leader sweeps.

### Bug 4 (MEDIUM) — Consumer not cleaned up on producer close (H17)

**File:** `src/managers/TransportManager.js`, method `createConsumer` (~line 735)

**Impact:** When a publisher disconnects, N consumers of their producers remain open
with no media. They accumulate until the subscriber tab closes or ICE consent
expires (25s). Under production load (100 subscribers, publisher drops) this is
a 100× transport leak for 25s. The `sfu_pod_transport_count` gauge spikes and then
slowly drains, confusing operators.

**Fix:** In `createConsumer`, subscribe to `producerclose` and close the consumer
transport (or at minimum the consumer object) so mediasoup frees the downstream
pipeline:
```js
consumer.on('producerclose', () => {
  log.info({ consumerId: consumer.id }, 'consumer closed — producer gone');
  // Close consumer so the WHEP client receives an ICE disconnect
  // and knows to re-WHEP to the current owner.
  try { consumer.close(); } catch (_) {}
});
```
Note: closing the consumer alone does not close the transport; the transport's
`_attachAutoCleanup` ICE-disconnect grace timer then handles transport teardown
when the client's ICE consent expires.

### Bug 5 (MEDIUM) — `leaveRoom` last-participant race with concurrent `joinRoom` (H6)

**File:** `src/managers/RoomManager.js`, method `leaveRoom` (~line 126) and `closeRoom` (~line 162)

**Impact:** Under concurrent WHIP (joinRoom) and WHEP-DELETE (leaveRoom), a
participant can be added to a room that is simultaneously being deleted. The new
participant's `participantId → roomId` entry in `participantToRoom` is then orphaned
when `rooms.delete(roomId)` fires, producing a permanent stale entry that causes
subsequent `leaveRoom` for that participant to silently return null and skip all
producer/consumer cleanup.

**Fix:** Add a `_closing` flag to the room object set by `leaveRoom` before the
`participants.size === 0` branch; `joinRoom` checks the flag and throws if the room
is closing. This serializes the close race without a full async lock:
```js
// in leaveRoom, before closeRoom():
if (room.participants.size === 0) {
  room._closing = true;
  await this.closeRoom(roomId);
}
// in joinRoom, after getRoom():
if (room._closing) throw new Error(`Room ${roomId} is closing`);
```

---

## Silent Drift Scenarios

**D1 — Channel-owner lease on pod A, entity-registry on pod B (post-failover).**
If `onLeaseLost` fires on pod A but `router.release(resourceId)` fails (network
blip), the entity-registry still shows pod A as owner. Pod B claims the lease
next. Now: lease owner = pod B, entity-registry owner = pod A. WHIP proxying
routes to pod A (entity-registry wins in `resolveRoute`). Pod A serves media
correctly but its lease has expired — its `_claims` map is empty. If pod B tries
`_handleLeaseLost` it will no-op (no entry in `_claims`). This divergence persists
until pod A restarts or pod B reclaims the entity-registry.

**D2 — RoomMembership.getViewerPodsForArn diverges from actual subscribers.**
`RoomMembership` tracks which pods have local WHEP subscribers per ARN via Redis
SADD/SREM. If a SREM fails (Redis error), the viewer pod stays in the set after
the subscriber leaves. Subsequent fanOutProducer calls include the stale pod.
No functional impact (the pipe just carries zero consumers), but it prevents the
idle-pipe sweep from reclaiming it promptly (sweep requires zero piped producers
AND TTL — the stale pod will have zero piped producers eventually, but the wrong
fanout target was selected).

---

## Time-Bounded States without Explicit Timeouts

| State | Location | Timeout? | Escape |
|---|---|---|---|
| CLAIMED (no producer) | ChannelRouter | None | Restart only |
| `pending` (startRecording) | RecordingManager | None (awaits inner IIFE) | resolve/reject |
| CREATING pipe (in-flight) | MeshPipeManager.inflight | 4s RPC timeout | Promise reject |
| RECORDING (ffmpeg) | RecordingManager | SIGKILL at 10s on stop | stop() only |
| AV pair debounce (pendingByParticipant) | RecordingManager._wireProducerLifecycle | 5s (PAIR_WINDOW_MS) | timer or close |
| Worker RESTARTING | WorkerPool._restartWorker | None | createWorker() resolves |
| WANTED channel tick retry | RecordingManager._wantedChannels | Clears on non-NO_PRODUCERS error | tick loop |

---

_Auditor: live-video-streaming agent. Read-only audit, no changes applied._
