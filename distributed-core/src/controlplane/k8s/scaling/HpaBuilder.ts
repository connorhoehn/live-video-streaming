import type { ScalingPolicy, K8sHpa, HpaMetricSpec, HpaBehavior, HpaScalingRules, ScalingPolicyBehavior, HpaScalingPolicy } from './types';

function buildMetrics(metrics?: ScalingPolicy['spec']['metrics']): HpaMetricSpec[] | undefined {
  if (!metrics || metrics.length === 0) return undefined;
  return metrics.map((m) => ({
    type: m.type,
    resource: m.resource
      ? {
          name: m.resource.name,
          target: { ...m.resource.target },
        }
      : undefined,
  }));
}

function buildPolicies(policies?: ScalingPolicyBehavior[]): HpaScalingPolicy[] | undefined {
  if (!policies || policies.length === 0) return undefined;
  return policies.map((p) => ({ type: p.type, value: p.value, periodSeconds: p.periodSeconds }));
}

function buildScalingRules(dir?: ScalingPolicy['spec']['scaleUp']): HpaScalingRules | undefined {
  if (!dir) return undefined;
  return {
    stabilizationWindowSeconds: dir.stabilizationWindowSeconds,
    policies: buildPolicies(dir.policies),
    selectPolicy: dir.selectPolicy,
  };
}

function buildBehavior(policy: ScalingPolicy): HpaBehavior | undefined {
  if (!policy.spec.scaleUp && !policy.spec.scaleDown) return undefined;
  return {
    scaleUp: buildScalingRules(policy.spec.scaleUp),
    scaleDown: buildScalingRules(policy.spec.scaleDown),
  };
}

export function buildHpa(policy: ScalingPolicy, workloadKind: 'Deployment' | 'StatefulSet'): K8sHpa {
  const namespace = policy.metadata.namespace ?? 'default';
  const hpaName = `${policy.spec.workload}-hpa`;

  return {
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata: {
      name: hpaName,
      namespace,
      labels: {
        'distributed-core.dev/workload': policy.spec.workload,
        'distributed-core.dev/managed-by': 'distributed-core-operator',
      },
      ownerReferences: [
        {
          apiVersion: 'distributed-core.dev/v1alpha1',
          kind: 'ScalingPolicy',
          name: policy.metadata.name,
          uid: policy.metadata.uid ?? '',
          controller: true,
          blockOwnerDeletion: true,
        },
      ],
    },
    spec: {
      scaleTargetRef: {
        apiVersion: 'apps/v1',
        kind: workloadKind,
        name: policy.spec.workload,
      },
      minReplicas: policy.spec.minReplicas,
      maxReplicas: policy.spec.maxReplicas,
      metrics: buildMetrics(policy.spec.metrics),
      behavior: buildBehavior(policy),
    },
  };
}
