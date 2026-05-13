# Distributed-Core Flip: Field Test Findings (2026-05-12)

Trial flip of `USE_DISTRIBUTED_CORE=true` against the colima dev cluster
(3 SFU pods). Result: reverted to legacy after surfacing two distinct
defects. One fixed in this session, one filed for follow-up.

## Result summary

| Capability | Legacy mode (today) | dcore mode (this session) |
|---|---|---|
| Pod boot in target mode | ✅ | ✅ (after seed/bind fix) |
| Cluster gossip discovers peers | n/a | ✅ (after bind fix) |
| Cross-pod `/ws` fanout (Phase B activation) | per-pod only | ✅ working — `producer.added` propagated cross-pod in ~3s |
| Cross-pod media (WHIP→sfu-0, WHEP→sfu-1) | ✅ 5/5 | ❌ 0/5 — mediasoup `Channel request handler ... already exists [method:transport.produce]` |
| Singleton workers (RecordingGc, ChannelReaper) | dormant | not verified in this session |

## Defect 1 — FIXED in this session

**`ClusterAdapter` lets distributed-core's TCP transport bind to `127.0.0.1`.**

Root cause: `distributed-core/src/frontdoor/defaults.ts` sets
`DEFAULT_NODE_OPTIONS.address = '127.0.0.1'`. The docstring on
`ClusterTransportConfig.address` claims the default is `'0.0.0.0'` —
the code disagrees. ClusterAdapter never passed `address` or
`announceAddress`, so each pod's gossip TCP socket bound to localhost
only. Cross-pod gossip silently impossible.

Symptom: `kubectl exec sfu-0 -- cat /proc/net/tcp` showed a TCP listener
on `127.0.0.1:4101`. `kubectl exec sfu-0 -- wget -O- http://sfu-1.sfu:4101/`
got "Connection refused" — port not open on the pod-routable address.
`/api/nodes` from each pod showed only itself (`['sfu-0']`).

Fix: `src/services/cluster-adapter.js` now passes:
- `address: process.env.CLUSTER_LISTEN_ADDRESS || '0.0.0.0'`
- `announceAddress: process.env.CLUSTER_ANNOUNCE_ADDRESS || process.env.POD_IP || process.env.HOST`

Regression test: `test/cluster-adapter-bind.test.js` (6/6).

This fix is mode-agnostic — it stays in legacy mode harmlessly because
legacy never starts the dcore transport. Safe to ship.

## Defect 2 — FILED for follow-up

**Mesh-pipe fan-out fails in dcore mode with mediasoup duplicate-handler error.**

Root cause: unknown — speculative. When sfu-0 fans out a producer to
sfu-1 via the existing `/api/mesh/pipe/produce` POST and sfu-1's
handler calls `pipeTransport.produce({id, ...})`, mediasoup rejects with:

```
err: "Channel request handler with ID db9ed6d6-... already exists
      [method:transport.produce]"
```

This isn't a distributed-core RPC issue — `Channel request handler`
here refers to mediasoup's internal worker-channel handler tracking,
not a dcore feature. The same producer-id appears to be hitting
`pipeTransport.produce()` twice.

Hypotheses (ranked by suspicion):

1. **Coordination-membership thrash drives the mesh-pipe to re-fanout
   the same producer**. In dcore mode, `EntityRegistryMeshAdapter`
   shims redisMesh.getActiveNodes() through gossip. If the shim
   reports a peer as briefly absent then present, MeshPipeManager's
   `_scan` evicts and re-handshakes — and during the eviction, an
   in-flight fan-out's produce-retry collides with a parallel scan-
   triggered fan-out for the same producer.
2. **My commit c742590** (mesh-pipe-rebuild-without-reset) added a
   retry produce POST after re-handshake; that retry could collide
   with another fan-out path's produce POST if both run concurrently.
   Tested green in legacy mode, untested in dcore.
3. **PipeTransport.produce id-uniqueness scope changed** between
   distributed-core versions and is now per-cluster instead of
   per-transport.

What I verified:
- Cluster gossip is working (`['sfu-0', 'sfu-1', 'sfu-2']` visible on
  each pod after the bind fix).
- Pipe handshakes succeed (`pipe established` logs on both sides).
- The first fan-out attempt collides immediately. The retry doesn't
  recover.
- The same producer never reaches sfu-1's room (`roomParticipantCount: 0`
  in the WHEP-time log).
- Disabling `COORDINATION_OWNERSHIP=off` does not help — the proxy
  path isn't the cause, the produce path is.

