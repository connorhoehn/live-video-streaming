# k8s manifests

Two deployment targets share a common base via kustomize:

```
k8s/
  base/                  # environment-neutral
  overlays/
    local/               # Colima / Tilt (current local-dev flow)
    ec2/                 # EKS on AWS
  components/
    network-policy/      # opt-in, referenced by no overlay (see its README)
```

`Tiltfile` deploys `overlays/local`; nothing applies the old flat copies of
the base manifests any more (they were deleted). The loose files left at the
top level are applied by hand, not by any kustomization:

| File | Used by |
|---|---|
| `cert-manager.yaml` | one-time `cert-manager` namespace before installing cert-manager |
| `partition-test.yaml` | `scripts/validate-partition.sh` (own `partition-test` namespace) |
| `wcli-driver.yaml` | in-cluster wcli driver for fanout-bench / validate-* harnesses |
| `sfu-rtmp.yaml` | nothing — NodePort for RTMP ingest, kept until the RTMP decision is made |

### What base deploys

SFU StatefulSet + HPA + PodDisruptionBudget (`sfu-pdb.yaml`, at most one SFU
pod evicted at a time), Redis, coturn, Prometheus (scrapes `app=sfu` pods,
loads `prometheus-rules.yaml`), Alertmanager (`alertmanager.yaml`), Grafana
with the SFU Overview, Per-ARN QoE and SFU Routing Health dashboards
(`grafana.yaml`), and the cert-manager issuers.

Alertmanager ships with one receiver, `default`, that sends nothing: alerts
are visible at `kubectl -n live-streaming port-forward svc/alertmanager 9093`
but nobody is paged. Configure the integration at the marked spot in
`base/alertmanager.yaml` (credentials from a mounted Secret via the `*_file`
fields).

Only the SFU has a PDB. Redis, coturn, Prometheus, Grafana and Alertmanager
are single replicas, where a PDB either protects nothing or blocks every node
drain. A PDB does not make SFU removal graceful: until session hand-off on
drain lands in `src/`, any SFU pod eviction or HPA scale-down cuts that
pod's live sessions.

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
| `EXTERNAL_IP` / `EXTERNAL_IP_FILE` | coturn | unset (pod IP works on Colima) | NLB / EIP IPv4 (ec2 resolves it into a file at boot) |
| `LVS_TURN_ALLOWED_PEER_IPS` | coturn  | pod CIDR when relaying into the cluster | unset unless media is relayed to private IPs |

The SFU's `GET /api/ice-servers` reads `LVS_TURN_URL` +
`LVS_TURN_STATIC_SECRET` and mints time-bound `use-auth-secret` credentials
per browser fetch (see `src/api/ice-servers.js`). coturn validates with the
same secret. Credentials go only to a caller with a valid stage token
(`Authorization: Bearer <jwt>`, the WHIP/WHEP token), whose user is baked into
the username; a caller without one gets the TURN-free list, so the endpoint is
not an open relay. `LVS_TURN_ANONYMOUS=true` restores TURN for token-less
clients. Rotate by bumping the Secret and `kubectl rollout restart`
both `deployment/coturn` and `statefulset/sfu` (`hack/genturnsecret.sh
--rotate` does both).

coturn has no static users. The base config (`base/coturn.yaml`) uses
`use-auth-secret` only and denies relaying to 0/8, 10/8, 100.64/10, 127/8,
169.254/16, 172.16/12, 192.0.0/24, 192.168/16, 198.18/15, 240/4 and the IPv6
loopback, NAT64, unique-local and link-local ranges, so the relay cannot be
used to reach the VPC or the instance metadata service. An overlay that must
relay into the pod network lists those ranges in `LVS_TURN_ALLOWED_PEER_IPS`.

The ec2 overlay sets `LVS_TURN_ALLOWED_PEER_IPS` from the generated ConfigMap
`coturn-peer`, whose source is `k8s/overlays/ec2/coturn-peer.env`. It ships with
the placeholder `VPC_CIDR_REPLACE_ME`, and coturn exits at boot with a message
naming that file until you replace it with your VPC CIDR (for example
`10.0.0.0/16`; comma-separate several, or use `a-b` ranges). The entrypoint
converts CIDRs to coturn ranges and also refuses any entry overlapping 0/8,
127/8 or 169.254/16, because `allowed-peer-ip` would otherwise override the
base denial: loopback and the metadata service stay unreachable whatever the
value. Check the render with `kubectl kustomize k8s/overlays/ec2`.

