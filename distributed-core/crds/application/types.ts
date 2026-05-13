// Application CRD — cluster-scoped logical grouping for workloads.
//
// Replaces the legacy Application interface in src/controlplane/resources/types.ts.
// Workloads reference their Application via spec.applicationRef.name.

import { z } from 'zod';
import { conditionsArraySchema, phaseEnum } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

export const applicationSpecSchema = z.object({
  /** Human-readable description. */
  description: z.string().optional(),
  /** Deployment environment. */
  environment: z.enum(['development', 'staging', 'production']),
  /** Owner team or individual. */
  owner: z.string(),
  /** Label selector applied to namespaces that belong to this application. */
  namespaceSelector: z
    .object({
      matchLabels: z.record(z.string()).optional(),
      matchExpressions: z
        .array(
          z.object({
            key: z.string(),
            operator: z.enum(['In', 'NotIn', 'Exists', 'DoesNotExist']),
            values: z.array(z.string()).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

export const applicationStatusSchema = z.object({
  phase: phaseEnum.optional(),
  observedGeneration: z.number().int().optional(),
  workloadCount: z.number().int().nonnegative().optional(),
  resourceClaimCount: z.number().int().nonnegative().optional(),
  conditions: conditionsArraySchema.optional(),
});

export const applicationSchema = z.object({
  apiVersion: z.literal('distributed-core.dev/v1alpha1'),
  kind: z.literal('Application'),
  metadata: objectMetaSchema,
  spec: applicationSpecSchema,
  status: applicationStatusSchema.optional(),
});

export type ApplicationSpec = z.infer<typeof applicationSpecSchema>;
export type ApplicationStatus = z.infer<typeof applicationStatusSchema>;
export type Application = z.infer<typeof applicationSchema>;
