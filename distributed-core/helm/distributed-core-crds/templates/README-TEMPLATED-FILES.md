# Helm-Templated CRD Files

This directory contains two files that **require Helm rendering** and cannot be applied directly via `kubectl apply`:

## `consumergroup.yaml`

- **Status**: Feature-gated (disabled by default)
- **Condition**: `{{ if .Values.features.consumerGroup }}`
- **To render**:
  ```bash
  helm template dcore-crds . --set features.consumerGroup=true | kubectl apply -f -
  ```
- **Purpose**: ConsumerGroup CRD for SQS-equivalent queue consumer orchestration (R7 feature)

## `conversion-webhook.yaml`

- **Status**: Disabled by default
- **Condition**: `{{ if .Values.conversionWebhook.enabled }}`
- **To render**:
  ```bash
  helm template dcore-crds . --set conversionWebhook.enabled=true | kubectl apply -f -
  ```
- **Purpose**: Kubernetes CRD conversion webhook Service resource for version migrations (v1alpha1 ↔ v1beta1)

## E2E Test Handling

The E2E test file `test/e2e/operator/crd-install.ts` explicitly skips these files when loading CRDs because they contain Helm template directives that cause kubectl JSON parse errors.

To test these resources in E2E:
1. Use `helm template` to render them first
2. Apply the rendered output via kubectl
3. Or set the feature flags in a full `helm install` of the CRD chart
