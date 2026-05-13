import { Card, StatCard } from '../components/Card';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { type GroupVersionResource } from '../lib/kube/client';

const WORKLOADS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'workloads',
};

const HPA_GVR: GroupVersionResource = {
  group: 'autoscaling',
  version: 'v2',
  resource: 'horizontalpodautoscalers',
};

interface Workload {
  metadata?: { name?: string };
  spec?: { replicas?: number };
  status?: { phase?: string; readyReplicas?: number };
}

interface Hpa {
  metadata?: { name?: string };
  spec?: { minReplicas?: number; maxReplicas?: number };
  status?: { currentReplicas?: number; desiredReplicas?: number };
}

export function ScalingPage() {
  const { items: workloads, loading: wLoading } = useKubeListWatch<Workload>(WORKLOADS_GVR);
  const { items: hpas, loading: hLoading } = useKubeListWatch<Hpa>(HPA_GVR);
  if (wLoading && hLoading) return <LoadingSpinner />;

  const totalDesired = workloads.reduce((n, w) => n + (w.spec?.replicas ?? 0), 0);
  const totalReady   = workloads.reduce((n, w) => n + (w.status?.readyReplicas ?? 0), 0);

  return (
    <div className="space-y-6" data-testid="scaling-page">
      <div>
        <h2 className="text-lg font-semibold text-gray-100">Scaling</h2>
        <p className="text-sm text-gray-500">{workloads.length} workload{workloads.length !== 1 ? 's' : ''}</p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard label="Workloads" value={workloads.length} />
        <StatCard label="Ready Replicas" value={totalReady} />
        <StatCard label="Desired Replicas" value={totalDesired} />
      </div>

      {hpas.length > 0 && (
        <div className="space-y-3" data-testid="hpa-list">
          <h3 className="text-sm font-medium text-gray-300">Horizontal Pod Autoscalers</h3>
          {hpas.map((h) => {
            const name = h.metadata?.name ?? '—';
            return (
              <Card key={name}>
                <div className="flex justify-between items-center">
                  <span className="text-sm text-gray-200">{name}</span>
                  <span className="text-xs text-gray-400">
                    {h.status?.currentReplicas ?? 0} / {h.status?.desiredReplicas ?? 0} replicas
                    {h.spec?.minReplicas !== undefined && h.spec?.maxReplicas !== undefined && (
                      <> &nbsp;(min {h.spec.minReplicas} – max {h.spec.maxReplicas})</>
                    )}
                  </span>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
