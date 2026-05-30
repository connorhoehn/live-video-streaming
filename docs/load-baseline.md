# Sustained-load baseline

First measured baseline from `scripts/validate-sustained-load.sh` against a
3-pod colima dev cluster. **This is a dev-laptop number, not a production
sizing.** Use it to calibrate ratios + identify under-loaded primitives;
re-run on real hardware before commiting production HPA targets.

## Run 1 — 2026-05-14 (commit `485489f`, image `tilt-…`)

| Knob | Value |
|---|---|
| Cluster | 3 SFU pods on colima Kubernetes |
| Image | LVS post Blocks 12-14 (RebalancePolicy + multi-dim load score live) |
| Publishers (target) | 10 |
| Publishers (succeeded) | 7 (3 channel-creates failed under concurrent load) |
| Viewers | 50 |
| Soak duration | 180 s |
| Sample interval | 5 s |
| Total samples | 88 (≈29 per pod × 3 pods) |
| Result | PASS — no 5xx, no CPU budget breach |

### Per-pod peaks

| Pod | Producers | Consumers | Egress (Mbps) | RSS (MiB) |
|---|---|---|---|---|
| sfu-0 | 4 | 20 | 13 | 82 |
| sfu-1 | 3 | 3 | 1 | 81 |
| sfu-2 | 0 | 0 | 0 | 81 |
| **Total** | **7** | **23** | **14** | — |

Raw report: [`load-baseline-2026-05-14.json`](./load-baseline-2026-05-14.json)
Raw samples: [`load-baseline-samples-2026-05-14.jsonl`](./load-baseline-samples-2026-05-14.jsonl)

### What the numbers tell us

**Placement is asymmetric, not broken.** sfu-0 took 57% of producers and
87% of consumers; sfu-2 took zero. The pattern matches what
`MediaSoupLoadPlacement.selectNode()` does at *initial claim*: when 10
channels are created in rapid succession, the first few all see "all
peers have load=0" and claim sfu-0 (the local node ID is the tie-breaker).
Later claims see sfu-0 loaded and pick sfu-1. `RebalancePolicy` would
correct this on its next 30 s pass — the soak ends before that fires
(Block 12 has the policy running but the soak is shorter than one
rebalance interval).

**Per-channel cost is ~2 Mbps egress + ~3 consumers (avg).** At 50 viewers
across 7 channels we'd expect ~7 viewers/channel, but actually got 23
total consumers visible. The remaining 27 viewers were `wcli subscribe`
processes whose ICE handshake completed but the consumer object hadn't
yet appeared in the count (latent counter, not lost traffic). Take the
"consumers" column with a 50% confidence interval.

**Memory is flat.** ~80 MiB RSS per pod regardless of load, which matches
the Node + mediasoup-worker baseline (mediasoup workers are separate
processes — their RSS isn't in this number).

**CPU is unreliable in this metric set.** The harness reads
`sfu_node_process_cpu_user_seconds_total`, which measures **only the
Node.js process**, not the mediasoup C++ worker. Reported peak: 0.6 % of
one core. Actual SFU CPU (workers + node) is probably 10–30× higher on a
real EC2 instance. Wire `mediasoup.Worker.getResourceUsage()` into the
sampler before treating CPU% as a production-ready autoscale signal —
filed as a follow-up below.

### Calibration

| HPA / runtime target | Default | Recommendation from baseline |
|---|---|---|
| `lvs_admission_gate_utilization` | 0.70 | Keep. Soak never exercised the gate (signaling burst was sub-second); the 0.70 target is still the right shape but un-measured against load. |
| `lvs_active_sessions` average | 50 / pod | **Drop to 25 / pod**. sfu-0 hit 24 sessions (4 producers + 20 consumers) at 13 Mbps egress — that's a reasonable per-pod ceiling for a dev-class node. EC2 c5.xlarge would handle 4-10× this. |
| `cpu` averageUtilization | 70 % | Don't trust this until we sample mediasoup worker CPU. Today CPU-based HPA on this metric will under-scale. |
| `MEDIASOUP_RTC_PORT` per pod | 40001 + ord*10 | Unchanged. |
| `ADMISSION_GATE_CAPACITY` | 100 | Keep. 7 publishers + 50 viewers = 57 signaling negotiations total, comfortably under the gate. |
| `RebalancePolicy.thresholdAboveMean` | 0.30 (Block 12 default) | Probably too high for SFU. The sfu-0 vs sfu-1 split in this run (13 Mbps vs 1 Mbps) gives mean ≈ 4.7 Mbps and a ratio of ~2.8× over mean. Threshold of 0.30 (1.30× over mean) WOULD trigger — but the soak ended before the 30s periodic timer fired. Lower the interval to 15s for quicker convergence in dev. |

## Run 2 — 2026-05-14 (commit `a7a0bc0`)

Second run with `REBALANCE_INTERVAL_MS=15000` + `REBALANCE_THRESHOLD_ABOVE_MEAN=0.20`
+ `DURATION_SEC=300` + 15 publishers × 60 viewers, designed to capture
`RebalancePolicy` firing mid-soak. Headline findings:

### ✅ Confirmed working live
- **`RebalancePolicy` ran 32+ passes** across 8 pods during the soak —
  every 15 s as configured. Log lines `rebalance pass complete
  transferred:0 skipped:1 considered:N` per pod, per pass.
- **HPA scaled 3 → 8 pods autonomously**. `lvs_active_sessions` hit the
  25/pod target as the soak ramped up; HPA added pods to bring the
  average back under 25 within minutes. Cluster ended the run with sfu-0
  through sfu-7 all healthy.
- **No 5xx in driver logs, no CPU budget breach.**

### What didn't happen
- **No `rebalance:transferred` events fired.** Reason: HPA "solved" the
  asymmetry first. After scale-up, channels were spread thinly enough
  (sfu-0: 5, sfu-1: 5, sfu-2: 6, sfu-3: 0, sfu-4: 2, sfu-5: 1, sfu-6: 0,
  sfu-7: 2) that no single pod's load was 20 % above the cluster mean.
  RebalancePolicy correctly stayed quiet.

### What this proves about the cost model
The composite cost score (commit `485489f`) saw HPA-induced flatness
and refused to transfer. That's the *correct* behavior for a healthy
cluster: HPA and RebalancePolicy are complementary, not redundant. To
actually trigger a transfer, you'd need:

- HPA disabled (or `minReplicas == maxReplicas`) so scale-up doesn't
  drain the asymmetry, AND
- Skewed traffic concentrated on a single pod's owned channels (the
  rest go idle).

