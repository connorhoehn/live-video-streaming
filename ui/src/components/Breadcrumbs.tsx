import { Link, useMatches } from 'react-router';

interface CrumbHandle {
  crumb?: string;
}

export function Breadcrumbs() {
  const matches = useMatches();
  const crumbs = matches
    .filter((m) => (m.handle as CrumbHandle | undefined)?.crumb)
    .map((m) => ({
      label: (m.handle as CrumbHandle).crumb!,
      path: m.pathname,
    }));

  if (crumbs.length <= 1) return null;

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
