// Nodes tab (was Mesh) — card per SFU pod with health stats, plus a
// "Register external node" form, kubectl scale helper, and Preview/Prune
// stale buttons that hit the cleanup admin endpoints.

import { useCallback, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import { ApiError, api, proxyFetch, type CleanupReport, type NodeHealth, type NodeInfo } from '../../lib/api';
import { usePolling } from '../../hooks/usePolling';
import { useUI } from '../../components/UIProvider';

interface NodeCard {
  node: NodeInfo;
  health: NodeHealth | null;
  pipeCount: number;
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

async function fetchNodes(): Promise<NodeCard[]> {
  const nodes = await api.listNodes();
  return Promise.all(nodes.map(async n => {
    const id = n.id || n.nodeId || 'unknown';
    const [health, pipes] = await Promise.all([
      proxyFetch<NodeHealth>(id, '/api/health'),
      proxyFetch<unknown>(id, '/api/mesh/pipe/producers'),
    ]);
    let pipeCount = 0;
    if (Array.isArray(pipes)) pipeCount = pipes.length;
    else if (pipes && typeof pipes === 'object' && Array.isArray((pipes as { producers?: unknown[] }).producers)) {
      pipeCount = (pipes as { producers: unknown[] }).producers.length;
    }
    return { node: n, health, pipeCount };
  }));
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

  return (
    <>
      <div className="dash-toolbar">
        <span className="muted">Node health polled every 3s via /api/health and /api/mesh/pipe/producers.</span>
        <span className="grow" />
        <Button variant="ghost" size="sm" disabled={busy === 'dry'} onClick={() => void dryRun()} title="Preview what Prune would remove">
          {busy === 'dry' ? <span className="spinner" /> : null}Preview stale
        </Button>
        <Button variant="danger" size="sm" disabled={busy === 'prune'} onClick={() => void prune()} title="Remove stale node + recording entries from Redis">
          {busy === 'prune' ? <span className="spinner" /> : null}Prune now
        </Button>
      </div>

      {error ? (
        <div className="empty-state"><h3>Discovery failed</h3><p>{error.message}</p></div>
      ) : cards.length === 0 ? (
        <div className="empty-state"><h3>No SFU nodes discovered</h3><p>Cluster may still be starting up.</p></div>
      ) : (
        <div className="cards">
          {cards.map(({ node, health, pipeCount }) => {
            const id = node.id || node.nodeId || 'unknown';
            const host = node.host || node.address || 'unknown';
            const port = node.port || 3001;
            const t = health?.transports || {};
            return (
              <div className="card" key={id}>
                <h4>{id} <span className={`tag ${health ? 'green' : 'yellow'}`}>{health ? 'up' : 'unreachable'}</span></h4>
                <div className="muted mono" style={{ marginBottom: 6 }}>{host}:{port}</div>
                <div className="stat"><span>producers</span><span>{t.producers ?? '–'}</span></div>
                <div className="stat"><span>consumers</span><span>{t.consumers ?? '–'}</span></div>
                <div className="stat"><span>transports</span><span>{t.transports ?? '–'}</span></div>
                <div className="stat"><span>pipe producers</span><span>{pipeCount}</span></div>
                <div className="stat"><span>cpu</span><span>{health ? String(health.cpu) : '–'}</span></div>
                <div className="stat"><span>memory</span><span>{health ? String(health.memory) : '–'}</span></div>
              </div>
            );
          })}
        </div>
      )}

      {report ? <pre className="cleanup-report">{report}</pre> : null}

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
    <div className="card" style={{ flex: 1, minWidth: 300, maxWidth: 460 }}>
      <h4>Register External Node</h4>
      <p className="muted" style={{ fontSize: 12, margin: '4px 0 10px' }}>
        Manually register a standalone SFU node not managed by Kubernetes. It will appear in the node list above.
      </p>
      <div className="kv">
        <label>Node ID</label>
        <input
          placeholder="sfu-ext-1"
          value={nodeId}
          onChange={e => setNodeId(e.target.value)}
          onBlur={() => { if (nodeId.trim() && !port) void detect(); }}
        />
        <label>Port</label>
        <div className="field-row">
          <input
            type="number"
            placeholder="auto"
            style={{ maxWidth: 90 }}
            value={port}
            onChange={e => setPort(e.target.value)}
            readOnly={portReadonly}
          />
          <Button variant="ghost" size="sm" disabled={busy === 'detect'} onClick={() => void detect()} title="Auto-detect port by probing the node">
            {busy === 'detect' ? <span className="spinner" /> : null}Detect
          </Button>
        </div>
        <label></label>
        <div>
          <Button variant="primary" size="sm" disabled={busy === 'register'} onClick={() => void register()}>
            {busy === 'register' ? <span className="spinner" /> : null}Register
          </Button>
          <span className="error-text" style={{ marginLeft: 8 }}>{err}</span>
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
    <div className="card" style={{ flex: 1, minWidth: 300, maxWidth: 520 }}>
      <h4>Scale Cluster (kubectl)</h4>
      <p className="muted" style={{ fontSize: 12, margin: '4px 0 10px' }}>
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
