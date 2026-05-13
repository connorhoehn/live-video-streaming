import { Card } from '../components/Card';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { type GroupVersionResource } from '../lib/kube/client';
import { BarChart2 } from 'lucide-react';

// AlertRule CRs surface the defined PromQL expressions; live data comes from Prometheus (hub#1580)
const ALERT_RULES_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'alertrules',
};

interface AlertRule {
  metadata?: { name?: string };
  spec?: { expr?: string; severity?: string; summary?: string };
}

export function MetricsPage() {
  const { items: rules } = useKubeListWatch<AlertRule>(ALERT_RULES_GVR);

  return (
    <div className="space-y-6" data-testid="metrics-page">
      <div>
        <h2 className="text-lg font-semibold text-gray-100">Metrics</h2>
        <p className="text-sm text-gray-500">Live metrics are served by Prometheus and visualised in Grafana</p>
      </div>

      <Card className="flex flex-col items-center py-12">
        <BarChart2 className="h-8 w-8 text-gray-600 mb-3" />
        <p className="text-sm font-medium text-gray-300">Open Grafana to view dashboards</p>
        <p className="mt-1 text-xs text-gray-500">
          Port-forward the Grafana service or navigate to the Ingress URL configured in your Helm values.
        </p>
      </Card>

      {rules.length > 0 && (
        <div>
          <h3 className="mb-3 text-sm font-medium text-gray-300">Alert Rules ({rules.length})</h3>
          <div className="space-y-2" data-testid="alert-rules-list">
            {rules.map((r) => (
              <Card key={r.metadata?.name} className="p-3">
                <p className="text-sm text-gray-200">{r.metadata?.name}</p>
                {r.spec?.expr && (
                  <pre className="mt-1 text-xs font-mono text-gray-400 overflow-x-auto">{r.spec.expr}</pre>
                )}
                {r.spec?.summary && <p className="text-xs text-gray-500 mt-1">{r.spec.summary}</p>}
              </Card>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
