# Partition Canary

**Hub:** #836 (constitution #11)  
**Related:** DC integration Phase 2 (#793), chat fanout partition test (#287)

## Purpose

Validates split-brain resistance after distributed-core integration Phase 2
(ResourceRouter + EntityRegistry). Simulates network partitions between SFU
pods to confirm that channel ownership doesn't diverge when Raft nodes lose
connectivity.

## What it tests

1. **No stale ownership during partition**  
   When an SFU pod is partitioned from the Raft cluster, it must NOT claim
   or retain ownership of channels. Requests to the partitioned pod should
   return 503 (cluster unhealthy) or redirect to the actual owner.

2. **Graceful degradation**  
   A partitioned minority (1 of 3 nodes) cannot commit writes, so the
   ResourceRouter should fail-safe: refuse to route rather than route to
   stale data.

3. **Recovery within 10s**  
   Once the partition heals, the cluster should converge and serve requests
   normally within 10 seconds.

## How it works

The script uses `docker-compose.test.yml` to spin up 3 SFU pods + Redis:

```bash
scripts/validate-partition.sh
```

**Phases:**

1. **Create channel on sfu1**  
   POST `/api/channels` to sfu1, verify owner is sfu1.

2. **Partition sfu2**  
   Block TCP port 4000 (Raft) inside sfu2's container using iptables:
   ```bash
   docker exec lvs-partition-test-sfu2-1 iptables -I INPUT -p tcp --dport 4000 -j DROP
   docker exec lvs-partition-test-sfu2-1 iptables -I OUTPUT -p tcp --dport 4000 -j DROP
   ```
   Wait 8s for sfu2 to detect the partition.

3. **Request channel from partitioned sfu2**  
   GET `/api/channels/:arn` on sfu2. Acceptable responses:
   - **503 Service Unavailable** (cluster quorum lost)
   - **307/302 Redirect** (sfu2 still knows owner from before partition)
   - **200 OK with `ownerNodeId != "sfu2"`** (redirect or proxy)

   **FAIL if:** 200 OK with `ownerNodeId == "sfu2"` → split-brain!

4. **Heal partition**  
   Remove iptables rules from sfu2, wait up to 10s for recovery.

5. **Verify post-recovery**  
   GET `/api/channels/:arn` on sfu1, confirm channel is still accessible
   and owned by some node.

## When to run

- **Pre-merge:** When changing ResourceRouter wiring, Raft config, or
  channel ownership logic.
- **CI:** Optional in `validate-all.sh` (skipped if docker-compose unavailable).
- **On-demand:** After DC integration phase changes or Raft tuning.

## Exit codes

- **0**: Passed (no split-brain, graceful degradation, recovery OK)
- **Non-zero**: Failed (split-brain detected or cluster didn't recover)

## Prerequisites

- `docker` and `docker-compose` installed
- Ports 3001-3003, 4001-4003, 6379 available on localhost
- `curl`, `jq` in PATH

## Integration with validate-all.sh

The script is designed to be called from `scripts/validate-all.sh` as an
optional smoke test:

```bash
# In validate-all.sh:
if command -v docker-compose &>/dev/null; then
  echo "Running partition canary..."
  scripts/validate-partition.sh || FAILED=1
else
  echo "Skipping partition canary (docker-compose not available)"
fi
```

## Debugging

If the test fails:

1. **Check logs:**
   ```bash
   docker-compose -f docker-compose.test.yml -p lvs-partition-test logs sfu1 sfu2 sfu3
   ```

2. **Inspect Raft state:**
   ```bash
   curl http://localhost:3001/api/cluster/snapshot | jq
   curl http://localhost:3002/api/cluster/snapshot | jq
   ```

3. **Verify iptables rules were applied:**
   ```bash
   docker exec lvs-partition-test-sfu2-1 iptables -L INPUT -n
   ```

4. **Check Raft port connectivity:**
   ```bash
   docker exec lvs-partition-test-sfu1-1 nc -zv sfu2 4000
   ```

## Known limitations

- **Simulated partition only:** Real network partitions may behave differently
  (packet loss, latency spikes, asymmetric partitions). This test covers the
  common case of total connectivity loss between Raft nodes.

- **3-node cluster only:** The test assumes a 3-node Raft quorum. Larger
  clusters may have different failure modes.

- **Local docker-compose:** Not a full Kubernetes simulation. K8s network
  policies and CNI behaviors are not tested.

## Related tests

- **test/chat-hub-fanout.test.js** (hub#287): Unit test for Redis pub/sub
  partition recovery (different surface, similar pattern).
- **scripts/validate-chaos.sh**: Pod crash + recovery (orthogonal to partition).
- **test/cluster-kernel-smoke.test.js**: ClusterAdapter integration smoke test.

## See also

- `docs/proposals/distributed-core-integration/MIGRATION-READINESS.md` §2
  (Phase 2 ResourceRouter contract)
- `src/cluster/coordination.js` (façade wrapping ResourceRouter)
- `docker-compose.test.yml` (cluster topology)
