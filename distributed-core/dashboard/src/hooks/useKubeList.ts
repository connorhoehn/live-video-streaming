import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { kubeFetch, type GroupVersionResource, type KubeFetchOptions } from '../lib/kube/client';

// ---------------------------------------------------------------------------
// K8s list response envelope
// ---------------------------------------------------------------------------

export interface KubeList<T> {
  apiVersion: string;
  kind: string;
  metadata: {
    resourceVersion: string;
    continue?: string;
  };
  items: T[];
}

// ---------------------------------------------------------------------------
// Hook options
// ---------------------------------------------------------------------------

export interface UseKubeListOptions {
  namespace?: string;
  labelSelector?: string;
  fieldSelector?: string;
  /** Poll interval in ms. Default: 0 (no polling — use watch instead). */
  refetchInterval?: number;
  /** Set false to skip the query (e.g. while auth token is not yet ready). */
  enabled?: boolean;
}

// ---------------------------------------------------------------------------
// useKubeList<T>
// ---------------------------------------------------------------------------

/**
 * Lists a K8s resource and caches it in TanStack Query.
 *
 * Returns { items, resourceVersion, loading, error } along with the full
 * TanStack UseQueryResult for advanced use cases (e.g. manual invalidation).
 */
export function useKubeList<T = unknown>(
  gvr: GroupVersionResource,
  options: UseKubeListOptions = {},
): UseQueryResult<KubeList<T>> & { items: T[]; resourceVersion: string } {
  const { namespace, labelSelector, fieldSelector, refetchInterval, enabled = true } = options;

  const queryKey = ['kube', 'list', gvr.group, gvr.version, gvr.resource, namespace ?? '', labelSelector ?? '', fieldSelector ?? ''];

  const result = useQuery<KubeList<T>>({
    queryKey,
    queryFn: ({ signal }): Promise<KubeList<T>> => {
      const fetchOpts: KubeFetchOptions = { namespace, labelSelector, fieldSelector, signal };
      return kubeFetch<KubeList<T>>(gvr, 'list', fetchOpts);
    },
    refetchInterval,
    enabled,
    staleTime: 10_000,
  });

  return {
    ...result,
    items: result.data?.items ?? [],
    resourceVersion: result.data?.metadata.resourceVersion ?? '',
  };
}
