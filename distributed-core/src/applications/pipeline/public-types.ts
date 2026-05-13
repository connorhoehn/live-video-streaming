// src/applications/pipeline/public-types.ts
//
// Consumer-facing type aliases that omit distribution-internal fields from
// internal types like PipelineRun and BusEvent. Consumers should depend on
// these shapes rather than the full internal types.

import type { PipelineRun } from './types';

/**
 * Public-facing pipeline run snapshot — the canonical shape for API
 * responses, persistence boundaries, and consumer-side adapter types.
 *
 * Omits distribution-internal fields (`ownerNodeId`, `currentStepIds`)
 * that consumers should not depend on; those are subject to change as
 * the cluster topology evolves and are an implementation detail of
 * `PipelineModule`.
 *
 * **Use this when** you're writing an API endpoint that returns run
 * state, rendering a run in a dashboard, or persisting run summaries
 * for analytics. **Do NOT use** the full `PipelineRun` type at API or
 * persistence boundaries — its shape carries internal-only fields.
 *
 * Stable since v0.5.7.
 *
 * @public
 */
export type PipelineRunSnapshot = Omit<PipelineRun, 'ownerNodeId' | 'currentStepIds'>;

/**
 * Public-facing pending-approval row — what
 * `PipelineModule.getPendingApprovals()` returns at runtime.
 *
 * **Use this when** rendering pending-approval UI, building approval
 * APIs, or filtering approval queues by `pipelineId` / `runId` /
 * `stepId`. The shape is the source of truth — `getPendingApprovals()`
 * returns this exact array element.
 *
 * Re-exported from {@link ./PipelineModule}; canonical declaration
 * lives there. Stable since v0.5.7 (FR-4 dedup'd a conflicting
 * declaration that previously lived in this file).
 *
 * @public
 */
export type { PendingApprovalRow } from './PipelineModule';
