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

| Setup             | Announced UDP IP | Announced TCP IP | coturn       | Notes                                           |
|-------------------|------------------|------------------|--------------|-------------------------------------------------|
| Local (Colima)    | pod IP           | 127.0.0.1        | hostNetwork  | port-forward TCP 40001 to pod/sfu-0             |
| EC2 single-pod    | pod EIP          | pod EIP          | LoadBalancer | direct UDP for most clients                     |
| EC2 multi-pod     | per-pod EIP      | per-pod EIP      | LoadBalancer | one EIP per StatefulSet ordinal (IRSA required) |

## Local (Colima / Tilt)

```
tilt up
```

Or apply the kustomize overlay directly:

```
kubectl apply -k k8s/overlays/local
```

This overlay:
- Re-enables `hostNetwork: true` on the coturn Deployment and binds it on
  both `127.0.0.1` and the node host IP, matching the working local setup.
- Sets `MEDIASOUP_ANNOUNCED_IP_TCP=127.0.0.1` on the SFU StatefulSet so the
  browser's ICE-TCP candidate resolves to a reachable address once
  `kubectl port-forward pod/sfu-0 40001:40001` is running.
- Adds the traefik ingress on `local-ivs.test` with a cert-manager self-signed
  CA.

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

- coturn credentials (`REPLACED:REPLACED`) are still hardcoded. Rotate via a
  Secret overlay before any real production use.
- The `dtls-cert` Secret in `base/dtls-cert.yaml` is a committed dev cert.
  In prod, override it with a sealed/sops-encrypted Secret in the overlay.
- The EC2 per-pod EIP binding assumes one SFU pod per EC2 node (enforced by
  pod anti-affinity). The node group must have at least `replicas` nodes.
- Terraform / EKS bootstrap is intentionally not included — see the
  prerequisites list above.
