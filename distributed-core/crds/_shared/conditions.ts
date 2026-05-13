import { z } from 'zod';

export const conditionSchema = z.object({
  type: z.string(),
  status: z.enum(['True', 'False', 'Unknown']),
  reason: z.string(),
  message: z.string(),
  lastTransitionTime: z.string().datetime(),
  observedGeneration: z.number().int().optional(),
});

export const conditionsArraySchema = z.array(conditionSchema);

export type Condition = z.infer<typeof conditionSchema>;

export const phaseEnum = z.enum([
  'Pending',
  'Provisioning',
  'Ready',
  'Failed',
  'Terminating',
]);

export type Phase = z.infer<typeof phaseEnum>;