### Secrets per environment

None of these are committed; create them in each cluster before applying an
overlay.

| Secret | Consumer | Create with |
|---|---|---|
| `turn-shared-secret` (key `secret`) | coturn (required — it refuses to start without it) + SFU | `hack/genturnsecret.sh` |
| `admin-token` (key `token`) | SFU `ADMIN_TOKEN` (required — the SFU does not start without it) + Prometheus scrape | `hack/genadmin.sh` |
| `jwt-keys` | SFU RS256 signing keys (optional; per-pod ephemeral keys otherwise) | `hack/genkeys.sh` |
| `sfu-secrets` (keys below) | SFU (`keyset-mac-secret` required; the rest optional) + Redis (`redis-password`) | `kubectl create secret`, below |

Each Secret is referenced the same way: `secretKeyRef` per env var (no
`envFrom`), `ADMIN_TOKEN` and `JWT_KEYSET_MAC_SECRET` with `optional: false`, everything else
`optional: true`. `sfu-secrets` keys and what is missing without them
(`k8s/base/sfu.yaml` wires them; the pod starts with any subset):

| Key | Env var | Without it | Needed for |
|---|---|---|---|
| `pickoff-secret` | `LVS_PICKOFF_SECRET` | inter-pod hop markers are never trusted: a proxied WHIP/WHEP that lands on a non-owner pod gets 503, and load-aware placement redirects and 307 pickoff never happen. Boot fails if `LVS_ADMISSION_PICKOFF_307=true` | **any cluster with more than one SFU pod** (ec2) |
| `keyset-mac-secret` | `JWT_KEYSET_MAC_SECRET` | **the pod does not start** (3.0.3): the image runs `NODE_ENV=production`, where the SFU refuses to boot without it. It authenticates entries in the shared signing-key set in Redis; without it anyone who can write to Redis could add a key and mint tokens. At least 32 characters | **every cluster**, local included |
| `redis-password` | `REDIS_PASSWORD` (SFU) and Redis `requirepass`, written to a config file on an in-memory volume (`k8s/base/redis.yaml`) | Redis runs without AUTH | any cluster where something other than the SFU can reach Redis (recommended everywhere). Takes effect when Redis and every SFU pod restart; Redis has no volume, so its restart empties it |
| `webhook-secret` | `LVS_WEBHOOK_SECRET` | the image runs `NODE_ENV=production`, where no webhook is sent at all | any environment that consumes webhooks (gateway, platform-api) — local too |
| `ops-token` | `OPS_TOKEN` | mutations (channel create/delete, drain, quotas, disconnects) accept `ADMIN_TOKEN` instead; the preStop drain falls back to it too | separating the ops credential from the admin one (recommended, not required) |
| `service-token` | `LVS_SERVICE_TOKEN` | `/api/sessions` answers 401 to everyone | platform-api (it must send the same value as its `VIDEO_SERVICE_TOKEN`) |
| `live-captions-secret` | `LIVE_CAPTIONS_SHARED_SECRET` | PCM taps to live-captions carry no `X-Live-Captions-Secret` and are refused | live captions; also set `LIVE_CAPTIONS_ORIGIN` (plain env, not wired here because the sidecar is not deployed by these manifests) and give the sidecar the same value |

**Upgrading to 3.0.3.** Create `keyset-mac-secret` before the rollout (pods sit in a config error without it), set `RECORDING_BUCKET_ALLOWLIST` on the SFU to every bucket that channels without their own S3 keys record to, and move any such channel's `s3.endpoint` to the SFU's `S3_ENDPOINT`. Turning the MAC on drops key-set entries published without one: without the `jwt-keys` Secret, tokens signed by the old pods stop verifying, so restart all SFU pods together and expect clients to fetch new tokens. A set `ops-token` must pass the `ADMIN_TOKEN` strength check. The CHANGELOG's 3.0.3 entry has the full list.

