import { Card } from '../components/Card';
import { Badge } from '../components/Badge';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { type GroupVersionResource } from '../lib/kube/client';
import { Users } from 'lucide-react';

// No ConsumerGroup CR defined — project consumers from Workload CR (hub#1575)
const WORKLOADS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'workloads',
};

interface Workload {
  metadata?: { name?: string; labels?: Record<string, string> };
  spec?: { replicas?: number };
  status?: { phase?: string; readyReplicas?: number };
}

export function ConsumersPage() {
  const { items: workloads, loading } = useKubeListWatch<Workload>(WORKLOADS_GVR);
  if (loading) return <LoadingSpinner />;
  return (
    <div className="space-y-6" data-testid="consumers-page">
      <div>
        <h2 className="text-lg font-semibold text-gray-100">Consumers</h2>
        <p className="text-sm text-gray-500">{workloads.length} workload{workloads.length !== 1 ? 's' : ''} registered</p>
      </div>
      {workloads.length === 0 ? (
        <Card className="flex flex-col items-center py-12" data-testid="consumers-empty">
          <Users className="h-8 w-8 text-gray-600 mb-3" />
          <p className="text-sm text-gray-400">No consumers registered</p>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2" data-testid="consumers-grid">
          {workloads.map((w) => {
            const name = w.metadata?.name ?? '—';
            const phase = w.status?.phase ?? 'Unknown';
            const ready = w.status?.readyReplicas ?? 0;
            const desired = w.spec?.replicas ?? 0;
            const variant = phase === 'Running' ? 'success' : phase === 'Pending' ? 'warning' : 'default';
            return (
              <Card key={name}>
                <div className="flex justify-between">
                  <h3 className="text-sm font-medium text-gray-200">{name}</h3>
                  <Badge variant={variant}>{phase}</Badge>
                </div>
                {desired > 0 && (
                  <p className="mt-1 text-xs text-gray-500">{ready}/{desired} replicas ready</p>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
