import { Card } from '../components/Card';
import { Badge } from '../components/Badge';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { type GroupVersionResource } from '../lib/kube/client';
import { BookOpen } from 'lucide-react';

const RUNBOOKS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'runbooks',
};

const RUNBOOK_EXECUTIONS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'runbookexecutions',
};

interface Runbook {
  metadata?: { name?: string };
  spec?: { description?: string; steps?: unknown[] };
}

interface RunbookExecution {
  metadata?: { name?: string; labels?: Record<string, string> };
  status?: { phase?: string; startedAt?: string };
}

function execVariant(phase?: string): 'success' | 'warning' | 'danger' | 'info' | 'default' {
  if (phase === 'Succeeded') return 'success';
  if (phase === 'Running') return 'info';
  if (phase === 'Failed') return 'danger';
  if (phase === 'Pending') return 'warning';
  return 'default';
}

export function RunbooksPage() {
  const { items: runbooks, loading: rbLoading } = useKubeListWatch<Runbook>(RUNBOOKS_GVR);
  const { items: executions, loading: exLoading } = useKubeListWatch<RunbookExecution>(RUNBOOK_EXECUTIONS_GVR);
  if (rbLoading && exLoading) return <LoadingSpinner />;

  // Group executions by runbook reference label
  const execsByRunbook = new Map<string, RunbookExecution[]>();
  for (const ex of executions) {
    const ref = ex.metadata?.labels?.['distributed-core.dev/runbook'] ?? '';
    execsByRunbook.set(ref, [...(execsByRunbook.get(ref) ?? []), ex]);
  }

  return (
    <div className="space-y-6" data-testid="runbooks-page">
      <div>
        <h2 className="text-lg font-semibold text-gray-100">Runbooks</h2>
        <p className="text-sm text-gray-500">{runbooks.length} defined</p>
      </div>
      {runbooks.length === 0 ? (
        <Card className="flex flex-col items-center py-12" data-testid="runbooks-empty">
          <BookOpen className="h-8 w-8 text-gray-600 mb-3" />
          <p className="text-sm text-gray-400">No runbooks defined</p>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {runbooks.map((r) => {
            const name = r.metadata?.name ?? '—';
            const execs = execsByRunbook.get(name) ?? [];
            const latest = execs[0];
            return (
              <Card key={name}>
                <h3 className="text-sm text-gray-200">{name}</h3>
                {r.spec?.description && (
                  <p className="text-xs text-gray-500 mt-1">{r.spec.description}</p>
                )}
                {latest && (
                  <div className="mt-2 flex items-center gap-2">
                    <Badge variant={execVariant(latest.status?.phase)}>{latest.status?.phase ?? 'Unknown'}</Badge>
                    {latest.status?.startedAt && (
                      <span className="text-xs text-gray-500">{new Date(latest.status.startedAt).toLocaleString()}</span>
                    )}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
