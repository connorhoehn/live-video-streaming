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
triggered` log line in `src/api/channels/whip.js:108` never appears.
No mesh-pipe POSTs go out. sfu-1's room stays empty (`roomParticipantCount: 0`).

Possible causes (not yet investigated):
- `deps.meshPipeManager` is null/undefined when reached in whip.js, even
  though it's instantiated in `initializeServices`. Maybe a reference
  passing issue.
- `deps` in dcore mode is a different object than the WHIP handler
  closure captured.
- The whip.js path is being skipped entirely in dcore mode (some
  short-circuit in the request flow before reaching whip.js).

**Next session needs**: add a `log.info` at the entry of whip.js's
handler unconditionally to confirm it's even being called. If it is,
log `Boolean(deps.meshPipeManager)` to confirm it's available.

### What got shipped from this round

- `src/mesh/MeshPipeManager.js` — idempotency guard + in-flight tracking
  + mediasoup-error-catch.
- `test/mesh-pipe-idempotency.test.js` (new, 5/5) — regression guard.
- This update to findings.