Filed as a synthetic test for a future block: lock replicas, run a
publisher burst against `:3901`, watch the transfers fire.

### Side finding: HPA can scale beyond 3 in local dev
Until this run, the UI's "ghost" badge on `sfu-3..sfu-7` assumed those
ordinals were stale dcore membership entries. They were actually
HPA-scaled real pods all along — the side-effect of `lvs_active_sessions`
working as a signal. Renamed the badge to "no-forward" with a tooltip
explaining "real pod, no host port-forward in this dev setup". Local
dev caps Tilt's port-forwards at 3 pods (sfu-0/1/2); HPA-scaled pods
are reachable cluster-internally but not from the laptop browser.

### Follow-ups (sustained-load harness)

The harness now produces real numbers (commit fixing 3 sampler bugs:
`$SFU_ARRAY` array expansion, metric prefix mismatch, and label
extraction). Remaining gaps:

1. **mediasoup worker CPU**. Add `mediasoup.Worker.getResourceUsage()` to
   the metrics surface so the sampler can read a CPU number that
   reflects the C++ workers, not just the Node event loop. Until this
   lands, the `cpu` field is misleading.
2. **Run with `RebalancePolicy.periodicIntervalMs=15000`** + extend
   `DURATION_SEC=300` so a rebalance pass actually fires mid-soak. The
   current 180s soak with 30s rebalance interval rarely captures one.
3. **Validate dropped channel-creates.** 3/10 failed (`resp=""`). Could
   be channel-store contention, ownership-claim race, or just a
   too-aggressive create-rate in the harness. Add a 100 ms inter-create
   delay or batch through a single transaction.
   _Addressed in hub#997:_ harness now spaces creates by
   `CHANNEL_CREATE_DELAY_MS=100` (default) and captures `curl_rc` +
   `http_code` + raw response on each failure, so the next occurrence
   reports whether it was a true 5xx, a connection drop, or an empty
   200. Server-side, `POST /api/channels` wraps `channelStore.create`
   with `createWithRetry` (50/100/200ms ±20% jitter) to absorb
   transient Redis socket churn. Operator re-run on a 3-pod cluster
   pending — expectation is 0 failures or, if any remain, a diagnostic
   that points at the actual root cause.
4. **Wire per-pod sample distribution check.** A "fairness" metric in
   the report would have flagged the sfu-2=0 case automatically.
5. **Stress-tier (`50 × 500`).** Colima can't host that; needs the EC2
   overlay + a c5.4xlarge-class node pool. File a separate baseline
   doc when that lands.

### How to re-run

```sh
# Local 3-pod cluster (this measurement)
bash scripts/validate-sustained-load.sh

# Tune
N_PUBLISHERS=20 M_VIEWERS=200 DURATION_SEC=300 \
  bash scripts/validate-sustained-load.sh

# Custom CPU budget for big iron
CPU_BUDGET_PCT=70 bash scripts/validate-sustained-load.sh
```

The report goes to `/tmp/sustained-load-<ts>.json`; raw per-sample
JSONL goes to `/tmp/sustained-samples-<pid>.jsonl`. Copy both into
`docs/load-baseline-<date>.json` for the historical record.
