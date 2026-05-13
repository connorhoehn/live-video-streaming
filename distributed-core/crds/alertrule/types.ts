import { z } from 'zod';
import { conditionsArraySchema } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

const thresholdConditionSchema = z.object({
  metric: z.string(),
  operator: z.enum(['gt', 'gte', 'lt', 'lte', 'eq', 'neq']),
  value: z.number(),
});

const conditionSchema = z.object({
  type: z.enum(['promql', 'threshold']),
  expr: z.string().optional(),
  threshold: thresholdConditionSchema.optional(),
  forDuration: z.string().optional(),
});

const routingSchema = z.object({
  webhookRef: z.object({
    name: z.string(),
    namespace: z.string().optional(),
  }).optional(),
  runbookRef: z.object({
    name: z.string(),
    namespace: z.string().optional(),
  }).optional(),
  persistFirings: z.boolean().default(false),
});

export const alertRuleSpecSchema = z.object({
  severity: z.enum(['info', 'warning', 'critical']),
  category: z.enum(['performance', 'availability', 'security', 'capacity', 'custom']),
  source: z.string(),
  condition: conditionSchema,
  routing: routingSchema.optional(),
  labels: z.record(z.string()).optional(),
  annotations: z.record(z.string()).optional(),
  enabled: z.boolean().default(true),
});

export const alertRuleStatusSchema = z.object({
  lastEvaluated: z.string().datetime().optional(),
  firingCount: z.number().int().optional(),
  firing: z.boolean().optional(),
  lastTransitionTime: z.string().datetime().optional(),
  message: z.string().optional(),
  observedGeneration: z.number().int().optional(),
  conditions: conditionsArraySchema.optional(),
});

export const alertRuleSchema = z.object({
  apiVersion: z.literal('distributed-core.dev/v1alpha1'),
  kind: z.literal('AlertRule'),
  metadata: objectMetaSchema,
  spec: alertRuleSpecSchema,
  status: alertRuleStatusSchema.optional(),
});

export type AlertRuleSpec = z.infer<typeof alertRuleSpecSchema>;
export type AlertRuleStatus = z.infer<typeof alertRuleStatusSchema>;
export type AlertRule = z.infer<typeof alertRuleSchema>;
