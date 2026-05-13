import type { ObjectApplier } from './types';

export interface RestartResult {
  kind: 'Deployment' | 'StatefulSet';
  name: string;
  namespace: string;
  restartedAt: string;
}

/**
 * Triggers a rollout restart by patching the `kubectl.kubernetes.io/restartedAt`
 * annotation on the pod template. Kubernetes detects the template change and
 * performs a rolling restart without changing any application config.
 *
 * Equivalent to: kubectl rollout restart deployment/<name> -n <namespace>
 */
export async function rolloutRestart(
  applier: ObjectApplier,
  kind: 'Deployment' | 'StatefulSet',
  name: string,
  namespace: string,
): Promise<RestartResult> {
  const restartedAt = new Date().toISOString();
  const apiVersion = 'apps/v1';

  await applier.apply({
    apiVersion,
    kind,
    metadata: { name, namespace },
    spec: {
      template: {
        metadata: {
          annotations: {
            'kubectl.kubernetes.io/restartedAt': restartedAt,
          },
        },
      },
    },
  });

  return { kind, name, namespace, restartedAt };
}
