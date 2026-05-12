# Runbook: Flipping `USE_DISTRIBUTED_CORE=true`

This runbook covers the production flip from **legacy coordinator
mode** (today's default) to **distributed-core mode**. The flag is
read once at boot in `src/app.js:67`; flipping it activates dormant
code paths (leader-elected singletons, Raft-backed channel ownership,
cross-pod stream-events fan-out, pipe-pull handler).

See `.agent/CONSTITUTION.md` Activation matrix for the full diff of
what becomes live.

---

## Prerequisites

1. **Minimum 3 SFU pods running.** distributed-core uses Raft for
   leader election; quorum requires ≥3 voters. With 2 pods you risk
   losing quorum on any single pod-kill.

2. **Suspend the external `channel-reaper` CronJob.** In dcore mode
   the in-process leader-elected `ChannelReaper` singleton (started
   by `SingletonManager` in `src/cluster/singletons.js:123`) takes
   over ghost-channel cleanup. Running both in parallel causes
   dual-reap races where the CronJob and the in-process reaper fight
   over the same `channel:owner:<arn>` keys.

   ```
   kubectl -n live-streaming patch cronjob channel-reaper \
     -p '{"spec":{"suspend":true}}'
   ```

   Confirm: `kubectl -n live-streaming get cronjob channel-reaper`
   shows `SUSPEND=True`.

3. **Run `scripts/validate-all.sh` green in legacy first.** The flip
   should be the *only* variable changing — don't try to also debug a
   broken baseline. If validate-all is red, fix that first.

4. **Confirm `distributed-core` package resolves.** The dcore code
   path requires `../distributed-core` to be installed and current
   (see `package.json` `file:../distributed-core` pin). Pods should
   already have it; `kubectl exec sfu-0 -- node -e "require('distributed-core')"`
   must succeed without error.

5. **Redis reachable from all SFU pods.** dcore mode still uses Redis
   for channel state and pub/sub fan-out; the addition is Raft state
   over the cluster transport on `clusterPort` (4101-4103 by
   convention). Verify `REDIS_URL` is correct in the rolled config.

---

## Activation

1. **Apply the `k8s/overlays/dcore/` overlay.** A parallel agent is
   creating this overlay; it kustomize-patches the SFU StatefulSet
   with `USE_DISTRIBUTED_CORE=true` and exposes the `clusterPort`
   range. Reference path:

   ```
   k8s/overlays/dcore/kustomization.yaml
   k8s/overlays/dcore/sfu-dcore-patch.yaml
   ```

   Apply with:
   ```
   kubectl apply -k k8s/overlays/dcore/
   ```

   (Reminder: per `.agent/CONSTITUTION.md` Hard Rule #1, agents do
   NOT run `kubectl apply` themselves — this is an operator step.)

2. **Roll the SFU StatefulSet.** Rolling pod-by-pod lets you watch
   each pod join the Raft cluster before the next one cycles.

   ```
   kubectl -n live-streaming rollout restart statefulset/sfu
   kubectl -n live-streaming rollout status statefulset/sfu --timeout=5m
   ```

---

## Verification

1. **Boot log confirms mode flip.** Each pod should print:

   ```
   Initializing application <nodeId> [distributed-core]...
   ...
   distributed-core cluster initialized
   ```

   Check with:
   ```
   kubectl -n live-streaming logs sfu-0 | grep 'distributed-core cluster initialized'
   ```

   All 3 pods should match.

2. **Run the dcore validation script.** A parallel agent is creating
   `scripts/validate-dcore-mode.sh` — it hits `/api/visualization`,
   confirms Raft state, and verifies singleton leadership is held by
   exactly one pod.

   ```
   bash scripts/validate-dcore-mode.sh
   ```

3. **Raft state visible in admin UI.** `curl /api/visualization` (or
   browse the admin dashboard cluster tab) should show:
   - 3 members in the cluster snapshot
   - One pod owns `singleton:recording-gc` lease
   - One pod owns `singleton:channel-reaper` lease
   - Channel ownership table populated for any live ARNs

4. **Singleton metrics gauge.** Prometheus should now expose
   `lvs_singleton_leader{group="recording-gc"} 1` on exactly one pod
   and `0` on the others. Same for `group="channel-reaper"`.

---

## Rollback

1. **Revert the overlay.** Re-apply the base manifests (drop the
   `dcore` overlay):

   ```
   kubectl apply -k k8s/base/
   ```

   This removes `USE_DISTRIBUTED_CORE` from the env.

2. **Roll the StatefulSet.** Same command as activation.

3. **Re-enable the CronJob.**
   ```
   kubectl -n live-streaming patch cronjob channel-reaper \
     -p '{"spec":{"suspend":false}}'
   ```

State is preserved across the flip: channel info lives in Redis
(shared by both modes); Raft state is ephemeral (rebuilt on next
flip-back). WHIP/WHEP sessions in flight at the moment of the roll
will reconnect via the shim's standard reconnect path (hub#274).

---

## Observable deltas (legacy → dcore)

| Signal | Legacy | dcore | Why |
|---|---|---|---|
| Cross-pod `/ws` event propagation | ~3s (mesh-pipe poll) | <100ms | dcore fans out via `clusterAdapter.pubsub`; legacy waits for a mesh pipe operation to surface the producer |
| Pod-kill → channel TTR | ~12s | ~5s | dcore uses Raft `resource:orphaned` + `AutoReclaimPolicy`; legacy waits for the 3s active-nodes scan + reset broadcast |
| Ghost-channel reap latency | up to 10 min | <1 min | dcore: leader-elected loop runs every 30s; legacy: CronJob runs every 5 min |
| Recording GC | not running | runs on leader pod | `RecordingGc.start()` is only called from `SingletonManager.start()`, which is only called in dcore mode (`src/app.js:558`) |

---

## Known sharp edges

- **In-flight mediasoup transports do not transfer on reclaim.** When
  AutoReclaimPolicy moves a channel's ownership to a surviving pod,
  ownership and routing flip, but existing producer/consumer
  transports on the dead pod are gone. Clients reconnect.
- **First flip may take ~15s longer to boot.** Raft initial election
  + leader bootstrap adds latency on the very first cluster
  formation; subsequent rolls are fast.
- **Do not flip while a load test is running.** The pod roll will
  disrupt the test; results will be unreliable. Drain load first.
