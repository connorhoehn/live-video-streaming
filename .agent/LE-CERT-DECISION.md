# LE Cert Decision — sfu-dev EKS cluster
> Decision doc for task #78. Operator sign-off required before applying.
> Status: OPERATOR-BLOCKED (domain name + DNS record need to exist first).

---

## TL;DR — proposed values (copy-paste into kustomize patch)

```yaml
# k8s/overlays/ec2/ingress.yaml — replace these two fields:
email: connorhoehn@gmail.com          # ACME registration
# host / tls.hosts:
- sfu-dev.connorhoehn.com             # proposed domain (operator must confirm)
```

DNS action required before applying:
```
# Route53 hosted zone: connorhoehn.com (Z1TFN6O2PE65I4)
# Create CNAME record:
sfu-dev.connorhoehn.com  →  k8s-ingressn-ingressn-e18acc1667-be964f808dfd17a2.elb.us-east-1.amazonaws.com
```

Issuer: **ClusterIssuer** (keep as-is; the codebase already uses it).
Challenge: **HTTP-01 via ingress-nginx** (keep as-is; see rationale below).

---

## Current state

### What's deployed vs what's placeholder

| Field | Deployed value | Status |
|---|---|---|
| ClusterIssuer email | `admin@example.com` | **BROKEN** — LE rejects `example.com` domain |
| ClusterIssuer Ready | `False` | Failing since first deploy (~7h44m ago) |
| Certificate `streaming-tls` | `streaming.example.com` | **BROKEN** — placeholder hostname |
| Certificate Ready | `False` | Blocked on issuer failure |
| Ingress host | `streaming.example.com` | Placeholder, NLB is live but TLS is dead |
| NLB address | `k8s-ingressn-ingressn-e18acc1667-be964f808dfd17a2.elb.us-east-1.amazonaws.com` | Live |

### Cluster error chain

1. ClusterIssuer `letsencrypt-prod` fails to register with ACME:
   ```
   Failed to register ACME account: 400 urn:ietf:params:acme:error:invalidContact:
   Error validating contact(s) :: contact email has forbidden domain "example.com"
   ```
2. Certificate `streaming-tls` for `streaming.example.com` sits in `Issuing`
   state (`DoesNotExist` reason) — cert-manager submitted the CSR but the
   issuer is not Ready so no ACME order can progress.
3. CertificateRequest `streaming-tls-1` is Approved but stuck `Pending`:
   `Referenced issuer does not have a Ready status condition`.
4. The `streaming-tls` Secret therefore does not exist; nginx is serving
   **invalid/self-signed TLS** (or 502/404) on port 443 for any request
   hitting the NLB at `streaming.example.com`.

**The self-signed `local-ivs-ca` cert is healthy** (selfsigned-bootstrap
issuer; not LE). That's only used for internal cluster trust, not public TLS.

---

## Decision 1 — Domain name

### Finding

No `sfu-dev.*` or `sfu.*` or `streaming.*` CNAME/A records exist in Route53
hosted zone `connorhoehn.com` (Z1TFN6O2PE65I4). The NLB address is:

```
k8s-ingressn-ingressn-e18acc1667-be964f808dfd17a2.elb.us-east-1.amazonaws.com
```

The existing `dev.connorhoehn.com` A record points somewhere else (unrelated).

### Proposal

**`sfu-dev.connorhoehn.com`** — matches the EKS cluster name (`sfu-dev`),
lives in the already-managed `connorhoehn.com` zone, and is consistent with
the `sfu-dev` prefix used throughout the overlay config.

If you want a more neutral name for the long-run production path, alternatives:
- `streaming.connorhoehn.com` (matches the existing ingress name `public-ivs`)
- `lvs.connorhoehn.com` (aligns with the internal `lvs-sfu` ECR image name)

**This decision is operator-blocked.** The agent cannot create Route53 records.
You must create the DNS CNAME before LE HTTP-01 can succeed.

---

## Decision 2 — Email for ACME registration

**Use `connorhoehn@gmail.com`.**

LE uses this address only for expiry warnings and critical account notices —
it is not surfaced publicly. A no-reply alias would work too but adds
indirection with no benefit for a solo project. `connorhoehn@gmail.com` is
the operator's actual address and the correct choice here.

---

## Decision 3 — Issuer type: ClusterIssuer vs Issuer

**Keep ClusterIssuer** (no change needed).

The ingress.yaml already uses:
```yaml
cert-manager.io/cluster-issuer: letsencrypt-prod   # annotation on Ingress
issuerRef:
  kind: ClusterIssuer                               # on the Certificate
```

A namespace-scoped `Issuer` would require changing both the annotation and the
auto-generated Certificate's `issuerRef`. There is only one namespace
(`live-streaming`) using certs today so there is no isolation benefit. Keep
ClusterIssuer.

---

## Decision 4 — ACME challenge method: HTTP-01 vs DNS-01

