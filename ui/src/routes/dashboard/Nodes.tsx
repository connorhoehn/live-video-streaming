// Nodes tab (was Mesh) — card per SFU pod with health stats, plus a
// "Register external node" form, kubectl scale helper, and Preview/Prune
// stale buttons that hit the cleanup admin endpoints.

import { useCallback, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '@connorhoehn/ui-components/shared';
import { ApiError, api, proxyFetch, type CleanupReport, type NodeHealth, type NodeInfo } from '../../lib/api';
import { usePolling } from '../../hooks/usePolling';
import { useUI } from '../../components/UIProvider';

interface NodeCard {
  node: NodeInfo;
  health: NodeHealth | null;
  pipeCount: number;
}

// Number of SFU pods Tilt port-forwards in local dev (see Tiltfile
// sfu-port-forwards local_resource — `for ord in 0 1 2`). HPA can scale
// the StatefulSet beyond this; those higher-ordinal pods are REAL
// (live in the cluster) but unreachable from the browser because Tilt
// only forwards the first three. The "no-forward" badge in the UI
// flags them so the operator knows clicking "Open" wouldn't work,
// without misclassifying them as dead.
const LOCAL_FORWARDED_POD_COUNT = 3;

/**
 * Build a host-side URL to reach a specific SFU pod directly.
 *
 * Local dev: each pod has its own kubectl port-forward at a staggered
 * port (sfu-0 → 3901, sfu-1 → 3911, sfu-2 → 3921), so the user can
 * open `http://localhost:39N1/ui/` to drive any specific pod from
 * the browser. Returns null for non-staggered deployments (cloud,
 * single-pod) where the convention doesn't apply.
 *
 * Also returns null for ghost membership entries (sfu-N where N is
 * beyond the forwarded range) so the UI doesn't offer broken links.
 */
function directUrlForPod(nodeId: string): string | null {
  if (typeof window === 'undefined') return null;
  if (window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') return null;
  const m = String(nodeId).match(/^sfu-(\d+)$/);
  if (!m) return null;
  const ordinal = parseInt(m[1], 10);
  if (ordinal >= LOCAL_FORWARDED_POD_COUNT) return null;
  const port = 3901 + ordinal * 10;
  return `http://localhost:${port}/ui/`;
}

/**
 * Heuristic: does this node lack a host-side port-forward in this dev setup?
 *
 * Higher-ordinal SFU pods (sfu-3+) typically come from HPA scale-up. They
 * are real, working pods inside the cluster — just not reachable from the
 * laptop's browser because Tilt's sfu-port-forwards local_resource only
 * forwards the first LOCAL_FORWARDED_POD_COUNT pods. The "no-forward"
 * badge informs the operator that "Open this pod" wouldn't work, without
 * implying the pod itself is unhealthy.
 *
 * (Earlier versions called this "ghost" assuming stale dcore membership;
 * the 2026-05-14 load-baseline soak showed HPA actually scales beyond 3
 * pods, so the prior name was misleading.)
 */
function lacksPortForward(nodeId: string): boolean {
  if (typeof window === 'undefined') return false;
  if (window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') return false;
  const m = String(nodeId).match(/^sfu-(\d+)$/);
  if (!m) return false;
  return parseInt(m[1], 10) >= LOCAL_FORWARDED_POD_COUNT;
}

function formatCleanupReport(data: CleanupReport): string {
  const lines: string[] = [];
  if (data.stale_nodes) {
    lines.push(`Stale nodes  → ${data.stale_nodes.removed.length} removable`);
    for (const n of data.stale_nodes.removed) lines.push(`  - ${n.nodeId}  (${Math.round(n.ageSec)}s old)`);
    lines.push(`Kept          → ${data.stale_nodes.kept.length}`);
  }
  if (data.nodes) {
    lines.push(`Nodes pruned → ${data.nodes.removed.length}`);
    for (const n of data.nodes.removed) lines.push(`  - ${n.nodeId}`);
  }
  if (data.orphan_recordings || data.recordings) {
    const r = data.orphan_recordings || data.recordings?.removed || [];
    lines.push(`Orphaned recordings → ${r.length}`);
    for (const o of r) lines.push(`  - ${o.arn || ''} / ${o.recordingId || ''}`);
  }
  return lines.join('\n') || '(nothing to clean up)';
}

// For the self node, call APIs directly instead of routing through the proxy
// (the proxy requires cluster coordination to resolve the node, which may not
// be connected in single-pod dev or when the node is the one serving the request).
async function fetchNodeData(n: NodeInfo): Promise<NodeCard> {
  const id = n.id || n.nodeId || 'unknown';
  let health: NodeHealth | null;
  let pipes: unknown;

  if (n.self) {
    // Self node: call local endpoints directly
    const [h, p] = await Promise.all([
      fetch('/api/health', { headers: { Authorization: `Bearer ${localStorage.getItem('admin-bearer') || 'admin'}` } })
        .then(r => r.ok ? r.json() as Promise<NodeHealth> : null).catch(() => null),
      fetch('/api/mesh/pipe/producers', { headers: { Authorization: `Bearer ${localStorage.getItem('admin-bearer') || 'admin'}` } })
        .then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    health = h;
    pipes = p;
  } else {
    [health, pipes] = await Promise.all([
      proxyFetch<NodeHealth>(id, '/api/health'),
      proxyFetch<unknown>(id, '/api/mesh/pipe/producers'),
    ]);
  }

  let pipeCount = 0;
  if (Array.isArray(pipes)) pipeCount = pipes.length;
  else if (pipes && typeof pipes === 'object' && Array.isArray((pipes as { producers?: unknown[] }).producers)) {
    pipeCount = (pipes as { producers: unknown[] }).producers.length;
  }
  return { node: n, health, pipeCount };
}

async function fetchNodes(): Promise<NodeCard[]> {
  const nodes = await api.listNodes();
  return Promise.all(nodes.map(fetchNodeData));
}

export function Nodes() {
  const { notify, confirmAction } = useUI();
  const fetcher = useCallback(() => fetchNodes(), []);
  const { data, error, refresh } = usePolling<NodeCard[]>(fetcher, 3000);
  const cards = data || [];

  const [report, setReport] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function dryRun() {
    setBusy('dry');
    try {
      const r = await api.cleanupDryRun();
      setReport(formatCleanupReport(r));
      notify('Preview done — nothing changed.', 'info');
    } catch (e) { notify('Cleanup preview: ' + (e as Error).message, 'error'); }
    finally { setBusy(null); }
  }
  async function prune() {
    if (!(await confirmAction({
      title: 'Prune stale state?',
      body: 'Removes stale node entries + recording metadata whose MP4 files no longer exist on disk. Safe to run repeatedly.',
      destructive: true,
    }))) return;
    setBusy('prune');
    try {
      const r = await api.cleanupAll();
      setReport(formatCleanupReport(r));
      notify('Cleanup complete.', 'success');
      void refresh();
    } catch (e) { notify('Cleanup: ' + (e as Error).message, 'error'); }
    finally { setBusy(null); }
  }

  const emptyState = 'py-10 px-5 text-center text-[var(--muted)] bg-[var(--panel)] border border-[var(--border)] rounded-md';

  return (
    <>
      <div className="flex gap-2 mb-3 items-center flex-wrap">
        <span className="text-[var(--muted)] text-xs">Node health polled every 3s via /api/health and /api/mesh/pipe/producers.</span>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" disabled={busy === 'dry'} onClick={() => void dryRun()} title="Preview what Prune would remove">
          {busy === 'dry' ? <span className="inline-block w-3 h-3 border-2 border-current border-r-transparent rounded-full animate-spin" /> : null}Preview stale
        </Button>
        <Button variant="danger" size="sm" disabled={busy === 'prune'} onClick={() => void prune()} title="Remove stale node + recording entries from Redis">
          {busy === 'prune' ? <span className="inline-block w-3 h-3 border-2 border-current border-r-transparent rounded-full animate-spin" /> : null}Prune now
        </Button>
      </div>

      {error ? (
        <div className={emptyState}><h3 className="m-0 mb-1.5 text-[var(--text)] text-base font-semibold">Discovery failed</h3><p className="m-0">{error.message}</p></div>
      ) : cards.length === 0 ? (
        <div className={emptyState}><h3 className="m-0 mb-1.5 text-[var(--text)] text-base font-semibold">No SFU nodes discovered</h3><p className="m-0">Cluster may still be starting up.</p></div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
          {cards.map(({ node, health, pipeCount }) => {
            const id = node.id || node.nodeId || 'unknown';
            const host = node.host || node.address || 'unknown';
            const port = node.port || 3001;
            const t = health?.transports || {};
            const tagClass = health
              ? 'inline-block px-1.5 py-px bg-[var(--panel2)] border border-[#1d4029] rounded-[3px] text-[11px] text-[var(--green)]'
              : 'inline-block px-1.5 py-px bg-[var(--panel2)] border border-[#5a4310] rounded-[3px] text-[11px] text-[var(--yellow)]';
            const direct = directUrlForPod(id);
            const noForward = lacksPortForward(id);
            // Highlight the card representing the pod currently serving this UI session.
            const isCurrent = direct && typeof window !== 'undefined'
              && window.location.port === String(3901 + parseInt(id.match(/^sfu-(\d+)$/)?.[1] || '-1', 10) * 10);
            return (
              <div
                className={`bg-[var(--panel)] border ${isCurrent ? 'border-[var(--accent)]' : 'border-[var(--border)]'} rounded-md p-3 ${noForward ? 'opacity-75' : ''}`}
                key={id}
              >
                <h4 className="m-0 mb-2 text-sm flex items-center gap-2 flex-wrap">
                  <Link to={`/nodes/${id}`} className="text-inherit no-underline hover:text-[var(--accent)]">{id}</Link>
                  <span className={tagClass}>{health ? 'up' : 'unreachable'}</span>
                  {isCurrent ? <span className="inline-block px-1.5 py-px bg-[var(--accent)] text-black rounded-[3px] text-[10px] font-semibold">this pod</span> : null}
                  {noForward ? (
                    <span
                      className="inline-block px-1.5 py-px bg-[var(--panel2)] border border-[#5a4310] rounded-[3px] text-[10px] text-[var(--yellow)]"
                      title="Real cluster pod (typically HPA-scaled) but no kubectl port-forward in this dev setup — only the first 3 pods get host-side ports. Production deployments with a real LB route to this pod normally."
                    >
                      no-forward
                    </span>
                  ) : null}
                </h4>
                <div className="text-[var(--muted)] font-mono text-xs mb-1.5">{host}:{port}</div>
                {[['producers', t.producers], ['consumers', t.consumers], ['transports', t.transports], ['pipe producers', pipeCount], ['cpu', health ? String(health.cpu) : '–'], ['memory', health ? String(health.memory) : '–']].map(([label, val]) => (
                  <div className="flex justify-between py-0.5 text-[13px]" key={label as string}><span className="text-[var(--muted)]">{label}</span><span>{val ?? '–'}</span></div>
                ))}
                {direct && !isCurrent ? (
                  <a
                    href={direct}
                    className="mt-2 inline-block text-xs px-2 py-1 bg-[var(--panel2)] border border-[var(--border)] rounded text-[var(--text)] no-underline hover:bg-[var(--row-hover)]"
                    title={`Open the UI bound to ${id} via its dedicated port-forward (${direct}). WHEP / WHIP requests from that tab land on this pod directly — useful for testing cross-pod fan-out.`}
                  >
                    Open this pod →
                  </a>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {report ? <pre className="mt-3 whitespace-pre-wrap p-2.5 border border-[var(--border)] rounded text-xs font-mono text-[var(--muted)]">{report}</pre> : null}

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 20 }}>
        <RegisterExternalNode onRegistered={() => void refresh()} />
        <ScaleClusterCard />
      </div>
    </>
  );
}

function RegisterExternalNode({ onRegistered }: { onRegistered: () => void }) {
  const { notify } = useUI();
  const [nodeId, setNodeId] = useState('');
  const [port, setPort] = useState('');
  const [portReadonly, setPortReadonly] = useState(true);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<'detect' | 'register' | null>(null);

  async function detect() {
    setErr('');
    if (!nodeId.trim()) { setErr('Enter a node ID first'); return; }
    setBusy('detect');
    try {
      const nodes = await api.listNodes().catch(() => [] as NodeInfo[]);
      const existing = nodes.find(n => (n.id || n.nodeId) === nodeId.trim());
      if (existing && existing.port) {
        setPort(String(existing.port));
        notify(`Port ${existing.port} found in registry`, 'success');
        return;
      }
      const result = await api.probeNode(nodeId.trim());
      setPort(String(result.port));
      notify(`Port ${result.port} detected (${result.source})`, 'success');
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setErr('No port detected — enter manually');
        setPortReadonly(false);
      } else {
        notify('Port detection: ' + (e as Error).message, 'error');
      }
    } finally { setBusy(null); }
  }

  async function register() {
    setErr('');
    const id = nodeId.trim();
    const p = parseInt(port, 10);
    if (!id) { setErr('Node ID required'); return; }
    if (!p) { setErr('Click Detect to find the port first'); return; }
    setBusy('register');
    try {
      await api.registerSfu(id, p);
      notify(`Node "${id}" registered on port ${p}`, 'success');
      setNodeId(''); setPort(''); setPortReadonly(true);
      setTimeout(onRegistered, 500);
    } catch (e) { notify('Register node: ' + (e as Error).message, 'error'); }
    finally { setBusy(null); }
  }

  return (
    <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3 flex-1 min-w-[300px] max-w-[460px]">
      <h4 className="m-0 mb-2 text-sm">Register External Node</h4>
      <p className="text-[var(--muted)] text-xs my-1 mb-2.5">
        Manually register a standalone SFU node not managed by Kubernetes. It will appear in the node list above.
      </p>
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 items-center text-[13px]">
        <label>Node ID</label>
        <input
          placeholder="sfu-ext-1"
          value={nodeId}
          onChange={e => setNodeId(e.target.value)}
          onBlur={() => { if (nodeId.trim() && !port) void detect(); }}
        />
        <label>Port</label>
        <div className="flex gap-2 items-center">
          <input
            type="number"
            placeholder="auto"
            style={{ maxWidth: 90 }}
            value={port}
            onChange={e => setPort(e.target.value)}
            readOnly={portReadonly}
          />
          <Button variant="ghost" size="sm" disabled={busy === 'detect'} onClick={() => void detect()} title="Auto-detect port by probing the node">
            {busy === 'detect' ? <span className="inline-block w-3 h-3 border-2 border-current border-r-transparent rounded-full animate-spin" /> : null}Detect
          </Button>
        </div>
        <label></label>
        <div>
          <Button variant="primary" size="sm" disabled={busy === 'register'} onClick={() => void register()}>
            {busy === 'register' ? <span className="inline-block w-3 h-3 border-2 border-current border-r-transparent rounded-full animate-spin" /> : null}Register
          </Button>
          <span className="text-[var(--red)] text-xs min-h-3.5 ml-2">{err}</span>
        </div>
      </div>
    </div>
  );
}

function ScaleClusterCard() {
  const { notify } = useUI();
  const [replicas, setReplicas] = useState(3);
  const cmd = `kubectl -n live-streaming scale statefulset/sfu --replicas=${Math.max(1, replicas || 1)}`;

  async function copy() {
    try { await navigator.clipboard.writeText(cmd); notify('Copied to clipboard', 'success'); }
    catch { notify('Copy failed', 'error'); }
  }

  return (
    <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3 flex-1 min-w-[300px] max-w-[520px]">
      <h4 className="m-0 mb-2 text-sm">Scale Cluster (kubectl)</h4>
      <p className="text-[var(--muted)] text-xs my-1 mb-2.5">
        New pods self-register with Redis on startup. Adjust replica count and copy the command to run in your terminal.
      </p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <label style={{ color: 'var(--muted)', fontSize: 13, whiteSpace: 'nowrap' }}>Replicas:</label>
        <input
          type="number" min={1} max={20}
          value={replicas}
          onChange={e => setReplicas(parseInt(e.target.value, 10) || 1)}
          style={{ width: 64 }}
        />
        <Button variant="ghost" size="sm" onClick={() => void copy()}>Copy command</Button>
      </div>
      <code style={{ display: 'block', marginTop: 10, fontSize: 11, color: 'var(--muted)', wordBreak: 'break-all', lineHeight: 1.6 }}>
        {cmd}
      </code>
    </div>
  );
}
