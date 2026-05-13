import { z } from 'zod';
import { objectMetaSchema } from '../_shared/metadata';

export const resourceClassSpecSchema = z.object({
  provisioner: z.string(),
  parameters: z.record(z.unknown()).optional(),
  reclaimPolicy: z.enum(['Retain', 'Delete']).default('Retain'),
  allowedSizes: z.array(z.string()).optional(),
  allowedTopologies: z.array(z.object({
    key: z.string(),
    values: z.array(z.string()),
  })).optional(),
});

export const resourceClassSchema = z.object({
  apiVersion: z.literal('distributed-core.dev/v1alpha1'),
  kind: z.literal('ResourceClass'),
  metadata: objectMetaSchema,
  spec: resourceClassSpecSchema,
});

export type ResourceClassSpec = z.infer<typeof resourceClassSpecSchema>;
export type ResourceClass = z.infer<typeof resourceClassSchema>;