Required follow-up work (multi-session):
- Trace `pipeTransport.produce(id)` calls — instrument MeshPipeManager
  to log every call with `producerId` and timestamp.
- Audit whether anything in dcore mode (e.g. `clusterAdapter.router`
  resource events) triggers a parallel fan-out attempt on producer
  creation.
- Consider migrating the mesh-pipe protocol away from HTTP POST to
  distributed-core's `PeerMessageDispatcher` (v0.17.1+) — single
  delivery channel, dcore handles the dedup.
- Add a chaos test: flip dcore mode, publish on sfu-0, expect ≥3
  consecutive cross-pod WHEPs to succeed.

## What got shipped from this session

- **Bind-address fix** (defect 1) — committed.
- **Regression test** for the bind-address fix — committed.
- **This document** — committed for the next session.
- **`scripts/validate-dcore-mode.sh`** stays in repo; will hit the
  defect-2 wall until that's fixed.

## What got NOT shipped

- The dcore-mode flip itself. Reverted to legacy mode at end of session.
- The kustomize overlay `k8s/overlays/dcore/` stays in repo but its
  strategic-merge patch was bypassed via `kubectl set env` (the
  overlay's StatefulSet patch hits an immutable-field error against
  the existing cluster — manifest drift between `k8s/sfu.yaml` and
  `k8s/base/sfu.yaml`, already documented in `MANIFEST-DRIFT.md`).

## Runbook update for `RUNBOOK-DCORE-FLIP.md`

Add to the "known sharp edges" section:

> **Cross-pod media path is broken in dcore mode** as of v0.17.1 +
> commit `c742590`. The pipe-transport produce call hits a mediasoup
> duplicate-handler error. Do not flip in production until
> `.agent/DCORE-FLIP-FINDINGS-2026-05-12.md` defect 2 is closed.
>
> **`COORDINATION_OWNERSHIP=on`** with arn-containing-slash routing
> via signaling-proxy is suspect — couldn't fully isolate. Test with
> `=off` first if you flip.
>
> **`SEED_NODES`** env var is required in k8s — `config.json`'s
> `localhost:4101...` only works in single-host dev. Set to
> `sfu-0.sfu:4101,sfu-1.sfu:4101,sfu-2.sfu:4101` (StatefulSet headless
> service DNS) for k8s.

---

## 2026-05-12 (later) — defect 2 deeper investigation

Re-attempted the dcore flip after fixing the bind-address bug. Surfaced
**two distinct defects** under the umbrella of "cross-pod media broken
in dcore mode":

### Defect 2a — mediasoup duplicate channel-request-handler

**Symptom**: `Channel request handler with ID <UUID> already exists
[method:transport.produce]` from sfu-0's mesh-pipe-fanout when sfu-1
returns a 500 from `/api/mesh/pipe/produce`.

**Root cause hypothesis**: distributed-core's pipe-transport handshake
(or mediasoup's internal pipe-mirroring behavior in dcore mode) leaves
producer IDs already-registered on the peer's router by the time our
manual HTTP `/api/mesh/pipe/produce` POST arrives. Our handler then
calls `pipeTransport.produce({id})` on an already-registered id.

**Mitigation shipped** (idempotency guard in `src/mesh/MeshPipeManager.js`):
- `pipedProducers.has(id)` check → settled-duplicate idempotent return.
- `_inflightProduces` Map → concurrent-duplicate idempotent return.
- Catch `/already exists.*transport\.produce/` mediasoup error → treat
  as success (producer with our id IS registered, that's the only thing
  callers need).

Tests: `test/mesh-pipe-idempotency.test.js` (5/5).

This makes `handleRemoteProduce` safe to deliver duplicates without
breaking the pipe. It's a defense-in-depth fix that benefits BOTH modes.

### Defect 2b — fan-out not firing in dcore mode

**Discovered AFTER fixing 2a**: when running cross-pod-watch in dcore
mode, sfu-0 creates the producer (correctly) but the `WHIP fan-out
triggered` log line was missing. No mesh-pipe POSTs going out. sfu-1's
room stayed empty (`roomParticipantCount: 0`).

**ROOT CAUSE FOUND AND FIXED 2026-05-12 (later same day):**

The `WHIP fan-out triggered` log line lives in `src/api/channels/whip.js:108`
— but that file is ORPHANED. The runtime WHIP handler is INLINED in
`src/api/channels/index.js:42-156` (`makeWhipHandler`), which does not
emit that log line. So the missing log was a red herring; fan-out was
actually being called.

The real bug was in `ClusterAdapter.getAliveNodes()`. It read
`info.address` and `info.port` from `MembershipEntry`, but those fields
don't exist on NodeInfo — the real fields are at `info.metadata.address`
and `info.metadata.port` (see `distributed-core/src/cluster/types.ts:13`).

Both reads resolved to `undefined`. The fallbacks:
- `host: info.address || process.env.POD_IP || 'localhost'`
- `port: info.port || parseInt(process.env.PORT) || 3001`

made every peer in the returned list resolve to:
- `host = process.env.POD_IP` — the **LOCAL** pod's IP (POD_IP is per-pod,
  not per-peer)
