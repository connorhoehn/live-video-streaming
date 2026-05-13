# Image signing + SBOM expectations for distributed-core images

This document covers the supply-chain security checklist for every container
image produced by this repo (operator, dashboard, bootstrap init-container)
and for spin-off consumer images that use `file:../distributed-core` as a dep.

## Tools

| Tool | Purpose | Install |
|---|---|---|
| [cosign](https://github.com/sigstore/cosign) | Sign + verify OCI images | `brew install cosign` / `go install` |
| [syft](https://github.com/anchore/syft) | Generate SBOMs (CycloneDX/SPDX) | `brew install syft` |
| [grype](https://github.com/anchore/grype) | Scan SBOMs for vulnerabilities | `brew install grype` |

## Signing images with cosign (keyless, Sigstore)

Keyless signing uses the OIDC token from CI (GitHub Actions OIDC) so no
private key needs to be managed. For local dev, `cosign` falls back to
interactive browser flow.

```bash
# After pushing the image:
IMAGE="ghcr.io/distributed-core/distributed-core-operator:0.1.0"

# Sign (keyless — uses ambient OIDC credential in CI)
cosign sign --yes "$IMAGE"

# Verify
cosign verify \
  --certificate-identity-regexp "https://github.com/.*" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  "$IMAGE"
```

For non-CI environments (dev machine), supply a key pair:

```bash
# Generate once; store private key in a secret manager, never commit it
cosign generate-key-pair

# Sign with key
cosign sign --key cosign.key "$IMAGE"

# Verify with public key
cosign verify --key cosign.pub "$IMAGE"
```

## Generating SBOMs with syft

Attach the SBOM as an OCI attestation so it travels with the image:

```bash
IMAGE="ghcr.io/distributed-core/distributed-core-operator:0.1.0"

# Generate SBOM in CycloneDX JSON format
syft "$IMAGE" -o cyclonedx-json > sbom.cdx.json

# Attach as cosign attestation
cosign attest --yes --predicate sbom.cdx.json --type cyclonedx "$IMAGE"

# Verify attestation
cosign verify-attestation \
  --type cyclonedx \
  --certificate-identity-regexp "https://github.com/.*" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  "$IMAGE"
```

For SPDX (preferred for compliance):

```bash
syft "$IMAGE" -o spdx-json > sbom.spdx.json
cosign attest --yes --predicate sbom.spdx.json --type spdx "$IMAGE"
```

## Vulnerability scanning

Run grype against the SBOM before pushing to production:

```bash
grype sbom:sbom.cdx.json --fail-on high
```

Wire as a gate in the release script:

```bash
./scripts/helm-release.sh --version 0.1.0 --dry-run
grype "ghcr.io/distributed-core/distributed-core-operator:0.1.0" --fail-on high
```

## Release script integration

The `scripts/helm-release.sh` script packages and pushes Helm charts. Add
signing as a post-push step:

```bash
# After helm-release.sh finishes, sign each image:
for IMAGE in \
  "ghcr.io/distributed-core/distributed-core-operator:$VERSION" \
  "ghcr.io/distributed-core/distributed-core-dashboard:$VERSION"; do
  cosign sign --yes "$IMAGE"
  syft "$IMAGE" -o cyclonedx-json | cosign attest --yes --predicate /dev/stdin --type cyclonedx "$IMAGE"
done
```

## Spin-off consumer checklist

Every spin-off repo that ships a container image should:

- [ ] Run `syft` on every image build and store the SBOM as an OCI attestation
- [ ] Sign images with cosign (keyless in CI, key-pair for local dev)
- [ ] Gate releases on `grype --fail-on high` (high-severity CVEs block push)
- [ ] Pin base image digests in Dockerfiles (`FROM node:22-alpine@sha256:...`)
- [ ] Use multi-stage builds to exclude build tools from the final layer
- [ ] Set `USER nonroot` or equivalent in the final stage (K8s PodSecurity
  `restricted` profile requires `runAsNonRoot: true`)
- [ ] Include image digest in Workload CR `spec.image` for reproducibility:
  `image: ghcr.io/org/my-app:1.0.0@sha256:<digest>`

## Admission control (optional)

To enforce signature verification cluster-wide, deploy
[Kyverno](https://kyverno.io) or
[Connaisseur](https://github.com/sse-secure-systems/connaisseur) with a policy
that rejects unsigned images:

```yaml
# Example Kyverno ClusterPolicy (requires cosign verification)
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: require-image-signature
spec:
  validationFailureAction: Enforce
  rules:
    - name: check-cosign-signature
      match:
        resources:
          kinds: ["Pod"]
      verifyImages:
        - imageReferences:
            - "ghcr.io/distributed-core/*"
          attestors:
            - entries:
                - keyless:
                    subject: "https://github.com/distributed-core/*"
                    issuer: "https://token.actions.githubusercontent.com"
```

## See also

- [cosign docs](https://docs.sigstore.dev/cosign/overview/)
- [syft docs](https://github.com/anchore/syft#readme)
- `scripts/helm-release.sh` — chart packaging + OCI push
- `docs/install/upgrade-guide.md` — upgrade procedure for chart releases
