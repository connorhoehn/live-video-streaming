# dcore overlay

Flips the SFU from `[legacy coordinator]` boot to `[distributed-core]` boot.
See `k8s/overlays/dcore/kustomization.yaml` for the patch details.

## What this changes

- Sets `USE_DISTRIBUTED_CORE=true` and `COORDINATION_OWNERSHIP=on` on the
  `sfu` StatefulSet env. `src/app.js:68` reads the flag and routes the boot
  through `initializeCluster()` (Raft + EntityRegistry + SingletonManager +
  cross-pod StreamEventsHub fan-out) instead of the legacy mesh coordinator.
- Sets `spec.suspend: true` on the `channel-reaper` CronJob. The in-process
  leader-elected `ChannelReaper` singleton in `src/cluster/singletons.js`
  takes over.

Everything else (replicas, ports, mediasoup config) is inherited from
`k8s/base/`.

## Apply

```sh
kubectl apply -k k8s/overlays/dcore/
```

## Rollback

```sh
kubectl apply -k k8s/base/
```

Note: this re-asserts the base resources but does NOT automatically unsuspend
the channel-reaper CronJob, because the CronJob is owned by the overlay
(`k8s/channel-reaper-cron.yaml` is loaded outside the kustomize tree by Tilt
and other workflows). After rollback run:

```sh
kubectl -n live-streaming patch cronjob channel-reaper -p '{"spec":{"suspend":false}}'
```

## Pre-flip checklist

- **≥3 SFU replicas** for Raft quorum. The base ships `replicas: 3`; verify
  with `kubectl -n live-streaming get sts sfu`.
- **Coordinated rollout.** Heterogeneous clusters (some pods in dcore mode,
  some in legacy) split-brain on channel ownership. Either scale to 0,
  apply, scale back up, or use a single bulk-replace. Do NOT rely on the
  default RollingUpdate strategy when flipping modes.
- **distributed-core package present in image.** It is (file: dep, see
  `package.json`), but a stale image without it would crash on boot.

## Verify

After the rollout, run:

```sh
./scripts/validate-dcore-mode.sh
```

That script asserts:
- All 3 pods logged `distributed-core cluster initialized`.
- `USE_DISTRIBUTED_CORE=true` is set on each pod's env.
- Cross-pod `producer.added` fan-out via `clusterAdapter.pubsub` works.
- Exactly one pod owns the `channel-reaper` singleton leader gauge.
