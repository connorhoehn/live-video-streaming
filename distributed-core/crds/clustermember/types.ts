import { z } from 'zod';
import { objectMetaSchema } from '../_shared/metadata';

export const clusterMemberSpecSchema = z.object({
  address: z.string(),
  role: z.enum(['leader', 'follower', 'observer']),
  zone: z.string().optional(),
  tags: z.record(z.string()).optional(),
  weight: z.number().int().min(0).max(100).default(10),
});

export const clusterMemberStatusSchema = z.object({
  state: z.enum(['Ready', 'NotReady', 'Unknown']).optional(),
  lastHeartbeatTime: z.string().datetime().optional(),
  observedGeneration: z.number().int().optional(),
  conditions: z.array(z.object({
    type: z.string(),
    status: z.enum(['True', 'False', 'Unknown']),
    reason: z.string().optional(),
    message: z.string().optional(),
    lastTransitionTime: z.string().datetime().optional(),
  })).optional(),
});

export const clusterMemberSchema = z.object({
  apiVersion: z.literal('distributed-core.dev/v1alpha1'),
  kind: z.literal('ClusterMember'),
  metadata: objectMetaSchema,
  spec: clusterMemberSpecSchema,
  status: clusterMemberStatusSchema.optional(),
});

export type ClusterMemberSpec = z.infer<typeof clusterMemberSpecSchema>;
export type ClusterMemberStatus = z.infer<typeof clusterMemberStatusSchema>;
export type ClusterMember = z.infer<typeof clusterMemberSchema>;
