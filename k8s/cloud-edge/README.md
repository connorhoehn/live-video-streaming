# cloud-edge — staged edge-layer templates

These manifests describe the *edge layer* — the network path between the
public internet and the SFU pods — for cloud deployments that prefer the
Traefik + coturn-as-TURN topology. They are **not** included in any
overlay's `kustomization.yaml`; pull them in from a cloud overlay when
needed.

## What's here

| File | Purpose |
|---|---|
| `traefik-v3-install.yaml` | Self-contained Traefik v3 install (CRD bundle + RBAC + Deployment + Service). hostNetwork :80 / :443 on the node. Suitable when an ingress controller isn't already in the cluster. |
| `coturn-turn-relay-patch.yaml` | Patches the base coturn Deployment into `use-auth-secret` HMAC mode (RFC5766-style time-bounded credentials) + hostNetwork so browsers can dial the relay directly. |

## Why staged

The local Tilt overlay doesn't use these — it uses a single
`kubectl port-forward pod/sfu-0` to expose the SFU API + ICE-TCP on the
host's loopback. That's enough because the browser runs on the same
machine as the cluster.

Cloud overlays that need a real public ingress + TURN relay can include
this directory by adding to their `kustomization.yaml`:

```yaml
resources:
  - ../../cloud-edge/traefik-v3-install.yaml
patches:
  - path: ../../cloud-edge/coturn-turn-relay-patch.yaml
    target:
      kind: Deployment
      name: coturn
```

Plus an `IngressRoute` per cloud overlay that matches the production
hostname (not `local-ivs.test`).

## Env vars these manifests consume

| Env | Where | Notes |
|---|---|---|
| `LVS_TURN_URL` | SFU StatefulSet env | `turn:<host>:3478` |
| `LVS_TURN_STATIC_SECRET` | SFU + coturn env (from `turn-shared-secret` Secret) | Byte-identical on both sides |
| `LVS_TURN_REALM` | coturn env | TURN realm name (often the hostname) |
| `LVS_TURN_TTL_SECONDS` | SFU env | Credential validity, default 7200 |
| `LVS_TURN_ALLOWED_PEER_IPS` | coturn env | Comma-separated coturn ranges (`a-b`) exempt from the base `denied-peer-ip` list — the pod CIDR when relayed media must reach SFU pods by private IP |

The `turn-shared-secret` Secret is not in this directory (it used to ship a
committed dev value). Create one per environment with
`hack/genturnsecret.sh`, or from your secret manager.

`src/api/ice-servers.js`'s `buildIceServersPayload()` reads these and
returns an empty `iceServers: []` when they're absent, which is the
local-dev default.