Create it once per cluster; add only the keys you need (an absent key
leaves the variable unset). Every SFU pod must see the same values:

```
kubectl -n live-streaming create secret generic sfu-secrets \
  --from-literal=pickoff-secret="$(openssl rand -hex 32)" \
  --from-literal=keyset-mac-secret="$(openssl rand -hex 32)" \
  --from-literal=redis-password="$(openssl rand -hex 32)" \
  --from-literal=webhook-secret="$(openssl rand -hex 32)" \
  --from-literal=ops-token="$(openssl rand -hex 32)" \
  --from-literal=service-token='<platform-api VIDEO_SERVICE_TOKEN>' \
  --from-literal=live-captions-secret='<live-captions LIVE_CAPTIONS_SHARED_SECRET>'
kubectl -n live-streaming rollout restart statefulset/sfu
```

`webhook-secret` must also be given to every webhook receiver so it can
verify `X-LVS-Signature(-V2)`. To change one key later without retyping the
others: `kubectl -n live-streaming patch secret sfu-secrets --type=merge -p
'{"stringData":{"ops-token":"<new>"}}'`, then restart the StatefulSet (env
from Secrets is read only at pod start). Do not add these keys to
`admin-token`: `hack/genadmin.sh` re-applies that Secret with only `token`
and would delete them.

No DTLS certificate is mounted: nothing in `src/` reads one, and mediasoup
generates its own per worker. The old `dtls-cert` Secret mount and
`MEDIASOUP_DTLS_*` env vars were removed; an existing `dtls-cert` Secret is
now unused and can be deleted.

## Local (Colima / Tilt)

```
hack/genadmin.sh          # once per cluster: admin-token
hack/genturnsecret.sh     # once per cluster: turn-shared-secret (coturn needs it)
tilt up
```

`sfu-secrets` is optional locally (one pod, so `pickoff-secret` does not
matter). Create it with `webhook-secret` if you test webhooks, or
`service-token` if a local platform-api calls `/api/sessions`; the
`kubectl create secret` command is under "Secrets per environment". The
local overlay also sets `LVS_MIN_OUTGOING_BITRATE=2000000`: the 2 Mbps
outgoing floor is off by default now, and local dev needs it because the
loopback-TCP port-forward collapses the bandwidth estimate.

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

0. **Node size: at least 4 vCPU / 8 GiB per SFU node** (c5.xlarge class).
   `overlays/ec2/sfu-resources-patch.yaml` requests 2 CPU + 3Gi per SFU pod
   (one core per mediasoup worker; 3Gi = 768Mi V8 heap + Node off-heap +
   two workers + ffmpeg) and the per-pod-EIP anti-affinity puts one SFU pod
   on each node. Smaller nodes leave SFU pods Pending. The HPA can scale to
   `maxReplicas` (8), so the node group must be able to reach that many
   nodes for the scale-out to actually happen.
1. An EKS cluster (or any AWS-VPC k8s) with the AWS CLI context selected.
2. `ingress-nginx` controller installed.
3. `cert-manager` installed (the `letsencrypt-prod` ClusterIssuer is created
   by `overlays/ec2/ingress.yaml` — replace `ACME_EMAIL_REPLACE_ME` with your
   address first; `scripts/apply-overlay.sh` refuses to apply until you do).
4. **One pre-allocated Elastic IP per StatefulSet ordinal the HPA can
   reach** — `maxReplicas` in `base/sfu-hpa.yaml` (8), not just the 3 initial
   replicas. A pod whose ordinal has no entry (e.g. `sfu-3` with only three
   EIPs) fails in its `bind-eip` init container. Create two ConfigMaps mapping
   pod name -> allocation ID and pod name -> public IPv4 (example shows 3):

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
   LoadBalancer hostname. Replace `SFU_HOST_REPLACE_ME` in
   `overlays/ec2/ingress.yaml` and `overlays/ec2/sfu-env-patch.yaml` with
   your real hostname, and `TURN_HOST_REPLACE_ME` in
   `overlays/ec2/sfu-env-patch.yaml` and
   `overlays/ec2/coturn-loadbalancer-patch.yaml` with the coturn load
   balancer's; `scripts/apply-overlay.sh` refuses to apply until you do.

