# network-policy (opt-in component)

Two NetworkPolicies for the `live-streaming` namespace. No overlay includes
this component, so applying `overlays/local` or `overlays/ec2` does not
create them until you opt in.

| Policy | Selects | Allows | Blocks |
|---|---|---|---|
| `redis-from-sfu-only` | `app=redis` | TCP 6379 from `app=sfu` pods | every other pod, in any namespace, reaching Redis |
| `sfu-cluster-port-from-sfu-only` | `app=sfu` | all UDP and all TCP except 4101 from anywhere; TCP 4101 from `app=sfu` pods | anything but an SFU pod reaching the gossip/cluster port 4101 |

Media (UDP and ICE-TCP), the HTTP API on 3001 and RTMP stay open to every
source, as today. No egress rules: outbound traffic is unchanged.

## Assumptions

- **Only the SFU uses Redis.** In these manifests only `k8s/base/sfu.yaml`
  sets `REDIS_URL`. platform-api and the gateway run outside this cluster
  namespace; `services/live-captions` and the transcription worker are not
  deployed by these manifests. If you deploy one of them into
  `live-streaming` and point it at `redis:6377`, add its pod label to the
  `from` list in `redis-from-sfu-only.yaml` first, or it loses Redis.
- **The cluster port is 4101.** It is `4100 + PORT - 3000` and the base sets
  `PORT=3001`. Change both together if `PORT` ever changes.
- `k8s/partition-test.yaml` runs in its own namespace with its own Redis and
  is not affected.

## Check before enabling

1. **Your CNI enforces NetworkPolicy.** Otherwise the objects are accepted
   and do nothing. EKS: the VPC CNI enforces them only with network policy
   support turned on (`enableNetworkPolicy: "true"` in the `vpc-cni` add-on
   configuration, VPC CNI 1.14+). The local Colima/k3s cluster enforces them
   by default (embedded kube-router).
2. **Your CNI supports `endPort`** (Kubernetes 1.25+). The SFU policy opens
   TCP as two ranges, 1-4100 and 4102-65535. A CNI that ignored `endPort`
   would open only ports 1 and 4102 and cut the HTTP API and ICE-TCP.
   Verify with step 3 below before relying on it.

## Enable

Add the component to an overlay's `kustomization.yaml`:

```yaml
components:
  - ../../components/network-policy
```

Render and review, then apply as usual:

```
kubectl kustomize k8s/overlays/ec2 | grep -A3 'kind: NetworkPolicy'
kubectl apply -k k8s/overlays/ec2
```

To roll back: `kubectl -n live-streaming delete networkpolicy
redis-from-sfu-only sfu-cluster-port-from-sfu-only` and remove the
`components` entry.

## Verify after enabling

1. SFU pods stay Ready (`kubectl -n live-streaming get pods -l app=sfu`):
   readiness includes Redis PING and cluster membership, so a policy that
   cut Redis or gossip shows up here within seconds.
2. Gossip still converges: every pod lists every other pod.
   ```
   kubectl -n live-streaming port-forward pod/sfu-0 3901:3001 &
   curl -s -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3901/api/debug/cluster-membership | jq '.members | length'
   ```
3. HTTP and media are still reachable from outside: the public URL answers
   `GET /api/health/live`, Prometheus still scrapes (`up{job="live-streaming-pods"}`
   is 1 for every pod), and a WHIP publish plus a WHEP view complete ICE
   (`sfu_whip_duration_seconds_count{outcome="success"}` rises).
4. Redis is closed to others but open to the SFU. From a throwaway pod
   this must fail (timeout):
   ```
   kubectl -n live-streaming run redis-probe --rm -i --restart=Never \
     --image=busybox:1.36 -- nc -w 3 redis 6377 </dev/null; echo "exit $?"
   ```
   and from an SFU pod (the image has no redis-cli; do not label a probe
   pod `app=sfu`, the `sfu` Service would route traffic to it) this must
   print `open`:
   ```
   kubectl -n live-streaming exec sfu-0 -- node -e \
     "require('net').connect(6377,'redis').on('connect',()=>{console.log('open');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(1)})"
   ```
5. The cluster port is closed to others. From a throwaway pod this must time out:
   ```
   kubectl -n live-streaming run gossip-probe --rm -i --restart=Never \
     --image=busybox:1.36 -- nc -w 3 sfu-0.sfu 4101 </dev/null; echo "exit $?"
   ```
