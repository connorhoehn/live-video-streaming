// ScalingPolicy CRD — HPA-shaped scaling config for distributed-core Workloads.
//
// Augments K8s HPA with distributed-core-aware metrics (gossip queue depth,
// KVStore pressure). The operator reconciler creates/updates an HPA from this CR.

import { z } from 'zod';
import { conditionsArraySchema, phaseEnum } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

const objectRefSchema = z.object({
  apiVersion: z.string().optional(),
  kind: z.string(),
  name: z.string(),
  namespace: z.string().optional(),
});

const metricSourceSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('Resource'),
    resource: z.object({
      name: z.enum(['cpu', 'memory']),
      target: z.object({
        type: z.enum(['Utilization', 'AverageValue', 'Value']),
        averageUtilization: z.number().int().min(1).max(100).optional(),
        averageValue: z.string().optional(),
        value: z.string().optional(),
      }),
    }),
  }),
  z.object({
    type: z.literal('External'),
    external: z.object({
      metric: z.object({
        name: z.string(),
        selector: z.object({ matchLabels: z.record(z.string()).optional() }).optional(),
      }),
      target: z.object({
        type: z.enum(['Value', 'AverageValue']),
        value: z.string().optional(),
        averageValue: z.string().optional(),
      }),
    }),
  }),
  z.object({
    type: z.literal('Object'),
    object: z.object({
      metric: z.object({ name: z.string() }),
      describedObject: objectRefSchema,
      target: z.object({
        type: z.enum(['Value', 'AverageValue']),
        value: z.string().optional(),
      }),
    }),
  }),
]);

const scalingBehaviorPolicySchema = z.object({
  type: z.enum(['Pods', 'Percent']),
  value: z.number().int().positive(),
  periodSeconds: z.number().int().positive(),
});

const scalingBehaviorSchema = z.object({
  scaleUp: z
    .object({
      stabilizationWindowSeconds: z.number().int().min(0).max(3600).optional(),
      selectPolicy: z.enum(['Max', 'Min', 'Disabled']).optional(),
      policies: z.array(scalingBehaviorPolicySchema).optional(),
    })
    .optional(),
  scaleDown: z
    .object({
      stabilizationWindowSeconds: z.number().int().min(0).max(3600).optional(),
      selectPolicy: z.enum(['Max', 'Min', 'Disabled']).optional(),
      policies: z.array(scalingBehaviorPolicySchema).optional(),
    })
    .optional(),
});

export const scalingPolicySpecSchema = z.object({
  targetRef: objectRefSchema,
  minReplicas: z.number().int().min(0).default(1),
  maxReplicas: z.number().int().min(1),
  metrics: z.array(metricSourceSchema).optional(),
  behavior: scalingBehaviorSchema.optional(),
});

export const scalingPolicyStatusSchema = z.object({
  phase: phaseEnum.optional(),
  observedGeneration: z.number().int().optional(),
  currentReplicas: z.number().int().optional(),
  desiredReplicas: z.number().int().optional(),
  hpaRef: z.object({ name: z.string() }).optional(),
  conditions: conditionsArraySchema.optional(),
});

export const scalingPolicySchema = z.object({
  apiVersion: z.literal('distributed-core.dev/v1alpha1'),
  kind: z.literal('ScalingPolicy'),
  metadata: objectMetaSchema,
  spec: scalingPolicySpecSchema,
  status: scalingPolicyStatusSchema.optional(),
});

export type ScalingPolicySpec = z.infer<typeof scalingPolicySpecSchema>;
export type ScalingPolicyStatus = z.infer<typeof scalingPolicyStatusSchema>;
export type ScalingPolicy = z.infer<typeof scalingPolicySchema>;