7. Edit `overlays/ec2/coturn-loadbalancer-patch.yaml` to set `EXTERNAL_IP`
   to the public IPv4 of the coturn Service once AWS allocates the NLB.

8. Edit `overlays/ec2/sfu-rate-limit.env`: replace `VPC_CIDR_REPLACE_ME`
   with the VPC CIDR (CIDRs or plain addresses only, comma-separated;
   unlike `coturn-peer.env`, `a-b` ranges are not accepted). The overlay
   sets `RATE_LIMIT_TRUSTED_HOPS=1` (ingress-nginx is the only HTTP proxy;
   the NLB in front of it is layer 4) and `RATE_LIMIT_TRUSTED_PROXIES` from
   this file. While the placeholder is there the SFU logs
   `RATE_LIMIT_TRUSTED_PROXIES: ignoring invalid address or CIDR` and trusts
   no proxy, so every client behind the ingress shares one rate-limit
   bucket (the behaviour before these variables existed); nothing is
   over-trusted. The address ingress-nginx forwards is the client's only if
   the NLB preserves client IPs (`externalTrafficPolicy: Local` or IP
   targets on the ingress-nginx Service); otherwise it is a node address.

9. Create `sfu-secrets` with at least `pickoff-secret` (multi-pod routing)
   and `webhook-secret` ("Secrets per environment" above).

### What is exposed publicly

- `https://streaming.example.com/` — Admin UI + all `/api/*` routes
  (channels, transports, WHIP, WHEP, HLS, health, metrics).
- `turn:<coturn-nlb>:3478` — coturn (UDP + TCP).
- `<per-pod-EIP>:40000/udp` and `:40001/tcp` — mediasoup WebRtcServer. The
  SFU announces these directly so browsers bypass TURN where possible.

## Base standalone

`kubectl apply -k k8s/base` works without either overlay. In that mode coturn
runs as a plain in-cluster Deployment (no hostNetwork, no LoadBalancer) and
no ingress is created. This is mainly useful for CI and smoke testing.

## Caveats and deferred work

- `turn-shared-secret` is created per environment (`hack/genturnsecret.sh`,
  or sealed-secrets / SOPS / external-secrets in prod). coturn and the SFU
  consume the same Secret, so rotation = bump the Secret + `kubectl rollout
  restart` both `deployment/coturn` and `statefulset/sfu`.
- There is no static TURN user any more; the old fixed credential was
  removed and should be treated as burned wherever it was deployed.
- The DTLS key that used to sit in `base/dtls-cert.yaml` was committed and
  must be treated as compromised. Nothing mounts a DTLS cert today; if one
  is wired into `src/` later, generate it per environment and never commit it.
- The EC2 per-pod EIP binding assumes one SFU pod per EC2 node (enforced by
  pod anti-affinity). The node group must have at least as many nodes as
  the HPA's `maxReplicas` for a full scale-out.
- Terraform / EKS bootstrap is intentionally not included — see the
  prerequisites list above.

## Running as non-root (not yet enabled)

Today the SFU runs as root with the default capability set: the
`Dockerfile` has no `USER` and `base/sfu.yaml` has no `securityContext`.
Nothing found in the code needs root, but this has not been built or run,
so it is written down here instead of applied.

**What was checked**

- **Ports.** Every listener is above 1024: HTTP 3001, gossip TCP 4101,
  WebRtcServer 40000/40001 (+ worker index), ec2 dual-announce 40030/40040,
  per-transport RTC ports from 10000, RTMP containerPort 1935, `WEB_PORT`
  2020. No `NET_BIND_SERVICE` needed.
- **Writable paths.** Runtime writes go to `/tmp/recordings`
  (`RECORDING_DIR`, an emptyDir in base: mode 0777, fine), and to
  `/tmp/hls`, `/tmp/thumbnails`, `/tmp/taps` (in the image's `/tmp`, mode
  1777, fine). Nothing writes under `/app` at runtime with one dormant
  exception: `src/clips/ClipManager.js` creates `$(pwd)/tmp/clips` =
  `/app/tmp/clips` in its constructor, which a non-root user cannot do
  (`/app` is root-owned). Nothing constructs `ClipManager` today; if it is
  wired up, give it a `tempDir` under `/tmp` or create the directory in the
  image. `src/auth/keys.js` persists rotated keys into `/etc/jwt-keys`, a
  read-only Secret mount; that already fails (logged, best-effort) as root.
