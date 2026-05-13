// Runbook CRD — named sequence of operational steps.
//
// Replaces RunbookDefinition from src/controlplane/runbooks/.
// Steps use a discriminated union (type field) — matching OpenAPI oneOf.
// A RunbookExecution CR triggers an instance and tracks progress.

import { z } from 'zod';
import { conditionsArraySchema } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

// ── step shapes ───────────────────────────────────────────────────────────────

const waitStepSchema = z.object({
  type: z.literal('Wait'),
  name: z.string(),
  description: z.string().optional(),
  durationSeconds: z.number().int().positive(),
});

const scaleStepSchema = z.object({
  type: z.literal('Scale'),
  name: z.string(),
  description: z.string().optional(),
  targetRef: z.object({ kind: z.string(), name: z.string(), namespace: z.string().optional() }),
  replicas: z.number().int().min(0),
});

const httpStepSchema = z.object({
  type: z.literal('HTTP'),
  name: z.string(),
  description: z.string().optional(),
  url: z.string().url(),
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).default('GET'),
  headers: z.record(z.string()).optional(),
  body: z.string().optional(),
  expectedStatusCode: z.number().int().min(100).max(599).optional(),
});

const kubectlStepSchema = z.object({
  type: z.literal('Kubectl'),
  name: z.string(),
  description: z.string().optional(),
  command: z.string(),
  namespace: z.string().optional(),
  serviceAccountRef: z.string().optional(),
});

const conditionalStepSchema = z.object({
  type: z.literal('Conditional'),
  name: z.string(),
  description: z.string().optional(),
  condition: z.string(),
  ifTrue: z.array(z.string()),
  ifFalse: z.array(z.string()).optional(),
});

export const stepSchema = z.discriminatedUnion('type', [
  waitStepSchema,
  scaleStepSchema,
  httpStepSchema,
  kubectlStepSchema,
  conditionalStepSchema,
]);

// ── runbook spec ──────────────────────────────────────────────────────────────

const parameterSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  type: z.enum(['string', 'integer', 'boolean']).default('string'),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  required: z.boolean().optional(),
});

export const runbookSpecSchema = z.object({
  description: z.string().optional(),
  parameters: z.array(parameterSchema).optional(),
  steps: z.array(stepSchema),
  /** Seconds before an execution times out. Default: 600. */
  timeoutSeconds: z.number().int().positive().default(600),
});

export const runbookStatusSchema = z.object({
  observedGeneration: z.number().int().optional(),
  conditions: conditionsArraySchema.optional(),
});

export const runbookSchema = z.object({
  apiVersion: z.literal('distributed-core.dev/v1alpha1'),
  kind: z.literal('Runbook'),
  metadata: objectMetaSchema,
  spec: runbookSpecSchema,
  status: runbookStatusSchema.optional(),
});

export type Step = z.infer<typeof stepSchema>;
export type RunbookSpec = z.infer<typeof runbookSpecSchema>;
export type Runbook = z.infer<typeof runbookSchema>;
