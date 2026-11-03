# k8s manifests

Two deployment targets share a common base via kustomize:

```
k8s/
  base/                  # environment-neutral
  overlays/
    local/               # Colima / Tilt (current local-dev flow)
    ec2/                 # EKS on AWS
```

The pre-kustomize flat manifests in `k8s/*.yaml` are still present and
unchanged — `Tiltfile` still references them for now. The base/overlays are
additive until the Tiltfile is migrated.

## Environment matrix

The local + EC2 paths share one networking topology: a single host-reachable
entry point for the API + UI, and coturn as a TURN relay for browser→pod
media. No browser ever dials a mediasoup pod directly; coturn relays into
the cluster network.

| Setup             | Announced UDP IP | Announced TCP IP | coturn exposure                   | Browser entry             |
|-------------------|------------------|------------------|-----------------------------------|---------------------------|
| Local (Colima)    | pod IP           | pod IP           | hostNetwork (:3478 on Colima VM)  | `https://local-ivs.test`  |
| EC2 single-pod    | pod EIP          | pod EIP          | LoadBalancer (NLB)                | `https://streaming.<dns>` |
| EC2 multi-pod     | per-pod EIP      | per-pod EIP      | LoadBalancer (NLB)                | `https://streaming.<dns>` |

### Per-environment env vars

The SFU and coturn read the same set of env vars in every environment; only
the values change. Set these via Secrets / sealed-secrets / SOPS in prod:

| Env var                  | Consumer    | Local value                     | Prod value (example)            |
|--------------------------|-------------|---------------------------------|---------------------------------|
| `LVS_TURN_URL`           | SFU         | `turn:local-ivs.test:3478`      | `turn:turn.streaming.example:3478` |
| `LVS_TURN_STATIC_SECRET` | SFU + coturn | `turn-shared-secret` Secret     | `turn-shared-secret` sealed Secret |
| `LVS_TURN_TTL_SECONDS`   | SFU         | `7200`                          | `7200`                          |
| `LVS_TURN_REALM`         | coturn      | `local-ivs.test`                | `streaming.example.com`         |
| `ICE_TRANSPORT_POLICY`   | SFU + UI    | `all` (default)                 | `relay` for strict-NAT envs     |
| `LVS_TURN_ANONYMOUS`     | SFU         | unset                           | unset (never `true` on a public relay) |
| `EXTERNAL_IP`            | coturn      | unset (pod IP works on Colima)  | NLB / EIP IPv4                  |

The SFU's `GET /api/ice-servers` reads `LVS_TURN_URL` +
`LVS_TURN_STATIC_SECRET` and mints time-bound `use-auth-secret` credentials
per browser fetch (see `src/api/ice-servers.js`). coturn validates with the
same secret. Credentials go only to a caller with a valid stage token
(`Authorization: Bearer <jwt>`, the WHIP/WHEP token), whose user is baked into
the username; a caller without one gets the TURN-free list, so the endpoint is
not an open relay. `LVS_TURN_ANONYMOUS=true` restores TURN for token-less
clients. Rotate by bumping the Secret and `kubectl rollout restart`
both `deployment/coturn` and `statefulset/sfu`.

## Local (Colima / Tilt)

```
tilt up
```

Or apply the kustomize overlay directly:

```
kubectl apply -k k8s/overlays/local
```

This overlay:
- Installs Traefik v3 as the single ingress controller, bound on
  `hostNetwork :80 / :443` so the host reaches it via Colima's port
  forwarding (no NodePort, no per-pod kubectl port-forward).
- Adds a Traefik `IngressRoute` for `local-ivs.test` → `sfu` Service, TLS
  served by the cert-manager `ca-issuer` chain in base.
- Re-enables `hostNetwork: true` on the coturn Deployment and switches it to
  `use-auth-secret` HMAC mode, sourcing the shared secret from the
  `turn-shared-secret` Secret in the overlay.
