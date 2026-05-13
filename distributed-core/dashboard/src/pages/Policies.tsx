import { Card } from '../components/Card';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { type GroupVersionResource } from '../lib/kube/client';
import { Shield } from 'lucide-react';

const POLICIES_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'policies',
};

interface Policy {
  metadata?: { name?: string };
  spec?: { enabled?: boolean; description?: string };
  status?: { phase?: string };
}

export function PoliciesPage() {
  const { items: policies, loading } = useKubeListWatch<Policy>(POLICIES_GVR);
  if (loading) return <LoadingSpinner />;
  return (
    <div className="space-y-6" data-testid="policies-page">
      <div>
        <h2 className="text-lg font-semibold text-gray-100">Policies</h2>
        <p className="text-sm text-gray-500">{policies.length} configured</p>
      </div>
      {policies.length === 0 ? (
        <Card className="flex flex-col items-center py-12" data-testid="policies-empty">
          <Shield className="h-8 w-8 text-gray-600 mb-3" />
          <p className="text-sm text-gray-400">No policies configured</p>
        </Card>
      ) : (
        <div className="space-y-3">
          {policies.map((p) => {
            const name = p.metadata?.name ?? '—';
            return (
              <Card key={name}>
                <h3 className="text-sm text-gray-200">{name}</h3>
                {p.spec?.description && (
                  <p className="text-xs text-gray-500 mt-1">{p.spec.description}</p>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
