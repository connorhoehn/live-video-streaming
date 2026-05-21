import { useEffect, useState } from 'react';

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

function MetricRow({ m }: { m: MetricLine }) {
  const v = parseFloat(m.value);
  return (
    <tr className="border-b border-[var(--border)] hover:bg-[var(--row-hover)]">
      <td className="py-1 pr-4 font-mono text-[11px] text-[var(--accent)] whitespace-nowrap">
        {m.name}
        {m.labels && <span className="text-[var(--muted)]">{m.labels}</span>}
      </td>
      <td className="py-1 text-right font-mono text-[12px] tabular-nums whitespace-nowrap">
        {Number.isFinite(v) ? v.toLocaleString() : m.value}
      </td>
      {m.help && (
        <td className="py-1 pl-4 text-[11px] text-[var(--muted)] hidden md:table-cell">{m.help}</td>
      )}
    </tr>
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

  if (loading) return <div className="text-[var(--muted)] text-sm p-4">Loading metrics…</div>;
  if (error) return (
    <div className="p-4">
      <div className="text-[var(--red)] text-sm mb-2">Failed to fetch metrics: {error}</div>
      <div className="text-[var(--muted)] text-xs">Is the SFU running? Check that <code className="font-mono">/api/metrics</code> is reachable.</div>
    </div>
  );

  const lines = parsePrometheus(raw);
  const buckets = groupMetrics(lines);
  const nonEmpty = Object.entries(buckets).filter(([, v]) => v.length > 0);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="text-[var(--muted)] text-xs">
          Live from <code className="font-mono">/api/metrics</code> — refreshes every 5s
          {lastFetch && <> · last updated {lastFetch.toLocaleTimeString()}</>}
        </div>
        <button
          onClick={fetchMetrics}
          className="text-xs px-2 py-1 rounded border border-[var(--border)] hover:bg-[var(--row-hover)]"
        >
          ↻ Refresh
        </button>
      </div>

      {nonEmpty.map(([group, metrics]) => (
        <div key={group}>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted)] mb-2">{group}</h3>
          <div className="rounded-md border border-[var(--border)] overflow-hidden">
            <table className="w-full text-[var(--text)]">
              <tbody>
                {metrics.map((m, i) => <MetricRow key={i} m={m} />)}
              </tbody>
            </table>
          </div>
        </div>
      ))}

      {lines.length === 0 && (
        <div className="text-[var(--muted)] text-sm">No metrics found.</div>
      )}
    </div>
  );
}
