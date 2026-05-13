import { useMemo } from 'react';
import { Badge } from '../components/Badge';
import { Card } from '../components/Card';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';

const NODES_GVR = { group: '', version: 'v1', resource: 'nodes' };
const CLUSTER_MEMBERS_GVR = { group: 'distributed-core.dev', version: 'v1alpha1', resource: 'clustermembers' };

interface K8sNode {
  metadata: { name?: string; labels?: Record<string, string>; resourceVersion?: string };
  spec?: { taints?: Array<{ key: string; effect: string }> };
  status?: {
    addresses?: Array<{ type: string; address: string }>;
    conditions?: Array<{ type: string; status: string }>;
  };
}

interface ClusterMember {
  metadata: { name?: string; resourceVersion?: string };
  spec: { address: string; role: 'leader' | 'follower' | 'observer'; zone?: string };
  status?: { state?: 'Ready' | 'NotReady' | 'Unknown' };
}

const roleVariant: Record<string, 'warning' | 'info' | 'default'> = {
  leader: 'warning',
  follower: 'info',
  observer: 'default',
};

export function NodesPage() {
  const { items: k8sNodes, loading: nodesLoading, error: nodesError } = useKubeListWatch<K8sNode>(NODES_GVR);
  const { items: clusterMembers, loading: cmLoading } = useKubeListWatch<ClusterMember>(CLUSTER_MEMBERS_GVR);

  const membersByName = useMemo(() => {
    const map = new Map<string, ClusterMember>();
    for (const cm of clusterMembers) {
      if (cm.metadata.name) map.set(cm.metadata.name, cm);
    }
    return map;
  }, [clusterMembers]);

  if (nodesLoading || cmLoading) return <LoadingSpinner />;
  if (nodesError) return (
    <div className="rounded-lg border border-red-800 bg-red-950/30 p-4 text-sm text-red-400">
      Error loading nodes: {nodesError.message}
    </div>
  );

  return (
    <div className="space-y-6" data-testid="nodes-page">
      <div>
        <h2 className="text-lg font-semibold text-gray-100">Nodes</h2>
        <p className="text-sm text-gray-500">{k8sNodes.length} cluster members</p>
      </div>
      <Card className="overflow-hidden p-0">
        <table className="w-full text-left text-sm" data-testid="nodes-table">
          <thead>
            <tr className="border-b border-gray-800 text-xs uppercase text-gray-500">
              <th className="px-5 py-3">Node</th>
              <th className="px-5 py-3">Role</th>
              <th className="px-5 py-3">Address</th>
              <th className="px-5 py-3">Zone</th>
              <th className="px-5 py-3">Status</th>
              <th className="px-5 py-3">Taints</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/50">
            {k8sNodes.map((node) => {
              const name = node.metadata.name ?? '(unknown)';
              const cm = membersByName.get(name);
              const state = cm?.status?.state ?? 'Unknown';
              const role = cm?.spec?.role
                ?? (node.metadata.labels?.['node-role.kubernetes.io/control-plane'] !== undefined ? 'leader' : 'observer');
              const address = cm?.spec?.address
                ?? node.status?.addresses?.find((a) => a.type === 'InternalIP')?.address
                ?? '—';
              const zone = cm?.spec?.zone
                ?? node.metadata.labels?.['topology.kubernetes.io/zone']
                ?? '—';
              const taints = node.spec?.taints ?? [];
              const k8sReady = node.status?.conditions?.find((c) => c.type === 'Ready')?.status;
              const isAlive = state === 'Ready' || (state === 'Unknown' && k8sReady === 'True');

              return (
                <tr key={name} className="hover:bg-surface-2" data-testid="node-row">
                  <td className="px-5 py-3 font-mono text-xs text-gray-300">{name}</td>
                  <td className="px-5 py-3">
                    <Badge variant={roleVariant[role] ?? 'default'}>{role}</Badge>
                  </td>
                  <td className="px-5 py-3 text-gray-400">{address}</td>
                  <td className="px-5 py-3 text-gray-400">{zone}</td>
                  <td className="px-5 py-3">
                    <Badge variant={isAlive ? 'success' : 'danger'}>{state}</Badge>
                  </td>
                  <td className="px-5 py-3 text-gray-500 text-xs">
                    {taints.length === 0
                      ? '—'
                      : taints.map((t) => `${t.key}:${t.effect}`).join(', ')}
                  </td>
                </tr>
              );
            })}
            {k8sNodes.length === 0 && (
              <tr>
                <td colSpan={6} className="px-5 py-8 text-center text-sm text-gray-500">
                  No nodes found
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
