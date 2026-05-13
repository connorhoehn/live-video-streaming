import { Card } from '../components/Card';
import { Badge } from '../components/Badge';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { type GroupVersionResource } from '../lib/kube/client';

const RESOURCE_CLAIMS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'resourceclaims',
};

const SERVICES_GVR: GroupVersionResource = {
  group: '',
  version: 'v1',
  resource: 'services',
};

interface ResourceClaim {
  metadata?: { name?: string };
  spec?: { resourceKind?: string; size?: string };
  status?: { phase?: string; endpoint?: string };
}

interface KubeService {
  metadata?: { name?: string };
  spec?: { clusterIP?: string; ports?: Array<{ port: number; protocol?: string }> };
}

function phaseVariant(phase?: string): 'success' | 'warning' | 'danger' | 'default' {
  if (phase === 'Bound') return 'success';
  if (phase === 'Pending') return 'warning';
  if (phase === 'Failed') return 'danger';
  return 'default';
}

export function ServicesPage() {
  const { items: claims, loading: clLoading } = useKubeListWatch<ResourceClaim>(RESOURCE_CLAIMS_GVR);
  const { items: services, loading: svcLoading } = useKubeListWatch<KubeService>(SERVICES_GVR);
  if (clLoading && svcLoading) return <LoadingSpinner />;

  const serviceByName = new Map(services.map((s) => [s.metadata?.name, s]));

  return (
    <div className="space-y-6" data-testid="services-page">
      <div>
        <h2 className="text-lg font-semibold text-gray-100">Managed Services</h2>
        <p className="text-sm text-gray-500">{claims.length} resource claim{claims.length !== 1 ? 's' : ''}</p>
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3" data-testid="services-grid">
        {claims.map((c) => {
          const name = c.metadata?.name ?? '—';
          const phase = c.status?.phase;
          const svc = serviceByName.get(name);
          const port = svc?.spec?.ports?.[0]?.port;
          const endpoint = c.status?.endpoint ?? svc?.spec?.clusterIP;
          return (
            <Card key={name}>
              <div className="flex items-start justify-between">
                <h3 className="text-sm font-medium text-gray-200">{name}</h3>
                <Badge variant={phaseVariant(phase)}>{phase ?? 'Unknown'}</Badge>
              </div>
              <div className="mt-3 space-y-1.5 text-xs">
                {c.spec?.resourceKind && (
                  <div className="flex justify-between">
                    <span className="text-gray-500">Kind</span>
                    <span className="text-gray-300">{c.spec.resourceKind}</span>
                  </div>
                )}
                {port !== undefined && (
                  <div className="flex justify-between">
                    <span className="text-gray-500">Port</span>
                    <span className="font-mono text-gray-300">{port}</span>
                  </div>
                )}
              </div>
              {endpoint && (
                <div className="mt-2 rounded-md bg-surface-2 px-3 py-2">
                  <p className="text-xs text-gray-500">Endpoint</p>
                  <p className="mt-0.5 break-all font-mono text-xs text-gray-300" data-testid="conn-string">{endpoint}</p>
                </div>
              )}
            </Card>
          );
        })}
      </div>
    </div>
  );
}
