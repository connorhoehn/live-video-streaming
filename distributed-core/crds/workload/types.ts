import { z } from 'zod';
import { conditionsArraySchema, phaseEnum } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

const envVarSchema = z.object({
  name: z.string(),
  value: z.string().optional(),
  valueFrom: z.object({
    configMapKeyRef: z.object({ name: z.string(), key: z.string() }).optional(),
    secretKeyRef: z.object({ name: z.string(), key: z.string() }).optional(),
  }).optional(),
});

const envFromSchema = z.object({
  configMapRef: z.object({ name: z.string() }).optional(),
  secretRef: z.object({ name: z.string() }).optional(),
  prefix: z.string().optional(),
});

const resourceRequirementsSchema = z.object({
  requests: z.object({ cpu: z.string().optional(), memory: z.string().optional() }).optional(),
  limits: z.object({ cpu: z.string().optional(), memory: z.string().optional() }).optional(),
});

const probeSchema = z.object({
  httpGet: z.object({ path: z.string(), port: z.number().int() }).optional(),
  tcpSocket: z.object({ port: z.number().int() }).optional(),
  exec: z.object({ command: z.array(z.string()) }).optional(),
  initialDelaySeconds: z.number().int().optional(),
  periodSeconds: z.number().int().optional(),
  failureThreshold: z.number().int().optional(),
  timeoutSeconds: z.number().int().optional(),
});

const portSchema = z.object({
  name: z.string().optional(),
  containerPort: z.number().int().min(1).max(65535),
  protocol: z.enum(['TCP', 'UDP']).default('TCP'),
});

const initContainerSchema = z.object({
  name: z.string(),
  image: z.string(),
  command: z.array(z.string()).optional(),
  args: z.array(z.string()).optional(),
  env: z.array(envVarSchema).optional(),
  volumeMounts: z.array(z.record(z.unknown())).optional(),
  resources: resourceRequirementsSchema.optional(),
});

export const workloadSpecSchema = z.object({
  image: z.string(),
  command: z.array(z.string()).optional(),
  args: z.array(z.string()).optional(),
  replicas: z.number().int().min(0).default(1),
  kind: z.enum(['service', 'statefulService', 'oneShot', 'cron']).default('service'),
  schedule: z.string().optional(),
  concurrencyPolicy: z.enum(['Allow', 'Forbid', 'Replace']).default('Forbid'),
  /** @deprecated Use kind=statefulService instead. */
  stateful: z.boolean().optional(),
  applicationRef: z.object({ name: z.string() }).optional(),
  resources: z.array(z.object({
    name: z.string(),
    claimRef: z.object({ name: z.string(), namespace: z.string().optional() }),
  })).optional(),
  env: z.array(envVarSchema).optional(),
  envFrom: z.array(envFromSchema).optional(),
  resourceRequirements: resourceRequirementsSchema.optional(),
  terminationGracePeriodSeconds: z.number().int().min(0).optional(),
  ports: z.array(portSchema).optional(),
  probes: z.object({
    liveness: probeSchema.optional(),
    readiness: probeSchema.optional(),
    startup: probeSchema.optional(),
  }).optional(),
  storage: z.object({
    volumeClaimTemplates: z.array(z.object({
      name: z.string(),
      storageClassName: z.string().optional(),
      accessModes: z.array(z.string()).optional(),
      size: z.string(),
    })).optional(),
  }).optional(),
  availability: z.object({
    minAvailable: z.union([z.number().int(), z.string()]).optional(),
    maxUnavailable: z.union([z.number().int(), z.string()]).optional(),
  }).optional(),
  placement: z.object({
    zoneSpread: z.boolean().optional(),
    antiAffinity: z.enum(['hard', 'soft']).optional(),
  }).optional(),
  initContainers: z.array(initContainerSchema).optional(),
});

export const workloadStatusSchema = z.object({
  phase: z.enum(['Pending', 'Provisioning', 'Ready', 'Failed', 'Terminating', 'Unknown']).optional(),
  observedGeneration: z.number().int().optional(),
  readyReplicas: z.number().int().optional(),
  childRef: z.object({
    apiVersion: z.string().optional(),
    kind: z.string(),
    name: z.string(),
    namespace: z.string().optional(),
  }).optional(),
  serviceRef: z.object({
    name: z.string(),
    namespace: z.string().optional(),
  }).optional(),
  message: z.string().optional(),
  conditions: conditionsArraySchema.optional(),
});

export const workloadSchema = z.object({
  apiVersion: z.literal('distributed-core.dev/v1alpha1'),
  kind: z.literal('Workload'),
  metadata: objectMetaSchema,
  spec: workloadSpecSchema,
  status: workloadStatusSchema.optional(),
});

export type WorkloadSpec = z.infer<typeof workloadSpecSchema>;
export type WorkloadStatus = z.infer<typeof workloadStatusSchema>;
export type Workload = z.infer<typeof workloadSchema>;
