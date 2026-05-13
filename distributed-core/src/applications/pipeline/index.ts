// src/applications/pipeline/index.ts
//
// Public surface of the pipeline application module.
//
// NOTE: `src/index.ts` re-exports everything from this module — do not edit
// that file from this scope. The explicit `PendingApprovalRow` re-export
// below (DC-15) is redundant with the wildcard re-export but documents the
// intent that consumers SHOULD import the row type from
// `'distributed-core/applications/pipeline'` rather than declaring their own.

export * from './types';
export * from './LLMClient';
export * from './PipelineExecutor';
export * from './PipelineModule';
export * from './StuckRunDetector';

// Consumer-facing type aliases (public-types.ts).
export type { PipelineRunSnapshot, PendingApprovalRow } from './public-types';
