import { Card } from '../components/Card';
import { Badge } from '../components/Badge';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { type GroupVersionResource } from '../lib/kube/client';
import { Bell } from 'lucide-react';

// Watch K8s Warning events from the distributed-core operator (hub#1579)
const EVENTS_GVR: GroupVersionResource = { group: '', version: 'v1', resource: 'events' };

// AlertRule CRs for defined alert conditions
const ALERT_RULES_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'alertrules',
};

interface KubeEvent {
  metadata?: { name?: string; creationTimestamp?: string };
  reason?: string;
  message?: string;
  type?: string;
  source?: { component?: string };
  involvedObject?: { name?: string; kind?: string };
  lastTimestamp?: string;
}

interface AlertRule {
  metadata?: { name?: string; labels?: Record<string, string> };
  spec?: { expr?: string; severity?: string; summary?: string };
  status?: { state?: string };
}

function severityVariant(type?: string): 'danger' | 'warning' | 'default' {
  if (type === 'Warning') return 'warning';
  return 'default';
}

export function AlertsPage() {
  const { items: events, loading: evLoading } = useKubeListWatch<KubeEvent>(EVENTS_GVR, {
    fieldSelector: 'type=Warning',
  });
  const { items: rules, loading: rLoading } = useKubeListWatch<AlertRule>(ALERT_RULES_GVR);
  if (evLoading && rLoading) return <LoadingSpinner />;

  // Filter events to those from distributed-core sources
  const dcEvents = events.filter(
    (e) => e.source?.component?.includes('distributed-core') || e.involvedObject?.kind?.startsWith('distributed-core'),
  );
  const activeCount = dcEvents.length;

  return (
    <div className="space-y-6" data-testid="alerts-page">
      <div>
        <h2 className="text-lg font-semibold text-gray-100">Alerts</h2>
        <p className="text-sm text-gray-500">{activeCount} active warning event{activeCount !== 1 ? 's' : ''}</p>
      </div>

      {dcEvents.length === 0 ? (
        <Card className="flex flex-col items-center py-12" data-testid="alerts-empty">
          <Bell className="h-8 w-8 text-gray-600 mb-3" />
          <p className="text-sm text-gray-400">No alerts — all systems nominal</p>
        </Card>
      ) : (
        <div className="space-y-2" data-testid="alerts-list">
          {dcEvents.map((e, i) => (
            <Card key={e.metadata?.name ?? i} className="p-4">
              <p className="text-sm text-gray-200">{e.message}</p>
              <div className="mt-1 flex gap-3 text-xs text-gray-500">
                <Badge variant={severityVariant(e.type)}>{e.reason ?? e.type ?? 'Warning'}</Badge>
                {e.involvedObject?.name && <span>{e.involvedObject.kind ?? ''}/{e.involvedObject.name}</span>}
                {e.lastTimestamp && <span>{new Date(e.lastTimestamp).toLocaleString()}</span>}
              </div>
            </Card>
          ))}
        </div>
      )}

      {rules.length > 0 && (
        <div className="mt-6">
          <h3 className="mb-3 text-sm font-medium text-gray-300">Alert Rules ({rules.length})</h3>
          <div className="space-y-2">
            {rules.map((r) => (
              <Card key={r.metadata?.name} className="p-3">
                <div className="flex justify-between items-center">
                  <span className="text-sm text-gray-200">{r.metadata?.name}</span>
                  {r.spec?.severity && <Badge variant="warning">{r.spec.severity}</Badge>}
                </div>
                {r.spec?.summary && <p className="text-xs text-gray-500 mt-1">{r.spec.summary}</p>}
              </Card>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
