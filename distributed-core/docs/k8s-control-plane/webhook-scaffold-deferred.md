# Validating/mutating webhook scaffold — deferred decision

## Decision

Validating and mutating admission webhooks for distributed-core CRDs are
**deferred to post-MVP**.

## Rationale

CRD `x-kubernetes-validations` (CEL rules) cover the initial validation
requirements without requiring a running webhook server:

| Validation | Mechanism |
|---|---|
| Immutable `spec.kind` on ResourceClaim | CEL `!has(oldSelf.kind) \|\| self.kind == oldSelf.kind` |
| Non-empty ServiceAccount name in consumers | CEL array `all()` predicate |
| No cross-namespace consumers | CEL `self.namespace == ''` check |
| Workload kind enum | `spec.kind` enum in openAPIV3Schema |

CEL rules execute server-side with no additional infrastructure.  A webhook
server adds:

- A TLS certificate lifecycle (cert-manager or manual)
- A running HTTPS endpoint with `< 10s` SLA (webhook timeout)
- Potential for operator pods to block cluster admission if unhealthy
- Additional RBAC (MutatingWebhookConfiguration / ValidatingWebhookConfiguration)

## Trigger criteria

Revisit this decision when any of the following is true:

1. A validation requirement **cannot** be expressed in CEL (e.g., cross-object
   validation referencing another API group)
2. A **defaulting** mutation is needed at admission time (CEL cannot mutate)
3. The conversion webhook (`src/controlplane/k8s/webhooks/ConversionWebhook.ts`)
   is promoted from identity-passthrough to a real field mapper, at which point
   the cert-manager integration is already in place

## Existing scaffold

`src/controlplane/k8s/webhooks/ConversionWebhook.ts` already provides the
`handleConvert` HTTP handler and `registerConverter()` registry.  Extending
it to handle `AdmissionReview` payloads is the fastest path if a webhook is
eventually needed.

The cert-manager `Certificate` resource is templated at
`helm/distributed-core-dashboard/templates/certificate.yaml` (TLS for
dashboard ingress) and can be cloned for the webhook serving cert.
