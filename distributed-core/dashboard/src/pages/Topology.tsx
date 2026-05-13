import { useEffect, useMemo, useRef } from 'react';
import { Card } from '../components/Card';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';

const CLUSTER_MEMBERS_GVR = { group: 'distributed-core.dev', version: 'v1alpha1', resource: 'clustermembers' };

interface ClusterMember {
  metadata: { name?: string; resourceVersion?: string };
  spec: { address: string; role: 'leader' | 'follower' | 'observer'; zone?: string };
  status?: { state?: 'Ready' | 'NotReady' | 'Unknown' };
}

interface TopologyData {
  nodes: { id: string; role: string; status: string }[];
  edges: { from: string; to: string }[];
  zones: { name: string; nodeCount: number }[];
  summary: { totalNodes: number; aliveNodes: number };
}

function buildTopology(members: ClusterMember[]): TopologyData {
  const nodes = members.map((cm) => ({
    id: cm.metadata.name ?? '',
    role: cm.spec.role,
    status: cm.status?.state === 'Ready' ? 'ALIVE' : 'DEAD',
  }));

  // Edges: leader → each follower/observer
  const leaders = nodes.filter((n) => n.role === 'leader');
  const followers = nodes.filter((n) => n.role !== 'leader');
  const edges: { from: string; to: string }[] = [];
  for (const l of leaders) {
    for (const f of followers) {
      edges.push({ from: l.id, to: f.id });
    }
  }

  // Zones: group by spec.zone
  const zoneMap = new Map<string, number>();
  for (const cm of members) {
    const z = cm.spec.zone ?? '(default)';
    zoneMap.set(z, (zoneMap.get(z) ?? 0) + 1);
  }
  const zones = [...zoneMap.entries()].map(([name, nodeCount]) => ({ name, nodeCount }));

  const aliveNodes = nodes.filter((n) => n.status === 'ALIVE').length;
  return { nodes, edges, zones, summary: { totalNodes: nodes.length, aliveNodes } };
}

export function TopologyPage() {
  const { items: clusterMembers, loading } = useKubeListWatch<ClusterMember>(CLUSTER_MEMBERS_GVR);
  const data = useMemo(() => buildTopology(clusterMembers), [clusterMembers]);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (canvasRef.current) drawTopo(canvasRef.current, data);
  }, [data]);

  if (loading) return <LoadingSpinner />;

  return (
    <div className="space-y-6" data-testid="topology-page">
      <div><h2 className="text-lg font-semibold text-gray-100">Cluster Topology</h2></div>
      <Card className="overflow-hidden p-0">
        <canvas ref={canvasRef} width={900} height={500} className="w-full" style={{ height: 500 }} data-testid="topology-canvas" />
      </Card>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" data-testid="topology-stats">
        <Card><p className="text-xs text-gray-500 uppercase">Nodes</p><p className="text-xl font-bold text-gray-100">{data.summary.totalNodes}</p></Card>
        <Card><p className="text-xs text-gray-500 uppercase">Alive</p><p className="text-xl font-bold text-emerald-400">{data.summary.aliveNodes}</p></Card>
        <Card><p className="text-xs text-gray-500 uppercase">Zones</p><p className="text-xl font-bold text-gray-100">{data.zones.length}</p></Card>
        <Card><p className="text-xs text-gray-500 uppercase">Edges</p><p className="text-xl font-bold text-gray-100">{data.edges.length}</p></Card>
      </div>
    </div>
  );
}

function drawTopo(canvas: HTMLCanvasElement, data: TopologyData) {
  const ctx = canvas.getContext('2d'); if (!ctx) return;
  const w = canvas.width, h = canvas.height; ctx.clearRect(0, 0, w, h);
  const pos = new Map<string, { x: number; y: number }>();
  const n = data.nodes.length || 1;
  data.nodes.forEach((node, i) => { const a = (2 * Math.PI * i) / n - Math.PI / 2; pos.set(node.id, { x: w / 2 + w * 0.35 * Math.cos(a), y: h / 2 + h * 0.38 * Math.sin(a) }); });
  ctx.strokeStyle = '#374151'; ctx.lineWidth = 1;
  for (const e of data.edges) { const f = pos.get(e.from); const t = pos.get(e.to); if (f && t) { ctx.beginPath(); ctx.moveTo(f.x, f.y); ctx.lineTo(t.x, t.y); ctx.stroke(); } }
  for (const node of data.nodes) { const p = pos.get(node.id); if (!p) continue; ctx.beginPath(); ctx.arc(p.x, p.y, 12, 0, 2 * Math.PI); ctx.fillStyle = node.status === 'ALIVE' ? '#10b981' : '#ef4444'; ctx.fill(); ctx.fillStyle = '#e5e7eb'; ctx.font = '11px sans-serif'; ctx.textAlign = 'center'; ctx.fillText(node.id.slice(0, 8), p.x, p.y + 24); }
}