- `port = 3001` (accidentally correct because info.port was undefined)

So `MeshPipeManager.fanOutProducer` saw peers as living at the local
pod's own IP. The HTTP POST to `/api/mesh/pipe/handshake` went to
localhost, hit its own HTTP server, and was handled as if the peer
itself had initiated the handshake — completely scrambled.

In legacy mode this never happened because `redisMesh.getActiveNodes()`
returns peers with correct `{host, port}` populated from Redis.

**Mitigation shipped** (`src/services/cluster-adapter.js`):
- Read `info.metadata?.address` for peer host (not `info.address`).
- Use `process.env.PORT || 3001` for HTTP API port unconditionally — do
  NOT use `info.metadata.port`, which is the cluster gossip TCP port
  (4101), not addressable over HTTP.
- Peers without `metadata.address` are excluded from the result rather
  than silently leaking the local POD_IP. Local node still falls back
  to POD_IP when its own metadata is missing on early boot.

Tests: `test/cluster-adapter-getalivenodes.test.js` (6/6).

This fix unblocks Phase F (mesh-pipe → PeerMessageDispatcher migration);
fan-out in dcore mode should now traverse the legacy HTTP path
successfully, after which Phase F can be executed.

### What got shipped from this round

- `src/mesh/MeshPipeManager.js` — idempotency guard + in-flight tracking
  + mediasoup-error-catch.
- `test/mesh-pipe-idempotency.test.js` (new, 5/5) — regression guard.
- This update to findings.

---

## 2026-05-13 — live dcore flip attempt, defects 2c + 2d surfaced

Tried to actually flip the cluster to dcore mode using the validators
shipped this week. Surfaced **two new manifest-layer defects** that
prevented the overlay from applying cleanly, **plus defect 2c**
(distributed-core gossip not converging in k8s) which means dcore mode
cannot reach cross-pod fan-out in this environment even after the
manifest issues are fixed.

### Defect 2c — distributed-core gossip does not converge in k8s — **FIXED**

**Status**: FIXED 2026-05-13. distributed-core commit `52dc30a` + live
verification via `scripts/validate-dcore-gossip.sh` (12/12 pass on
3-pod k8s cluster). Regression-guarded.

**Symptom**: after a clean scale-to-0 + scale-to-3 cycle in dcore mode,
each pod's `/api/nodes` returns only itself. No member-joined events.
No level:50 errors in logs. Gossip is silently dead.

**What we verified is correct**:
- `SEED_NODES=sfu-0.sfu:4101,sfu-1.sfu:4101,sfu-2.sfu:4101` is on every
  pod's env (`printenv` confirms).
- ClusterAdapter init log reads these seeds correctly:
  `[ClusterAdapter] sfu-0 initialized (port 4101, seed: [sfu-0.sfu:4101, sfu-1.sfu:4101, sfu-2.sfu:4101])`
- Each pod has a TCP listener on `0.0.0.0:4101` (`/proc/net/tcp` confirms,
  state 0A = LISTEN).
- Pod-to-pod TCP connect to `:4101` works (verified via `curl -sv
  telnet://<peer-ip>:4101` — connects, then times out waiting for data,
  which is fine since gossip is binary).
- DNS for `sfu-1.sfu` resolves correctly to the peer pod IP.

**Where it fails**: distributed-core's gossip protocol never exchanges
membership data over those open TCP connections. There are no
gossip-related log entries beyond the initialization line. No `join`
requests, no `gossip_received`, nothing.

**Side-effect when streams are published**: MeshPipeManager sees an
empty member list from `coordination.getMembers()`, so
`fanOutProducer()` is silently a no-op. Cross-pod WHEP returns 409 "no
producers available in channel". This is what `defect 2b` was about,
but the root cause is now upstream of `getAliveNodes()` — gossip itself
never converges, so even a perfectly-correct `getAliveNodes()` returns
nothing.

**Comparison**: in legacy mode (rolled back the dcore env), the same
cross-pod test passes immediately — `isPiped:true` producer visible on
sfu-1 after a 12s publish on sfu-0.

