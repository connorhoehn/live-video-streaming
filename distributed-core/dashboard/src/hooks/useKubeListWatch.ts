import { useCallback, useEffect, useReducer } from 'react';
import { useKubeList, type UseKubeListOptions } from './useKubeList';
import { useKubeWatch, type WatchEvent } from './useKubeWatch';
import { type GroupVersionResource } from '../lib/kube/client';

// ---------------------------------------------------------------------------
// Reducer — local live-state mutated by watch events
// ---------------------------------------------------------------------------

interface KubeObject {
  metadata?: { name?: string; resourceVersion?: string };
}

type WatchAction<T> =
  | { type: 'SEED'; items: T[] }
  | { type: 'ADDED'; item: T }
  | { type: 'MODIFIED'; item: T }
  | { type: 'DELETED'; item: T };

function watchReducer<T extends KubeObject>(state: T[], action: WatchAction<T>): T[] {
  switch (action.type) {
    case 'SEED':
      return action.items;
    case 'ADDED':
      return [...state, action.item];
    case 'MODIFIED': {
      const name = action.item.metadata?.name;
      if (!name) return state;
      return state.map((s) => (s.metadata?.name === name ? action.item : s));
    }
    case 'DELETED': {
      const name = action.item.metadata?.name;
      if (!name) return state;
      return state.filter((s) => s.metadata?.name !== name);
    }
    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// Result / options
// ---------------------------------------------------------------------------

export interface UseKubeListWatchResult<T> {
  /** Live-updating list — seeded from the initial list, updated by watch events. */
  items: T[];
  /** True while the initial list fetch is in flight. */
  loading: boolean;
  /** Non-null if the list fetch fails. Watch errors are reported via onWatchError. */
  error: Error | null;
}

export interface UseKubeListWatchOptions extends UseKubeListOptions {
  /** Called when the watch stream errors (reconnect will be attempted). */
  onWatchError?: (err: Error) => void;
}

// ---------------------------------------------------------------------------
// useKubeListWatch<T>
// ---------------------------------------------------------------------------

/**
 * Composites useKubeList + useKubeWatch into a single live-updating items array.
 *
 * 1. Lists the resource (useKubeList) — seeds the reducer and captures resourceVersion.
 * 2. Opens a watch from that resourceVersion (useKubeWatch).
 * 3. Applies ADDED / MODIFIED / DELETED events to the reducer.
 *
 * This is the primary hook for pages that need real-time Kubernetes data.
 */
export function useKubeListWatch<T extends KubeObject = KubeObject>(
  gvr: GroupVersionResource,
  options: UseKubeListWatchOptions = {},
): UseKubeListWatchResult<T> {
  const { onWatchError, ...listOptions } = options;

  const [liveItems, dispatch] = useReducer(
    (state: T[], action: WatchAction<T>) => watchReducer(state, action),
    [] as T[],
  );

  // Initial list fetch — provides both the seed items and the resourceVersion
  // for the watch cursor.
  const { items: seedItems, resourceVersion, isLoading, error: listError } = useKubeList<T>(gvr, {
    ...listOptions,
    refetchInterval: 0, // watch owns subsequent updates
  });

  // Seed the reducer when the list data arrives or the GVR changes.
  useEffect(() => {
    if (seedItems.length > 0) {
      dispatch({ type: 'SEED', items: seedItems });
    }
  }, [seedItems]);

  // Handle incoming watch events.
  const onEvent = useCallback((event: WatchEvent<T>) => {
    switch (event.type) {
      case 'ADDED':    dispatch({ type: 'ADDED',    item: event.object }); break;
      case 'MODIFIED': dispatch({ type: 'MODIFIED', item: event.object }); break;
      case 'DELETED':  dispatch({ type: 'DELETED',  item: event.object }); break;
      default: break; // BOOKMARK is handled inside useKubeWatch
    }
  }, []);

  useKubeWatch<T>(gvr, {
    namespace:     options.namespace,
    labelSelector: options.labelSelector,
    resourceVersion,
    onEvent,
    onError: onWatchError,
    // Don't open the watch until we have a valid resourceVersion to start from.
    enabled: !!resourceVersion && options.enabled !== false,
  });

  return {
    // Show live items once seeded; fall back to seed during initial load.
    items:   liveItems.length > 0 ? liveItems : seedItems,
    loading: isLoading,
    error:   listError as Error | null,
  };
}
