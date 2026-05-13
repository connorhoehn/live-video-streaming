import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Card, StatCard } from '../components/Card';
import { Badge } from '../components/Badge';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { kubeFetch, type GroupVersionResource } from '../lib/kube/client';
import { Plus, ArrowUpDown, Trash2, LayoutGrid, List } from 'lucide-react';

const RESOURCE_CLAIMS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'resourceclaims',
};

const RESOURCE_CLASSES_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'resourceclasses',
};

interface ResourceClaim {
  metadata?: { name?: string; namespace?: string; creationTimestamp?: string };
  spec?: { kind?: string; resourceClassName?: string; size?: string; consumers?: string[] };
  status?: { phase?: string; endpoint?: string; connectionSecretRef?: { name?: string } };
}

interface ResourceClass {
  metadata?: { name?: string };
  spec?: { provisioner?: string; allowedSizes?: string[] };
}

type FilterTab = 'all' | string;

const phaseVariant = (phase?: string): 'success' | 'warning' | 'danger' | 'info' | 'default' => {
  if (phase === 'Bound') return 'success';
  if (phase === 'Pending') return 'warning';
  if (phase === 'Failed') return 'danger';
  if (phase === 'Released') return 'info';
  return 'default';
};

type ViewMode = 'grid' | 'list';

