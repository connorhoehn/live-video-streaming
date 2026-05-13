import { z } from 'zod';
import { conditionsArraySchema } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

const consumerSchema = z.object({
  name: z.string().optional(),
  serviceAccountName: z.string().optional(),
  mountAs: z.string().optional(),
  namespace: z.string().optional(),
});

export const resourceClaimSpecSchema = z.object({
  kind: z.string(),
  resourceClassName: z.string(),
  size: z.string().optional(),
  config: z.record(z.unknown()).optional(),
  consumers: z.array(consumerSchema).optional(),
  accessMode: z.enum(['ReadOnly', 'ReadWrite', 'Exclusive']).default('ReadWrite'),
  workload: z.string().optional(),
});

export const resourceClaimStatusSchema = z.object({
  phase: z.enum(['Pending', 'Provisioning', 'Ready', 'Failed', 'Terminating', 'Unknown']).optional(),
  connectionSecretRef: z.object({
    name: z.string(),
    namespace: z.string().optional(),
  }).optional(),
  endpoints: z.array(z.object({
    address: z.string(),
    role: z.string().optional(),
  })).optional(),
  metrics: z.record(z.unknown()).optional(),
  observedGeneration: z.number().int().optional(),
  message: z.string().optional(),
  conditions: conditionsArraySchema.optional(),
});

export const resourceClaimSchema = z.object({
  apiVersion: z.literal('distributed-core.dev/v1alpha1'),
  kind: z.literal('ResourceClaim'),
  metadata: objectMetaSchema,
  spec: resourceClaimSpecSchema,
  status: resourceClaimStatusSchema.optional(),
});

export type ResourceClaimSpec = z.infer<typeof resourceClaimSpecSchema>;
export type ResourceClaimStatus = z.infer<typeof resourceClaimStatusSchema>;
export type ResourceClaim = z.infer<typeof resourceClaimSchema>;
