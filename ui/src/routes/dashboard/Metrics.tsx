import { useEffect, useState } from 'react';
import {
  DashboardPage,
  PageFrame,
  DataTable,
  Button,
  Text,
  LoadingState,
  ErrorState,
  EmptyState,
  type DashboardPanel,
} from '@connorhoehn/ui-components/shared';

interface MetricLine {
  name: string;
  labels: string;
  value: string;
  help: string;
}

function parsePrometheus(text: string): MetricLine[] {
  const lines = text.split('\n');
  const helpMap: Record<string, string> = {};
  const result: MetricLine[] = [];

  for (const line of lines) {
    if (line.startsWith('# HELP ')) {
      const [, , name, ...rest] = line.split(' ');
      helpMap[name] = rest.join(' ');
    } else if (line.startsWith('#') || line.trim() === '') {
      continue;
    } else {
      // metric_name{labels} value [timestamp]
      const m = line.match(/^([^\s{]+)(\{[^}]*\})?\s+([\d.e+\-NaInf]+)/);
      if (m) {
        result.push({
          name: m[1],
          labels: m[2] ?? '',
          value: m[3],
          help: helpMap[m[1]] ?? '',
        });
      }
    }
  }
  return result;
}

const GROUPS: { label: string; prefix: string[] }[] = [
  { label: 'WHIP / WHEP', prefix: ['sfu_whip', 'sfu_whep'] },
  { label: 'Transports', prefix: ['sfu_transport', 'mediasoup_transport'] },
  { label: 'Producers / Consumers', prefix: ['sfu_producer', 'sfu_consumer', 'mediasoup_producer', 'mediasoup_consumer'] },
  { label: 'Recordings', prefix: ['sfu_recording'] },
  { label: 'Cluster', prefix: ['sfu_cluster', 'sfu_peer', 'sfu_node'] },
  { label: 'Rate Limits', prefix: ['sfu_rate'] },
];

function groupMetrics(lines: MetricLine[]) {
  const buckets: Record<string, MetricLine[]> = {};
  for (const g of GROUPS) buckets[g.label] = [];
  buckets['Other'] = [];

  for (const line of lines) {
    const g = GROUPS.find(({ prefix }) => prefix.some(p => line.name.startsWith(p)));
    (g ? buckets[g.label] : buckets['Other']).push(line);
  }
  return buckets;
}

function formatValue(m: MetricLine): string {
  const v = parseFloat(m.value);
  return Number.isFinite(v) ? v.toLocaleString() : m.value;
}

function MetricTable({ group, metrics }: { group: string; metrics: MetricLine[] }) {
  return (
    <DataTable<MetricLine & { key: string }>
      frameless
      size="sm"
      aria-label={`${group} metrics`}
      staticRows="Metric series are read-only values."
      data={metrics.map((m, i) => ({ ...m, key: `${m.name}${m.labels}#${i}` }))}
      keyField={(m) => m.key}
      columns={[
        {
          key: 'series',
          header: 'Series',
          render: (m) => (
            <Text tabular>
              {m.name}
              {m.labels ? <Text tone="secondary">{m.labels}</Text> : null}
            </Text>
          ),
        },
        { key: 'value', header: 'Value', numeric: true, render: (m) => <Text tabular>{formatValue(m)}</Text> },
        { key: 'help', header: 'Help', priority: 3, render: (m) => <Text tone="secondary">{m.help}</Text> },
      ]}
      responsiveColumns
    />
  );
}

export function Metrics() {
  const [raw, setRaw] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [lastFetch, setLastFetch] = useState<Date | null>(null);

  async function fetchMetrics() {
    try {
      const r = await fetch('/api/metrics', {
        headers: { Authorization: `Bearer ${localStorage.getItem('admin-bearer') ?? 'admin'}` },
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      setRaw(text);
      setError('');
      setLastFetch(new Date());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchMetrics();
    const id = setInterval(fetchMetrics, 5000);
    return () => clearInterval(id);
  }, []);

  const description = 'Live from /api/metrics — refreshes every 5s'
    + (lastFetch ? ` · last updated ${lastFetch.toLocaleTimeString()}` : '');
  const actions = (
    <Button variant="secondary" size="sm" onClick={() => { void fetchMetrics(); }}>
      ↻ Refresh
    </Button>
  );

  if (loading) {
    return (
      <PageFrame title="Metrics" description={description}>
        <LoadingState label="Loading metrics…" />
      </PageFrame>
    );
  }
  if (error) {
    return (
      <PageFrame title="Metrics" description={description} actions={actions}>
        <ErrorState
          title={`Failed to fetch metrics: ${error}`}
          body="Is the SFU running? Check that /api/metrics is reachable."
          actionLabel="Retry"
          onAction={() => { void fetchMetrics(); }}
        />
      </PageFrame>
    );
  }

  const lines = parsePrometheus(raw);
  const buckets = groupMetrics(lines);
  const nonEmpty = Object.entries(buckets).filter(([, v]) => v.length > 0);

  const panels: DashboardPanel[] = nonEmpty.map(([group, metrics]) => ({
    id: group,
    title: `${group} (${metrics.length})`,
    span: 3,
    content: <MetricTable group={group} metrics={metrics} />,
  }));

  if (panels.length === 0) {
    return (
      <PageFrame title="Metrics" description={description} actions={actions}>
        <EmptyState title="No metrics found." />
      </PageFrame>
    );
  }

  return (
    <DashboardPage
      title="Metrics"
      description={description}
      actions={actions}
      stats={[
        { label: 'Series', value: lines.length },
        { label: 'Groups', value: nonEmpty.length },
      ]}
      panels={panels}
    />
  );
}