**Keep HTTP-01** (no change needed).

Rationale:

- The ingress-nginx controller is already deployed and has a live NLB address.
  HTTP-01 solvers work by creating a temporary `/.well-known/acme-challenge/`
  Ingress rule — ingress-nginx handles this automatically without any extra
  IAM permissions.
- DNS-01 (via Route53) would require an IAM role with `route53:ChangeResourceRecordSets`
  permission on the cluster IRSA. That's extra setup with no benefit here
  since the NLB is publicly reachable.
- The coturn LoadBalancer NLB (`k8s-livestre-coturn-f60c528c48-*`) is a
  separate TURN service (UDP/TCP 3478, TLS 5349) — it is not the HTTP ingress
  path. HTTP-01 validation goes through the ingress-nginx NLB on port 80, not
  coturn. No conflict.
- SFU pods have public EIPs for media (RTP/SRTP), not for HTTP/TLS. All
  browser HTTPS flows enter via ingress-nginx NLB. HTTP-01 is correct.

DNS-01 would only be needed if the HTTP port were blocked or if wildcard certs
were required. Neither applies here.

---

## Proposed kustomize patch (ready to apply after DNS record exists)

```yaml
# Full replacement for k8s/overlays/ec2/ingress.yaml
# Prerequisites: DNS CNAME sfu-dev.connorhoehn.com → <nlb-address> must exist.
---
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-prod
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: connorhoehn@gmail.com             # <-- fix: real email
    privateKeySecretRef:
      name: letsencrypt-prod-account-key
    solvers:
      - http01:
          ingress:
            class: nginx
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public-ivs
  namespace: live-streaming
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
    nginx.ingress.kubernetes.io/proxy-body-size: "0"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
spec:
  ingressClassName: nginx
  tls:
    - hosts:
        - sfu-dev.connorhoehn.com            # <-- fix: real hostname
      secretName: streaming-tls
  rules:
    - host: sfu-dev.connorhoehn.com          # <-- fix: real hostname
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: sfu
                port:
                  number: 3001
```

After applying, also set `LVS_BROWSER_URL` in `sfu-env-patch.yaml`:
```yaml
- name: LVS_BROWSER_URL
  value: "https://sfu-dev.connorhoehn.com"
```

---

## Current risk register

| Risk | Severity | Notes |
|---|---|---|
| Public HTTPS is broken right now | HIGH | TLS cert missing; any browser hitting the NLB gets a TLS error. TURN/ICE (UDP) still works via pod EIPs — media plane is unaffected. Admin UI and `/api` over HTTPS are inaccessible externally. |
| `streaming.example.com` will never resolve | HIGH | Even after issuer fix, LE HTTP-01 challenge for `streaming.example.com` will fail — example.com is not in Route53. Domain must change first. |
| LE rate limit exposure | LOW | The failed CertificateRequest has been attempting for ~7h. LE rate limits apply per domain; once the domain is fixed to `sfu-dev.connorhoehn.com` the clock resets. No rate-limit concern yet. |
| ACME account key reuse | LOW | `letsencrypt-prod-account-key` Secret may contain a half-initialized key from the failed registration attempt. cert-manager handles re-registration automatically when the ClusterIssuer is updated. |
| coturn TURN_URL already real | NONE | `sfu-env-patch.yaml` already has the real NLB address for TURN — no change needed there. |

---

## Open questions for operator

1. **Domain name confirmed?** Is `sfu-dev.connorhoehn.com` the right hostname,
   or do you want `streaming.connorhoehn.com` / `lvs.connorhoehn.com`? This
   doc proposes `sfu-dev` to match the cluster name.

2. **DNS CNAME owner:** Can you create the Route53 record now? The NLB address
   is stable (already ~8h old). Record to create:
   ```
   sfu-dev.connorhoehn.com  CNAME  300
     k8s-ingressn-ingressn-e18acc1667-be964f808dfd17a2.elb.us-east-1.amazonaws.com
   ```

3. **LE staging first?** For safety you could point the ClusterIssuer at
   `https://acme-staging-v02.api.letsencrypt.org/directory` first to verify
   the HTTP-01 challenge succeeds, then flip to prod. Staging certs are not
   browser-trusted but confirm the pipeline is working. Agent can update
   ingress.yaml either way — your call.

4. **LVS_BROWSER_URL:** Once the cert is live, `sfu-env-patch.yaml` needs
   `LVS_BROWSER_URL=https://sfu-dev.connorhoehn.com`. Currently unset in the
   ec2 overlay (only set in local overlay to `http://localhost:3901`). This
   affects what URL ChannelRouter returns in `whipUrl`/`whepUrl`/`wsUrl`.
   Should be set in the same commit as the ingress hostname change.

---

_Written 2026-06-11. Task #77 (cert-manager install) was completed; this doc
covers task #78 (domain + email + challenge-method decision for LE issuance)._