**Root cause (found via 3 parallel research agents)**:
`ClusterManager.start()` calls `communication.joinCluster()` exactly
once at boot. Under k8s rolling startup, peers commonly take 15-60s to
bind their TCP listeners. The initial JOIN sends hit ECONNREFUSED, the
TCPAdapter retryManager exhausts ~7s of retries, and the error is
swallowed by `joinCluster()`'s catch that emits a `communication-error`
event — **which has no listeners in `Cluster.ts` or `ClusterManager.ts`**.
Silent at the application layer.

After that single failed join, the gossip timer fires every 1s but
`sendPeriodicGossip` short-circuits when `aliveMembers.length <= 1`.
The local node is never seeded into `recentUpdates` (only inbound
JOIN/GOSSIP populates it). The singleton state is terminal.

**Fix shipped** (distributed-core commit `52dc30a`):
On each gossip tick where the node is still alone, re-issue
`joinCluster()`. Once a single peer JOIN-RESPONSE lands, the node
exits singleton state and the normal gossip path takes over. See
distributed-core/src/messaging/cluster/ClusterCommunication.ts
startGossipTimer() and the new
test/unit/messaging/cluster/ClusterCommunication.coverage.unit.test.ts
"re-attempts joinCluster when alone (defect 2c)" test.

**Regression guard** (this repo):
`scripts/validate-dcore-gossip.sh` asserts every SFU pod sees every
peer in `/api/nodes` AND cross-pod producer fan-out works
(WHIP on sfu-0 → piped producer visible on sfu-1). 12/12 checks pass
in dcore mode against the live 3-pod k8s cluster.

**Secondary follow-up (not blocking)**: research agent 3 flagged a
signature-verify fragility — `KeyManager.verifyClusterPayload`
reconstructs the payload via `JSON.stringify({...originalPayload})`
after destructuring out `signature`/`signedBy`/`signedAt`. JSON
property ordering after a TCP wire round-trip may not match the order
the sender used at sign-time. With ephemeral per-pod keypairs and
self-contained verification (peer's pubkey in `signedBy`), this is
likely not load-bearing today but is a footgun. File for upstream
distributed-core attention.

### Defect 2d — k8s/base/sfu.yaml was missing podManagementPolicy

**Symptom**: `kubectl apply -k k8s/overlays/dcore/` was rejected with
`StatefulSet.apps "sfu" is invalid: spec: Forbidden: updates to
statefulset spec for fields other than 'replicas', 'ordinals',
'template', ...`. The deployed StatefulSet (created by Tilt) had
`podManagementPolicy: Parallel`; the kustomize-built manifest had no
`podManagementPolicy` field, so the apply was trying to NULL it →
immutable field violation.

**Fix shipped**: declare `podManagementPolicy: Parallel` explicitly in
`k8s/base/sfu.yaml`. Matches Tilt's deployment defaults; appropriate
for SFU since replicas are stateless and don't need OrderedReady's
sequential boot.

### Defect 2e — SEED_NODES env was missing from the dcore overlay

**Symptom**: even after defect 2d was fixed and the overlay applied,
the ClusterAdapter init log showed
`seed: [localhost:4101, localhost:4102, localhost:4103]` — i.e., each
pod tries to seed from its own loopback. This is the documented
"required for k8s" footgun from the RUNBOOK that never got wired up.

**Fix shipped**: add `SEED_NODES: sfu-0.sfu:4101,sfu-1.sfu:4101,sfu-2.sfu:4101`
to the dcore overlay's JSON Patch
(`k8s/overlays/dcore/sfu-dcore-env-patch.yaml`).

This is necessary but not sufficient — defect 2c above is the
load-bearing issue that persists even with seeds correct.

### Operational stepping-stones discovered during the flip

- The Tilt-built image tag (e.g. `live-streaming/sfu:tilt-4fdc162c37f42b5f`)
  is reset to `live-streaming/sfu` (untagged → `:latest`, missing
  locally) on every `kubectl apply -k`. Workaround: `kubectl set image
  statefulset/sfu sfu=<tilt-tag>` after each apply. Long-term fix: the
  dcore overlay should pin a specific image or kustomize should use an
  `images:` transformer.
- Mediasoup workers can land in `wrong webRtcServerId` state after
  multiple rolling restarts of the SFU StatefulSet. Workaround: full
  `kubectl rollout restart` to recreate workers cleanly.
- After a pod restarts with a new IP, distributed-core's gossip state
  retains the OLD pod's stale IP for ≥ deadTimeoutMs (default 6s). Even
  scale-to-0 + scale-up does not always cleanly re-converge — this is
  the symptom of defect 2c.