- Patches the SFU StatefulSet with `LVS_TURN_URL` +
  `LVS_TURN_STATIC_SECRET` (same Secret) so `GET /api/ice-servers` mints
  browser-facing time-bound credentials and the browser dials
  `turn:local-ivs.test:3478` instead of the mediasoup pod directly.

One-time host setup:

```
echo "127.0.0.1 local-ivs.test" | sudo tee -a /etc/hosts
```

`hack/doctor.sh` and the Tiltfile `etc-hosts-check` resource verify this.

## EC2 / EKS

```
kubectl apply -k k8s/overlays/ec2
```

Prerequisites (NOT installed by this overlay):

1. An EKS cluster (or any AWS-VPC k8s) with the AWS CLI context selected.
2. `ingress-nginx` controller installed.
3. `cert-manager` installed (the `letsencrypt-prod` ClusterIssuer is created
   by `overlays/ec2/ingress.yaml` — edit the email first).
4. **Three pre-allocated Elastic IPs** (one per StatefulSet ordinal). Create
   two ConfigMaps mapping pod name -> allocation ID and pod name -> public IPv4:

   ```
   kubectl -n live-streaming create configmap sfu-eips \
     --from-literal=sfu-0=eipalloc-aaaaaaaa \
     --from-literal=sfu-1=eipalloc-bbbbbbbb \
     --from-literal=sfu-2=eipalloc-cccccccc

   kubectl -n live-streaming create configmap sfu-eip-addrs \
     --from-literal=sfu-0=3.84.12.10 \
     --from-literal=sfu-1=3.84.12.11 \
     --from-literal=sfu-2=3.84.12.12
   ```

5. An IAM role for IRSA attached to the `sfu-eip` ServiceAccount (see
   `overlays/ec2/sfu-per-pod-eip.yaml`) allowing
   `ec2:AssociateAddress`, `ec2:DisassociateAddress`, `ec2:DescribeAddresses`.

6. A DNS record for `streaming.example.com` pointing at the ingress-nginx
   LoadBalancer hostname. Edit `overlays/ec2/ingress.yaml` with your real
   hostname.

7. Edit `overlays/ec2/coturn-loadbalancer-patch.yaml` to set `EXTERNAL_IP`
   to the public IPv4 of the coturn Service once AWS allocates the NLB.

### What is exposed publicly

- `https://streaming.example.com/` — Admin UI + all `/api/*` routes
  (channels, transports, WHIP, WHEP, HLS, health, metrics). The coordinator
  API stays cluster-internal.
- `turn:<coturn-nlb>:3478` — coturn (UDP + TCP).
- `<per-pod-EIP>:40000/udp` and `:40001/tcp` — mediasoup WebRtcServer. The
  SFU announces these directly so browsers bypass TURN where possible.

## Base standalone

`kubectl apply -k k8s/base` works without either overlay. In that mode coturn
runs as a plain in-cluster Deployment (no hostNetwork, no LoadBalancer) and
no ingress is created. This is mainly useful for CI and smoke testing.

## Caveats and deferred work

- The local overlay's `turn-shared-secret` Secret ships a committed dev
  value. Production overlays MUST replace this Secret out-of-band (sealed-
  secrets / SOPS / external-secrets operator). coturn and the SFU consume
  the same Secret, so rotation = bump the Secret + `kubectl rollout restart`
  both `deployment/coturn` and `statefulset/sfu`.
- The legacy static `REPLACED:REPLACED` mode is still supported in the base
  ConfigMap as a fallback for environments that don't yet set
  `LVS_TURN_STATIC_SECRET` (the entrypoint script picks the auth mode at
  pod-start). Remove the fallback once every overlay has migrated.
- The `dtls-cert` Secret in `base/dtls-cert.yaml` is a committed dev cert.
  In prod, override it with a sealed/sops-encrypted Secret in the overlay.
- The EC2 per-pod EIP binding assumes one SFU pod per EC2 node (enforced by
  pod anti-affinity). The node group must have at least `replicas` nodes.
- Terraform / EKS bootstrap is intentionally not included — see the
  prerequisites list above.
