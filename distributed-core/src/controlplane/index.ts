// src/controlplane/index.ts
//
// Barrel re-exports for the controlplane package.
// Legacy modules (AlertHistory, PolicyEngine, AnomalyDetector, AutoScaler,
// AlertPipeline, WebhookSender) were removed in v0.14.2 — their functionality
// is now provided by K8s CRDs + operator reconcilers.
//
// Consumers should import directly from the specific submodule they need:
//   import { ... } from 'distributed-core/src/controlplane/k8s/...'
