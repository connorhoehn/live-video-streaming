import { StatCard } from '../components/Card';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { type GroupVersionResource } from '../lib/kube/client';
import { Server, Layers, Boxes } from 'lucide-react';

// ---------------------------------------------------------------------------
// GVRs for the three CRD kinds shown on the Overview
// ---------------------------------------------------------------------------

const APPLICATIONS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'applications',
};

const CLUSTER_MEMBERS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'clustermembers',
};

const WORKLOADS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'workloads',
};

// ---------------------------------------------------------------------------
// Minimal CR shapes — only the fields the Overview actually reads
// ---------------------------------------------------------------------------

interface ClusterMember {
  metadata?: { name?: string };
  status?: { state?: string };
}

interface Application {
  metadata?: { name?: string };
  status?: { phase?: string };
}

interface Workload {
  metadata?: { name?: string };
  status?: { phase?: string };
}

// ---------------------------------------------------------------------------
// OverviewPage
// ---------------------------------------------------------------------------

export function OverviewPage() {
  const { items: members, loading: membersLoading } = useKubeListWatch<ClusterMember>(CLUSTER_MEMBERS_GVR);
  const { items: apps, loading: appsLoading } = useKubeListWatch<Application>(APPLICATIONS_GVR);
  const { items: workloads, loading: workloadsLoading } = useKubeListWatch<Workload>(WORKLOADS_GVR);

  const loading = membersLoading && apps.length === 0 && members.length === 0;
  if (loading) return <LoadingSpinner />;

  const readyMembers = members.filter((m) => m.status?.state === 'Ready').length;
  const clusterStatus = members.length === 0 ? 'unknown' : readyMembers === members.length ? 'healthy' : 'degraded';

  return (
    <div className="space-y-6" data-testid="overview-page">
      <div>
        <h2 className="text-lg font-semibold text-gray-100">Cluster Overview</h2>
        <p className="text-sm text-gray-500">Real-time cluster health and status</p>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="stat-cards">
        <StatCard
          label="Status"
          value={clusterStatus}
          sub={`${readyMembers} / ${members.length} members ready`}
        />
        <StatCard
          label="Members"
          value={membersLoading ? '…' : members.length}
          sub={`${readyMembers} ready`}
        />
        <StatCard
          label="Applications"
          value={appsLoading ? '…' : apps.length}
          sub="registered Application CRs"
        />
        <StatCard
          label="Workloads"
          value={workloadsLoading ? '…' : workloads.length}
          sub={`${workloads.filter((w) => w.status?.phase === 'Running').length} running`}
        />
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3" data-testid="quick-links">
        <QuickLink icon={<Server className="h-5 w-5" />} label="Members" href="/nodes" desc="View all cluster members" />
        <QuickLink icon={<Layers className="h-5 w-5" />} label="Applications" href="/applications" desc="Registered Application CRs" />
        <QuickLink icon={<Boxes className="h-5 w-5" />} label="Workloads" href="/workloads" desc="Active Workload CRs" />
      </div>
    </div>
  );
}

function QuickLink({ icon, label, href, desc }: { icon: React.ReactNode; label: string; href: string; desc: string }) {
  return (
    <a
      href={href}
      className="flex items-center gap-4 rounded-xl border border-gray-800 bg-surface-1 p-4 hover:border-brand-600/40 hover:bg-surface-2"
    >
      <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-brand-600/15 text-brand-400">
        {icon}
      </div>
      <div>
        <p className="text-sm font-medium text-gray-200">{label}</p>
        <p className="text-xs text-gray-500">{desc}</p>
      </div>
    </a>
  );
}
