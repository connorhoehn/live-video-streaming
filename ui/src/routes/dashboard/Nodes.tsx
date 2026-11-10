// Nodes tab (was Mesh) — card per SFU pod with health stats, plus a
// "Register external node" form, kubectl scale helper, and Preview/Prune
// stale buttons that hit the cleanup admin endpoints.

import { useCallback, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  CollectionPage,
  DataTable,
  Button,
  Chip,
  StatusPill,
  Link,
  Text,
  Inline,
  Spinner,
  SectionStack,
  PageSection,
  ErrorState,
  CodeBlock,
  FormField,
  FormRow,
  Input,
  NumberInput,
  InlineAlert,
} from '@connorhoehn/ui-components/shared';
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
  const navigate = useNavigate();
  const fetcher = useCallback(() => fetchNodes(), []);
  const { data, error, loading, refresh } = usePolling<NodeCard[]>(fetcher, 3000);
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

  const nodeId = (c: NodeCard) => c.node.id || c.node.nodeId || 'unknown';
  // The pod currently serving this UI session.
  const isCurrent = (id: string) => directUrlForPod(id) !== null && typeof window !== 'undefined'
    && window.location.port === String(3901 + parseInt(id.match(/^sfu-(\d+)$/)?.[1] || '-1', 10) * 10);
  const stat = (v: unknown) => (v ?? '–') as string;

  return (
    <CollectionPage
      title="Nodes"
      description="Node health polled every 3s via /api/health and /api/mesh/pipe/producers."
      gutter="page"
      headerActions={
        <Inline gap="sm">
          <Button variant="ghost" size="sm" disabled={busy === 'dry'} onClick={() => void dryRun()} title="Preview what Prune would remove">
            {busy === 'dry' ? <Spinner size="sm" decorative /> : null}Preview stale
          </Button>
          <Button variant="danger" size="sm" disabled={busy === 'prune'} onClick={() => void prune()} title="Remove stale node + recording entries from Redis">
            {busy === 'prune' ? <Spinner size="sm" decorative /> : null}Prune now
          </Button>
        </Inline>
      }
    >
      <SectionStack>
        {error ? (
          <ErrorState title="Discovery failed" body={error.message} actionLabel="Retry" onAction={() => void refresh()} />
        ) : (
          <DataTable<NodeCard>
            aria-label="SFU nodes"
            data={cards}
            loading={loading && !data}
            keyField={nodeId}
            onRowClick={(c) => navigate(`/nodes/${nodeId(c)}`)}
            isRowSelected={(c) => isCurrent(nodeId(c))}
            emptyMessage="No SFU nodes discovered. Cluster may still be starting up."
            responsiveColumns
            columns={[
              {
                key: 'node',
                header: 'Node',
                priority: 1,
                render: (c) => {
                  const id = nodeId(c);
                  return (
                    <Inline gap="xs">
                      <Text weight="semibold">{id}</Text>
                      <StatusPill size="sm" tone={c.health ? 'success' : 'warning'} label={c.health ? 'up' : 'unreachable'} />
                      {isCurrent(id) ? <Chip size="xs" tone="accent" solid>this pod</Chip> : null}
                      {lacksPortForward(id) ? (
                        <Chip
                          size="xs"
                          tone="warning"
                          outline
                          title="Real cluster pod (typically HPA-scaled) but no kubectl port-forward in this dev setup — only the first 3 pods get host-side ports. Production deployments with a real LB route to this pod normally."
                        >
                          no-forward
                        </Chip>
                      ) : null}
                    </Inline>
                  );
                },
              },
              {
                key: 'address',
                header: 'Address',
                priority: 2,
                render: (c) => <Text tone="secondary" tabular>{c.node.host || c.node.address || 'unknown'}:{c.node.port || 3001}</Text>,
              },
              { key: 'producers', header: 'Producers', numeric: true, render: (c) => stat(c.health?.transports?.producers) },
              { key: 'consumers', header: 'Consumers', numeric: true, render: (c) => stat(c.health?.transports?.consumers) },
              { key: 'transports', header: 'Transports', numeric: true, priority: 3, render: (c) => stat(c.health?.transports?.transports) },
              { key: 'pipes', header: 'Pipe producers', numeric: true, priority: 3, render: (c) => c.pipeCount },
              { key: 'cpu', header: 'CPU', numeric: true, priority: 2, render: (c) => (c.health ? String(c.health.cpu) : '–') },
              { key: 'memory', header: 'Memory', numeric: true, priority: 2, render: (c) => (c.health ? String(c.health.memory) : '–') },
            ]}
            rowActionsHeader="Direct"
            rowActions={(c) => {
              const id = nodeId(c);
              const direct = directUrlForPod(id);
              if (!direct || isCurrent(id)) return null;
              return (
                <Link
                  href={direct}
                  title={`Open the UI bound to ${id} via its dedicated port-forward (${direct}). WHEP / WHIP requests from that tab land on this pod directly — useful for testing cross-pod fan-out.`}
                >
                  Open this pod →
                </Link>
              );
            }}
          />
        )}

        {report ? (
          <PageSection title="Cleanup report" size="sm">
            <CodeBlock code={report} language="text" ariaLabel="Cleanup report" />
          </PageSection>
        ) : null}

        <RegisterExternalNode onRegistered={() => void refresh()} />
        <ScaleClusterSection />
      </SectionStack>
    </CollectionPage>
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
    <PageSection
      title="Register External Node"
      description="Manually register a standalone SFU node not managed by Kubernetes. It will appear in the node list above."
      size="sm"
    >
      <FormRow>
        <FormField label="Node ID">
          {(wiring) => (
            <Input
              {...wiring}
              size="sm"
              placeholder="sfu-ext-1"
              value={nodeId}
              onChange={e => setNodeId(e.target.value)}
              onBlur={() => { if (nodeId.trim() && !port) void detect(); }}
            />
          )}
        </FormField>
        <FormField label="Port">
          {(wiring) => (
            <Input
              {...wiring}
              size="sm"
              type="number"
              placeholder="auto"
              value={port}
              onChange={e => setPort(e.target.value)}
              readOnly={portReadonly}
              suffix={
                <Button variant="ghost" size="sm" disabled={busy === 'detect'} onClick={() => void detect()} title="Auto-detect port by probing the node">
                  {busy === 'detect' ? <Spinner size="sm" decorative /> : null}Detect
                </Button>
              }
            />
          )}
        </FormField>
      </FormRow>
      <Inline gap="sm">
        <Button variant="primary" size="sm" disabled={busy === 'register'} onClick={() => void register()}>
          {busy === 'register' ? <Spinner size="sm" decorative /> : null}Register
        </Button>
        {err ? <InlineAlert tone="error">{err}</InlineAlert> : null}
      </Inline>
    </PageSection>
  );
}

function ScaleClusterSection() {
  const { notify } = useUI();
  const [replicas, setReplicas] = useState(3);
  const cmd = `kubectl -n live-streaming scale statefulset/sfu --replicas=${Math.max(1, replicas || 1)}`;

  async function copy() {
    try { await navigator.clipboard.writeText(cmd); notify('Copied to clipboard', 'success'); }
    catch { notify('Copy failed', 'error'); }
  }

  return (
    <PageSection
      title="Scale Cluster (kubectl)"
      description="New pods self-register with Redis on startup. Adjust replica count and copy the command to run in your terminal."
      size="sm"
      actions={<Button variant="secondary" size="sm" onClick={() => void copy()}>Copy command</Button>}
    >
      <FormField label="Replicas" layout="inline">
        {(wiring) => (
          <NumberInput
            id={wiring.id}
            aria-describedby={wiring['aria-describedby']}
            size="sm"
            min={1}
            max={20}
            value={replicas}
            onChange={(v) => setReplicas(Math.round(v) || 1)}
          />
        )}
      </FormField>
      <CodeBlock code={cmd} language="bash" ariaLabel="kubectl scale command" />
    </PageSection>
  );
}
