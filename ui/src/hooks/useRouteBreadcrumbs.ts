import { useMemo } from 'react';
import { useHref, useLocation, useNavigate } from 'react-router';
import type { BreadcrumbItem } from '@connorhoehn/ui-components/shared';

const ROUTE_LABELS: Record<string, string> = {
  channels: 'Channels',
  nodes: 'Nodes',
  cluster: 'Cluster',
  recordings: 'Recordings',
  metrics: 'Metrics',
  hangout: 'Hangouts',
  test: 'Test',
  studio: 'Studio',
  watch: 'Watch',
  hls: 'HLS',
};

/**
 * The page trail for the current route, one crumb per path segment, for a
 * page template's `breadcrumbs` prop. A top-level route has no trail
 * (the nav rail already says where you are), so this returns undefined.
 * Crumbs navigate through the router rather than reloading the page.
 */
export function useRouteBreadcrumbs(): BreadcrumbItem[] | undefined {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const base = useHref('/').replace(/\/$/, '');
  return useMemo(() => {
    const segments = pathname.split('/').filter(Boolean);
    if (segments.length <= 1) return undefined;
    let path = '';
    return segments.map((seg) => {
      path += '/' + seg;
      const to = path;
      const label = ROUTE_LABELS[seg] || decodeURIComponent(seg).split('/').pop() || seg;
      return {
        label,
        href: `${base}${to}`,
        onClick: (e) => { e.preventDefault(); navigate(to); },
      } satisfies BreadcrumbItem;
    });
  }, [pathname, navigate, base]);
}
