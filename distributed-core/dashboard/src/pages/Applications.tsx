import { useState } from 'react';
import { Card, StatCard } from '../components/Card';
import { Badge } from '../components/Badge';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { kubeFetch } from '../lib/kube/client';
import { useQueryClient } from '@tanstack/react-query';
import { Plus, ChevronDown, ChevronRight, X, Trash2 } from 'lucide-react';

const APP_GVR = { group: 'distributed-core.dev', version: 'v1alpha1', resource: 'applications' };

interface ApplicationCR {
  metadata: { name?: string; namespace?: string; resourceVersion?: string; annotations?: Record<string, string> };
  spec: { image: string; replicas?: number; port?: number };
  status?: { phase?: string; ready?: string; readyReplicas?: number };
}

const phaseVariant: Record<string, 'success' | 'warning' | 'danger' | 'info' | 'default'> = {
  Running: 'success',
  Pending: 'warning',
  Stopped: 'default',
  Failed: 'danger',
};

export function ApplicationsPage() {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showRegister, setShowRegister] = useState(false);
  const [formName, setFormName] = useState('');
  const [formImage, setFormImage] = useState('');
  const [formReplicas, setFormReplicas] = useState('1');
  const [formDescription, setFormDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);

  const queryClient = useQueryClient();
  const { items: apps, loading, error } = useKubeListWatch<ApplicationCR>(APP_GVR);

  const running = apps.filter((a) => a.status?.phase === 'Running').length;
  const totalReplicas = apps.reduce((acc, a) => acc + (a.spec.replicas ?? 1), 0);
  const readyReplicas = apps.reduce((acc, a) => acc + (a.status?.readyReplicas ?? 0), 0);

  function invalidate() {
    void queryClient.invalidateQueries({ queryKey: ['kube', 'list', APP_GVR.group, APP_GVR.version, APP_GVR.resource] });
  }

  async function handleRegister() {
    if (!formName.trim() || !formImage.trim()) return;
    setSubmitting(true);
    try {
      const replicas = parseInt(formReplicas, 10);
      const annotations: Record<string, string> = {};
      if (formDescription.trim()) annotations['distributed-core.dev/description'] = formDescription.trim();
      await kubeFetch(APP_GVR, 'create', {
        body: {
          apiVersion: 'distributed-core.dev/v1alpha1',
          kind: 'Application',
          metadata: { name: formName.trim(), ...(Object.keys(annotations).length ? { annotations } : {}) },
          spec: { image: formImage.trim(), replicas: isNaN(replicas) ? 1 : replicas },
        },
      });
      setShowRegister(false);
      setFormName(''); setFormImage(''); setFormReplicas('1'); setFormDescription('');
      invalidate();
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(name: string) {
    await kubeFetch(APP_GVR, 'delete', { name });
    setDeleteConfirm(null);
    invalidate();
  }

  if (loading) return <LoadingSpinner />;
  if (error) return (
    <div className="rounded-lg border border-red-800 bg-red-950/30 p-4 text-sm text-red-400">
      Error loading applications: {error.message}
    </div>
  );

  return (
    <div className="space-y-6" data-testid="applications-page">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-gray-100">Applications</h2>
          <p className="text-sm text-gray-500">Cluster-scoped Application CRs</p>
        </div>
        <button
          onClick={() => setShowRegister(true)}
          className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-500"
        >
          <Plus className="h-4 w-4" />
          New Application
        </button>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard label="Total" value={apps.length} sub={`${running} running`} />
        <StatCard label="Desired Replicas" value={totalReplicas} sub="across all apps" />
        <StatCard label="Ready Replicas" value={readyReplicas} sub={`${totalReplicas - readyReplicas} pending`} />
      </div>

      {/* Application List */}
      <div className="space-y-2" data-testid="applications-list">
        {apps.length === 0 ? (
          <Card className="py-12 text-center">
            <p className="text-gray-400">No applications found</p>
            <button onClick={() => setShowRegister(true)} className="mt-2 text-sm text-brand-400 hover:text-brand-300">
              Create your first application
            </button>
          </Card>
        ) : (
          apps.map((app) => {
            const name = app.metadata.name ?? '(unnamed)';
            const phase = app.status?.phase ?? 'Pending';
            const description = app.metadata.annotations?.['distributed-core.dev/description'];
            const isExpanded = expandedId === name;
            return (
              <Card key={name} className="p-0 overflow-hidden">
                <div className="flex w-full items-center gap-4 px-5 py-4">
                  <button
                    onClick={() => setExpandedId(isExpanded ? null : name)}
                    className="flex flex-1 items-center gap-4 text-left transition-colors"
                  >
                    <div className="text-gray-500">
                      {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-gray-200">{name}</span>
                        <Badge variant={phaseVariant[phase] ?? 'default'}>{phase}</Badge>
                        {app.status?.ready === 'True' && <Badge variant="success">Ready</Badge>}
                      </div>
                      {description && <p className="mt-0.5 text-xs text-gray-500 truncate">{description}</p>}
                    </div>
                    <div className="hidden sm:flex items-center gap-6 text-xs text-gray-400">
                      <span className="font-mono">{app.spec.image}</span>
                      <span>{app.status?.readyReplicas ?? 0}/{app.spec.replicas ?? 1} replicas</span>
                    </div>
                  </button>
                  <button
                    onClick={() => setDeleteConfirm(name)}
                    className="ml-2 rounded-md p-1.5 text-gray-600 hover:bg-red-950/40 hover:text-red-400 transition-colors"
                    title="Delete application"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>

                {isExpanded && (
                  <div className="border-t border-gray-800 bg-surface-0 px-5 py-4">
                    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4 text-xs">
                      <div><p className="text-gray-500 uppercase tracking-wider mb-1">Image</p><p className="font-mono text-gray-300 break-all">{app.spec.image}</p></div>
                      <div><p className="text-gray-500 uppercase tracking-wider mb-1">Replicas</p><p className="text-gray-300">{app.spec.replicas ?? 1}</p></div>
                      <div><p className="text-gray-500 uppercase tracking-wider mb-1">Port</p><p className="text-gray-300">{app.spec.port ?? '—'}</p></div>
                      <div><p className="text-gray-500 uppercase tracking-wider mb-1">Namespace</p><p className="font-mono text-gray-300">{app.metadata.namespace ?? '—'}</p></div>
                    </div>
                  </div>
                )}
              </Card>
            );
          })
        )}
      </div>

      {/* Register Modal */}
      {showRegister && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setShowRegister(false)}>
          <div className="w-full max-w-md rounded-xl border border-gray-800 bg-surface-1 p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-5">
              <h3 className="text-base font-semibold text-gray-100">New Application</h3>
              <button onClick={() => setShowRegister(false)} className="text-gray-500 hover:text-gray-300"><X className="h-4 w-4" /></button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-gray-400">Name <span className="text-red-400">*</span></label>
                <input type="text" value={formName} onChange={(e) => setFormName(e.target.value)} placeholder="my-app" className="w-full rounded-lg border border-gray-700 bg-surface-2 px-3 py-2 text-sm text-gray-200 placeholder-gray-600 outline-none focus:border-brand-500" />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-gray-400">Image <span className="text-red-400">*</span></label>
                <input type="text" value={formImage} onChange={(e) => setFormImage(e.target.value)} placeholder="myrepo/myimage:latest" className="w-full rounded-lg border border-gray-700 bg-surface-2 px-3 py-2 text-sm text-gray-200 placeholder-gray-600 outline-none focus:border-brand-500" />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-gray-400">Replicas</label>
                <input type="number" min={0} value={formReplicas} onChange={(e) => setFormReplicas(e.target.value)} className="w-full rounded-lg border border-gray-700 bg-surface-2 px-3 py-2 text-sm text-gray-200 outline-none focus:border-brand-500" />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-gray-400">Description</label>
                <input type="text" value={formDescription} onChange={(e) => setFormDescription(e.target.value)} placeholder="Optional description" className="w-full rounded-lg border border-gray-700 bg-surface-2 px-3 py-2 text-sm text-gray-200 placeholder-gray-600 outline-none focus:border-brand-500" />
              </div>
            </div>
            <div className="mt-6 flex justify-end gap-3">
              <button onClick={() => setShowRegister(false)} className="rounded-md px-4 py-2 text-sm text-gray-400 hover:text-gray-200">Cancel</button>
              <button onClick={() => void handleRegister()} disabled={!formName.trim() || !formImage.trim() || submitting} className="rounded-md bg-brand-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-40 disabled:cursor-not-allowed">
                {submitting ? 'Creating…' : 'Create'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirm */}
      {deleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setDeleteConfirm(null)}>
          <div className="w-full max-w-sm rounded-xl border border-gray-800 bg-surface-1 p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-semibold text-gray-100 mb-2">Delete Application</h3>
            <p className="text-sm text-gray-400 mb-6">Delete <span className="font-mono text-gray-200">{deleteConfirm}</span>? This cannot be undone.</p>
            <div className="flex justify-end gap-3">
              <button onClick={() => setDeleteConfirm(null)} className="rounded-md px-4 py-2 text-sm text-gray-400 hover:text-gray-200">Cancel</button>
              <button onClick={() => void handleDelete(deleteConfirm)} className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-500">Delete</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