export function ResourcesPage() {
  const [filter, setFilter] = useState<FilterTab>('all');
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [resizeTarget, setResizeTarget] = useState<ResourceClaim | null>(null);
  const [resizeSize, setResizeSize] = useState<string>('medium');
  const [busy, setBusy] = useState(false);

  const { items: claims, loading } = useKubeListWatch<ResourceClaim>(RESOURCE_CLAIMS_GVR);
  const { items: classes } = useKubeListWatch<ResourceClass>(RESOURCE_CLASSES_GVR);
  if (loading) return <LoadingSpinner />;

  // Build lookup maps
  const classAllowedSizes = new Map(classes.map((c) => [c.metadata?.name, c.spec?.allowedSizes ?? []]));
  // Unique kinds for tab filter
  const kinds = Array.from(new Set(claims.map((c) => c.spec?.kind).filter(Boolean))) as string[];

  const filtered = filter === 'all' ? claims : claims.filter((c) => c.spec?.kind === filter);

  const bound = claims.filter((c) => c.status?.phase === 'Bound').length;
  const consumerCount = claims.reduce((n, c) => n + (c.spec?.consumers?.length ?? 0), 0);

  const tabs: { key: FilterTab; label: string }[] = [
    { key: 'all', label: `All (${claims.length})` },
    ...kinds.map((k) => ({
      key: k,
      label: `${k} (${claims.filter((c) => c.spec?.kind === k).length})`,
    })),
  ];

  async function handleDelete(name: string) {
    if (!confirm(`Delete ResourceClaim "${name}"?`)) return;
    setBusy(true);
    try {
      await kubeFetch(RESOURCE_CLAIMS_GVR, 'delete', { name });
    } finally {
      setBusy(false);
    }
  }

  async function handleResize() {
    if (!resizeTarget?.metadata?.name) return;
    setBusy(true);
    try {
      await kubeFetch<ResourceClaim>(RESOURCE_CLAIMS_GVR, 'patch', {
        name: resizeTarget.metadata.name,
        body: { spec: { size: resizeSize } },
        patchType: 'merge',
      });
      setResizeTarget(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6" data-testid="resources-page">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-gray-100">Resources</h2>
          <p className="text-sm text-gray-500">Provisioned ResourceClaims</p>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center rounded-lg border border-gray-800 bg-surface-0 p-0.5">
            <button
              onClick={() => setViewMode('grid')}
              className={`rounded-md p-1.5 transition-colors ${viewMode === 'grid' ? 'bg-brand-600/15 text-brand-400' : 'text-gray-500 hover:text-gray-300'}`}
              title="Grid view"
            >
              <LayoutGrid className="h-4 w-4" />
            </button>
            <button
              onClick={() => setViewMode('list')}
              className={`rounded-md p-1.5 transition-colors ${viewMode === 'list' ? 'bg-brand-600/15 text-brand-400' : 'text-gray-500 hover:text-gray-300'}`}
              title="List view"
            >
              <List className="h-4 w-4" />
            </button>
          </div>
          <Link
            to="/resources/provision"
            className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-500"
          >
            <Plus className="h-4 w-4" />
            Provision Resource
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Total Claims" value={claims.length} sub={`${bound} bound`} />
        <StatCard label="Bound" value={bound} sub={`${claims.length - bound} pending/failed`} />
        <StatCard label="Kinds" value={kinds.length} />
        <StatCard label="Consumers" value={consumerCount} sub="total connections" />
      </div>

      {tabs.length > 1 && (
        <div className="flex gap-1 rounded-lg border border-gray-800 bg-surface-0 p-1">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              onClick={() => setFilter(tab.key)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                filter === tab.key
                  ? 'bg-brand-600/15 text-brand-400'
                  : 'text-gray-400 hover:bg-surface-2 hover:text-gray-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}

      {filtered.length === 0 ? (
        <Card className="text-center py-12">
          <p className="text-gray-400">No ResourceClaims found</p>
          <Link to="/resources/provision" className="mt-2 inline-block text-sm text-brand-400 hover:text-brand-300">
            Provision your first resource
          </Link>
        </Card>
      ) : viewMode === 'grid' ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3" data-testid="resources-grid">
          {filtered.map((claim) => {
            const name = claim.metadata?.name ?? '—';
            const phase = claim.status?.phase;
            const sizes = classAllowedSizes.get(claim.spec?.resourceClassName ?? '') ?? [];
            return (
              <Card key={name}>
                <div className="flex items-start justify-between">
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate text-sm font-medium text-gray-200">{name}</h3>
                    <p className="mt-0.5 text-xs text-gray-500">{claim.spec?.kind}</p>
                  </div>
                  <div className="flex items-center gap-1.5 ml-2">
                    <Badge variant={phaseVariant(phase)}>{phase ?? 'Unknown'}</Badge>
                    {claim.spec?.size && <Badge variant="default">{claim.spec.size}</Badge>}
                  </div>
                </div>

                <div className="mt-3 space-y-1.5 text-xs">
                  {claim.spec?.resourceClassName && (
                    <div className="flex justify-between">
                      <span className="text-gray-500">Class</span>
                      <span className="text-gray-300">{claim.spec.resourceClassName}</span>
                    </div>
                  )}
                  {(claim.spec?.consumers?.length ?? 0) > 0 && (
                    <div className="flex justify-between">
                      <span className="text-gray-500">Consumers</span>
                      <span className="text-gray-300">{claim.spec!.consumers!.length}</span>
                    </div>
                  )}
                </div>

                {claim.status?.endpoint && (
                  <div className="mt-3 rounded-md bg-surface-2 px-3 py-2">
                    <p className="text-xs text-gray-500">Endpoint</p>
                    <p className="mt-0.5 truncate font-mono text-xs text-gray-300" title={claim.status.endpoint}>
                      {claim.status.endpoint}
                    </p>
                  </div>
                )}

                <div className="mt-3 flex items-center gap-2 border-t border-gray-800 pt-3">
                  {sizes.length > 0 && (
                    <button
                      onClick={() => { setResizeTarget(claim); setResizeSize(claim.spec?.size ?? sizes[0] ?? 'medium'); }}
                      className="inline-flex items-center gap-1 rounded-md bg-surface-2 px-2.5 py-1.5 text-xs text-gray-300 transition-colors hover:bg-blue-500/15 hover:text-blue-400"
                      title="Resize"
                    >
                      <ArrowUpDown className="h-3 w-3" />
                      Resize
                    </button>
                  )}
                  <button
                    disabled={busy}
                    onClick={() => handleDelete(name)}
                    className="ml-auto inline-flex items-center gap-1 rounded-md bg-surface-2 px-2.5 py-1.5 text-xs text-gray-300 transition-colors hover:bg-red-500/15 hover:text-red-400 disabled:opacity-40"
                    title="Delete"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </Card>
            );
          })}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-gray-800 bg-surface-1" data-testid="resources-list">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-800 bg-surface-0 text-xs text-gray-500">
                <th className="px-4 py-3 font-medium">Name</th>
                <th className="px-4 py-3 font-medium">Kind</th>
                <th className="px-4 py-3 font-medium">Class</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Size</th>
                <th className="px-4 py-3 font-medium">Consumers</th>
                <th className="px-4 py-3 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((claim) => {
                const name = claim.metadata?.name ?? '—';
                const phase = claim.status?.phase;
                const sizes = classAllowedSizes.get(claim.spec?.resourceClassName ?? '') ?? [];
                return (
                  <tr key={name} className="border-b border-gray-800/50 last:border-0 hover:bg-surface-2/50 transition-colors">
                    <td className="px-4 py-3 font-medium text-gray-200">{name}</td>
                    <td className="px-4 py-3 text-gray-400">{claim.spec?.kind ?? '—'}</td>
                    <td className="px-4 py-3 text-gray-400">{claim.spec?.resourceClassName ?? '—'}</td>
                    <td className="px-4 py-3"><Badge variant={phaseVariant(phase)}>{phase ?? 'Unknown'}</Badge></td>
                    <td className="px-4 py-3 text-gray-400">{claim.spec?.size ?? '—'}</td>
                    <td className="px-4 py-3 text-gray-400">{claim.spec?.consumers?.length ?? 0}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1.5">
                        {sizes.length > 0 && (
                          <button
                            onClick={() => { setResizeTarget(claim); setResizeSize(claim.spec?.size ?? sizes[0] ?? 'medium'); }}
                            className="inline-flex items-center gap-1 rounded-md bg-surface-2 px-2 py-1 text-xs text-gray-300 transition-colors hover:bg-blue-500/15 hover:text-blue-400"
                            title="Resize"
                          >
                            <ArrowUpDown className="h-3 w-3" />
                          </button>
                        )}
                        <button
                          disabled={busy}
                          onClick={() => handleDelete(name)}
                          className="inline-flex items-center gap-1 rounded-md bg-surface-2 px-2 py-1 text-xs text-gray-300 transition-colors hover:bg-red-500/15 hover:text-red-400 disabled:opacity-40"
                          title="Delete"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {resizeTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setResizeTarget(null)}>
          <div
            className="w-full max-w-md rounded-xl border border-gray-800 bg-surface-1 p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-gray-100">Resize {resizeTarget.metadata?.name}</h3>
            <p className="mt-1 text-sm text-gray-500">
              Current size: <span className="text-gray-300">{resizeTarget.spec?.size ?? '—'}</span>
            </p>
            {(() => {
              const sizes = classAllowedSizes.get(resizeTarget.spec?.resourceClassName ?? '') ?? [];
              return sizes.length > 0 ? (
                <div className="mt-4 flex flex-wrap gap-2">
                  {sizes.map((s) => (
                    <button
                      key={s}
                      onClick={() => setResizeSize(s)}
                      className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                        resizeSize === s
                          ? 'border-brand-500 bg-brand-600/15 text-brand-400'
                          : 'border-gray-700 bg-surface-2 text-gray-400 hover:border-gray-600'
                      }`}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              ) : (
                <input
                  className="mt-4 w-full rounded-md border border-gray-700 bg-surface-2 px-3 py-2 text-sm text-gray-200"
                  value={resizeSize}
                  onChange={(e) => setResizeSize(e.target.value)}
                  placeholder="e.g. small, medium, large"
                />
              );
            })()}
            <div className="mt-5 flex justify-end gap-3">
              <button onClick={() => setResizeTarget(null)} className="rounded-md px-4 py-2 text-sm text-gray-400 hover:text-gray-200">
                Cancel
              </button>
              <button
                onClick={handleResize}
                disabled={busy || resizeSize === resizeTarget.spec?.size}
                className="rounded-md bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Resize
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