- **Read paths.** `/etc/jwt-keys` (Secret, default mode 0644), the ec2
  `/eip-addrs` ConfigMap (0644) and `/app` (root-owned, world-readable) are
  readable by any uid.
- **Binaries.** `ffmpeg`/`ffprobe` are copied from the static image (0755).
  The mediasoup worker is built by `npm ci` as root under
  `/app/node_modules/mediasoup/worker/out/Release/` and should be 0755;
  confirm (check 2 below).
- **The ec2 `bind-eip` init container** only calls IMDS and
  `aws ec2 associate-address`; it does not touch iptables. It runs the
  `amazon/aws-cli` image as root. Keep it that way by putting the security
  context on the `sfu` container, not the pod: a pod-level
  `runAsNonRoot: true` would stop that init container from starting.
- **iptables.** The image installs `iptables`, used only by
  `scripts/validate-partition.sh`, which `kubectl exec`s `iptables` into
  `sfu-0`. That needs root plus `NET_ADMIN`, which base never granted (the
  script's iptables calls already fail silently against base); only
  `k8s/partition-test.yaml` adds `NET_ADMIN`. Non-root ends that path for
  base pods; leave `partition-test.yaml` as it is.
- **Local recordings PVC.** `overlays/local` mounts the `sfu-recordings`
  PVC (local-path). Files written there by the root-run pod are root-owned
  0644, so a non-root SFU could not update `record.json`, garbage-collect
  or overwrite them. local-path volumes ignore `fsGroup`; chown once (step
  4 below).
- **preStop** (`curl` + `sleep`) and the probes need nothing extra.

**Changes to make**

1. `Dockerfile`, final stage, after the last `COPY`/`RUN` and before
   `CMD`: `USER node` (uid/gid 1000, present in `node:20-bookworm`, HOME
   `/home/node`). Optionally drop `iptables` from the `apt-get install`.
2. `base/sfu.yaml`, on the `sfu` container (not the pod spec):

   ```yaml
   securityContext:
     runAsNonRoot: true
     runAsUser: 1000
     runAsGroup: 1000
     allowPrivilegeEscalation: false
     capabilities:
       drop: ["ALL"]
     seccompProfile:
       type: RuntimeDefault
   ```

   and on the pod spec `securityContext: { fsGroup: 1000 }` (applies to the
   emptyDir and Secret volumes; harmless to the root init container).
   `readOnlyRootFilesystem: true` is a later step: it needs emptyDirs for
   `/tmp` (HLS, thumbnails, taps live there today, outside the
   `/tmp/recordings` mount) and counts against the ephemeral-storage limit
   the same way.

**Checks to run** (image built, before rolling to ec2)

1. `docker run --rm --user 1000 <image> node -e "require('mediasoup').createWorker().then(w=>{console.log('ok',w.pid);w.close()})"`
   prints `ok` (worker binary executable, no capability needed).
2. `docker run --rm --user 1000 <image> sh -c 'ls -l node_modules/mediasoup/worker/out/Release/mediasoup-worker /usr/local/bin/ffmpeg; ffmpeg -version | head -1; touch /tmp/x && echo tmp-ok'`.
3. Local cluster: the pod reaches Ready; `kubectl -n live-streaming exec
   sfu-0 -- id` shows uid 1000; a WHIP publish with recording and HLS on
   produces files under `/tmp/recordings` and `/tmp/hls`; a recording
   finalizes; deleting the pod drains cleanly (preStop log line).
4. Before the first non-root rollout on the local cluster, chown the PVC
   once, as root, e.g. a throwaway pod mounting `sfu-recordings` running
   `chown -R 1000:1000 /data` (scale `statefulset/sfu` to 0 first; the
   PVC is ReadWriteOnce).
5. ec2: `bind-eip` still completes (it stays root), and
   `/api/debug/ice-config` shows the EIP announced.
