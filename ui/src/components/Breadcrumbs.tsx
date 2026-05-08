import { Link, useLocation } from 'react-router';

const ROUTE_LABELS: Record<string, string> = {
  channels: 'Channels',
  nodes: 'Nodes',
  cluster: 'Cluster',
  recordings: 'Recordings',
  metrics: 'Metrics',
  test: 'Test',
  studio: 'Studio',
  watch: 'Watch',
  hls: 'HLS',
};

export function Breadcrumbs() {
  const { pathname } = useLocation();
  const segments = pathname.split('/').filter(Boolean);

  if (segments.length <= 1) return null;

  const crumbs: { label: string; path: string }[] = [];
  let path = '';
  for (const seg of segments) {
    path += '/' + seg;
    const label = ROUTE_LABELS[seg] || decodeURIComponent(seg).split('/').pop() || seg;
    crumbs.push({ label, path });
  }

  return (
    <nav aria-label="breadcrumb" className="text-xs text-[var(--muted)] flex gap-1 items-center">
      {crumbs.map((c, i) => (
        <span key={c.path} className="flex items-center gap-1">
          {i > 0 && <span className="mx-0.5">/</span>}
          {i === crumbs.length - 1 ? (
            <span className="text-[var(--text)]">{c.label}</span>
          ) : (
            <Link to={c.path} className="text-[var(--muted)] hover:text-[var(--text)] no-underline">{c.label}</Link>
          )}
        </span>
      ))}
    </nav>
  );
}
