# Raft RPC signing — observability and alerting

When `RaftRpcRouter` is configured with a `signer` (typically a `KeyManager` or `RotatingKeyManager`), every Raft RPC payload is signed on the way out and verified on the way in. This page covers the two metrics emitted by the verification path and the operational guidance around them.

## Metrics

Both are `Counter`s with a single label, `topic`, identifying the Raft RPC type (`raft.append-entries`, `raft.request-vote`, `raft.pre-vote`, `raft.install-snapshot`, `raft.client-write`, `raft.client-read`).

### `raft.rpc.signature.verified`

**What it counts:** inbound RPCs whose signature passed verification — `signer.verifyClusterPayload(payload)` returned `true`.

**Baseline expectation:** in a healthy cluster, this counter should rise roughly in proportion to inbound RPC traffic. For a 3-node cluster:
- One leader sending heartbeats at ~50 ms cadence to two followers ⇒ ~40 verified `raft.append-entries` per second per follower (~80/s cluster-wide)
- Plus per-proposal AppendEntries (one per write)
- Plus a brief surge during elections (one `request-vote` per candidate per voter)

A `verified` rate near zero on a leader-bearing follower is a strong signal that *something is preventing inbound RPCs from arriving at all* (network partition, port misconfiguration, transport down) — the verifier has no work because no RPCs are coming in. Investigate transport health before the signing path.

### `raft.rpc.signature.failures`

**What it counts:** inbound RPCs that arrived but FAILED signature verification — payload was malformed, signed by an unexpected key, or had been tampered with. Failed RPCs are silently dropped (the router does not pass them to a handler).

**Baseline expectation:** **zero**. Any sustained non-zero rate is operationally significant. The router rejects unsigned RPCs identically when a `signer` is configured, so it doubles as a "rogue / unsigned peer" detector.

## Alert thresholds

The right thresholds depend on your environment, but a sensible default starting point:

| Severity | Condition | Action |
|---|---|---|
| **Page** | `rate(raft.rpc.signature.failures{}[1m]) > 0` for **5+ minutes** AND `rate(raft.rpc.signature.verified{}[1m]) > 0` (i.e., real traffic is also flowing) | A peer is signing with a key that doesn't verify on this node, OR an off-cluster source is injecting Raft RPCs. Either is a security event. |
| **Warn** | `rate(raft.rpc.signature.failures{}[5m]) > 0` for **30+ seconds** | Probably benign (key rotation grace miss, brief misconfig), but should self-resolve. Investigate if it persists. |
| **Warn** | `rate(raft.rpc.signature.verified{leader-pod}[1m]) == 0` for **2+ minutes** | Either the leader is not receiving inbound RPCs (transport issue) or the leader has no peers. Audit transport + membership. |
| **Info** | Steady-state `verified` rate dropping >50% from baseline week-over-week | Possible undetected churn or topology change. Reconcile against deployment changes. |

For a 3-node cluster a more aggressive page threshold (`failures > 0` even for 30s) is reasonable since every false positive is also a real anomaly worth investigating.

## Common causes of non-zero `failures`

In rough order of likelihood:

1. **Key rotation outside the grace window.** A node rotated to a new keypair, but a peer cached an outbound RPC built with the previous private key, OR clocks drifted enough that the receiver considers the new key "expired" before its grace window starts. Resolution: check `RotatingKeyManager.gracePeriodMs` (default 30 s); confirm clocks are sync'd within that window via NTP.

2. **Misconfigured `signer` on one node.** A node was deployed without `Cluster.config.security.raftSigning.enabled` (or with a different keypair seed). The router still signs and verifies — but its keys don't verify against the rest of the cluster. Resolution: rolling restart with consistent config; audit the deployment manifest.

3. **Wire-format skew across versions.** A node running an older version of distributed-core may emit a payload whose canonicalization differs (e.g., field ordering in `JSON.stringify`). Verification fails on receivers running the newer version. Resolution: align library versions across the fleet.

4. **MITM injection.** Genuinely rare in a private-network Raft cluster but the metric exists to surface it. If `failures` increments on multiple receivers simultaneously and the `signedBy` PEM strings don't match any node's known public key, treat it as a security event.

5. **Legitimate unsigned RPC from a tool.** A diagnostic tool that calls `RaftRpcRouter.appendEntries(...)` directly without signing will increment `failures`. Don't do this against a production cluster — diagnostic tools that need to interact with Raft RPCs should use the signed path.

## Runbook for non-zero failures

1. **Check the receiver's logs** for `[KeyManager] Payload signature verification failed: …` — when `enableLogging` is on, the verifier logs the underlying error (e.g., `bad signature`, `key parse error`, `expired key`).
2. **Identify the offending sender** by reading the `signedBy` field on the rejected payload. The `signedBy` value is the sender's public-key PEM string. Compare against each node's `KeyManager.getPublicKey()` to identify which (if any) cluster member is the source.
3. **If `signedBy` matches no known cluster member**, investigate as a potential injection. Check transport-level logs (TLS termination, source IP) for the rejected RPCs.
4. **If `signedBy` matches a known member**, the issue is local to that member: usually a stale key, a recent rotation, or a config drift. Restart the offending node with verified config.
5. **If `failures` correlates with a `RotatingKeyManager.rotate()` event**, increase `gracePeriodMs` to cover the window between rotation and full propagation across the cluster.

## Where this sits in the metric hierarchy

The router emits these counters via the optional `metrics: MetricsRegistry` field on `RaftRpcRouterConfig`. Wiring is per-Raft-group: with multi-Raft, each group's router has its own counter instance, scoped by group via the registry's `child('raft', { group })` namespace (see `RaftNode` constructor). To aggregate across groups, sum the per-group counters; to identify a specific bad-actor group, query by `group` label.

## Related

- `KeyManager` — the default signer/verifier. Public key embedded in `signedBy` per RPC; no shared keystore required.
- `RotatingKeyManager` — supports a grace window during which both the previous and current keys verify. Use when scheduled key rotations are part of operations.
- `RaftRpcRouter.signClusterPayload` / `verifyClusterPayload` — the wire-format hooks; the router's only contact with the signer.
- Integration tests: `test/integration/cluster/raft/signed-rpc.integration.test.ts`, `test/integration/cluster/raft/signed-multi-raft.integration.test.ts` — including the per-node `KeyManager` scenarios that exercise the realistic cross-node verification path.
