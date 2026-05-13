// RunbookExecution CRD — an instance of a Runbook being run.
//
// Job-like: once created it progresses through phases until completion or failure.
// The RunbookController picks it up, executes each step, and writes back status.

import { z } from 'zod';
import { conditionsArraySchema, phaseEnum } from '../_shared/conditions';
import { objectMetaSchema, objectRefSchema } from '../_shared/metadata';

export const stepResultSchema = z.object({
  stepName: z.string(),
  phase: z.enum(['Pending', 'Running', 'Succeeded', 'Failed', 'Skipped']),
  startedAt: z.string().datetime().optional(),
  completedAt: z.string().datetime().optional(),
  output: z.string().optional(),
  error: z.string().optional(),
});

export const runbookExecutionSpecSchema = z.object({
  runbookRef: z.object({
    name: z.string(),
    namespace: z.string().optional(),
  }),
  inputs: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
  triggerSource: z
    .object({
      type: z.enum(['Manual', 'AlertRule', 'Schedule', 'Webhook']),
      ref: objectRefSchema.optional(),
      triggeredBy: z.string().optional(),
    })
    .optional(),
  /** Override the Runbook's timeoutSeconds for this execution. */
  timeoutSeconds: z.number().int().positive().optional(),
});

export const runbookExecutionStatusSchema = z.object({
  phase: z.enum(['Pending', 'Running', 'Succeeded', 'Failed', 'Aborted']).optional(),
  observedGeneration: z.number().int().optional(),
  currentStep: z.string().optional(),
  currentStepIndex: z.number().int().nonnegative().optional(),
  stepResults: z.array(stepResultSchema).optional(),
  startedAt: z.string().datetime().optional(),
  completedAt: z.string().datetime().optional(),
  conditions: conditionsArraySchema.optional(),
  message: z.string().optional(),
});

export const runbookExecutionSchema = z.object({
  apiVersion: z.literal('distributed-core.dev/v1alpha1'),
  kind: z.literal('RunbookExecution'),
  metadata: objectMetaSchema,
  spec: runbookExecutionSpecSchema,
  status: runbookExecutionStatusSchema.optional(),
});

export type StepResult = z.infer<typeof stepResultSchema>;
export type RunbookExecutionSpec = z.infer<typeof runbookExecutionSpecSchema>;
export type RunbookExecutionStatus = z.infer<typeof runbookExecutionStatusSchema>;
export type RunbookExecution = z.infer<typeof runbookExecutionSchema>;
