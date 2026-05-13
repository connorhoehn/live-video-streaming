// Kubernetes API client — routes through the same-origin Ingress proxy at
// /api/, /apis/, /openapi/ so no CORS headers are required.
// Auth token is read from sessionStorage (written by useAuth.tsx).

const SESSION_KEY = 'dcore-k8s-token';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GroupVersionResource {
  /** API group, e.g. 'distributed-core.dev'. Empty string for the core group. */
  group: string;
  /** Version string, e.g. 'v1', 'v1alpha1'. */
  version: string;
  /** Plural resource name, e.g. 'pods', 'applications'. */
  resource: string;
}

export type KubeVerb = 'list' | 'get' | 'create' | 'update' | 'patch' | 'delete';

/** RFC 6902 / RFC 7396 patch types supported by the K8s API. */
export type PatchType = 'json' | 'merge' | 'strategic-merge';

export interface KubeFetchOptions {
  /** Namespace. Omit for cluster-scoped resources. */
  namespace?: string;
  /** Resource name. Required for get / update / patch / delete. */
  name?: string;
  /** K8s label selector expression, e.g. 'app=foo,env!=prod'. */
  labelSelector?: string;
  /** K8s field selector expression, e.g. 'metadata.name=foo'. */
  fieldSelector?: string;
  /** Optimistic concurrency resource version (used when opening a watch). */
  resourceVersion?: string;
  /** When true, appends ?watch=1&allowWatchBookmarks=true. Use kubeFetchRaw. */
  watch?: boolean;
  /** Request body — serialised as JSON. */
  body?: unknown;
  /** Patch content type. Defaults to 'merge' when verb is 'patch'. */
  patchType?: PatchType;
  /** AbortSignal for cancellation. */
  signal?: AbortSignal;
  /**
   * K8s user impersonation. When set, injects `Impersonate-User` and
   * (if provided) `Impersonate-Group` headers. Requires the calling SA to
   * have `impersonate` permission on `users` / `groups` in RBAC.
   */
  impersonateUser?: string;
  /** One or more groups to impersonate. Sent as repeated headers. */
  impersonateGroups?: string[];
}

export class KubeError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(status: number, reason: string, message: string) {
    super(message);
    this.name = 'KubeError';
    this.status = status;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const VERB_METHODS: Record<KubeVerb, string> = {
  list:   'GET',
  get:    'GET',
  create: 'POST',
  update: 'PUT',
  patch:  'PATCH',
  delete: 'DELETE',
};

const PATCH_CONTENT_TYPES: Record<PatchType, string> = {
  'json':            'application/json-patch+json',
  'merge':           'application/merge-patch+json',
  'strategic-merge': 'application/strategic-merge-patch+json',
};

function buildPath(gvr: GroupVersionResource, verb: KubeVerb, opts: KubeFetchOptions): string {
  const base = gvr.group
    ? `/apis/${gvr.group}/${gvr.version}`
    : `/api/${gvr.version}`;

  const segments: string[] = [base];
  if (opts.namespace) segments.push('namespaces', opts.namespace);
  segments.push(gvr.resource);
  if (opts.name && verb !== 'list' && verb !== 'create') segments.push(opts.name);

  const url = new URL(segments.join('/'), window.location.origin);

  if (opts.labelSelector) url.searchParams.set('labelSelector', opts.labelSelector);
  if (opts.fieldSelector) url.searchParams.set('fieldSelector', opts.fieldSelector);
  if (opts.resourceVersion) url.searchParams.set('resourceVersion', opts.resourceVersion);

  if (opts.watch) {
    url.searchParams.set('watch', '1');
    url.searchParams.set('allowWatchBookmarks', 'true');
  }

  return url.pathname + url.search;
}

function resolveContentType(verb: KubeVerb, opts: KubeFetchOptions): string {
  if (verb === 'patch') return PATCH_CONTENT_TYPES[opts.patchType ?? 'merge'];
  return 'application/json';
}

function buildHeaders(verb: KubeVerb, opts: KubeFetchOptions): Record<string, string> {
  const token = sessionStorage.getItem(SESSION_KEY);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (opts.body !== undefined) headers['Content-Type'] = resolveContentType(verb, opts);

  // Impersonation headers — require RBAC impersonate permission on the SA.
  // K8s allows Impersonate-Group to appear multiple times; we join with ','
  // since fetch merges duplicate header names automatically in some runtimes.
  if (opts.impersonateUser) {
    headers['Impersonate-User'] = opts.impersonateUser;
  }
  if (opts.impersonateGroups?.length) {
    headers['Impersonate-Group'] = opts.impersonateGroups.join(',');
  }

  return headers;
}

async function extractError(res: Response): Promise<KubeError> {
  let reason = res.statusText;
  let message = `Kubernetes API ${res.status}: ${reason}`;
  try {
    const body = await res.clone().json() as { reason?: string; message?: string };
    if (body.reason) reason = body.reason;
    if (body.message) message = body.message;
  } catch {
    // non-JSON error body — use the text defaults above
  }
  // 403 always has an RBAC root cause — append a hint so the dashboard can
  // surface "check RBAC permissions" rather than a raw "Forbidden".
  if (res.status === 403) {
    message = `${message} — check that the ServiceAccount has the required RBAC permissions (or that the impersonated user does).`;
  }
  return new KubeError(res.status, reason, message);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Typed K8s API fetch. Returns the parsed JSON response body.
 *
 * Use kubeFetchRaw for watch/streaming calls where you need the raw Response.
 */
export async function kubeFetch<T = unknown>(
  gvr: GroupVersionResource,
  verb: KubeVerb,
  opts: KubeFetchOptions = {},
): Promise<T> {
  const res = await fetch(buildPath(gvr, verb, opts), {
    method:  VERB_METHODS[verb],
    headers: buildHeaders(verb, opts),
    body:    opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal:  opts.signal,
  });

  if (!res.ok) throw await extractError(res);

  // 204 No Content or explicit empty body.
  if (res.status === 204 || res.headers.get('content-length') === '0') {
    return undefined as T;
  }

  return res.json() as Promise<T>;
}

/**
 * Raw fetch for watch/streaming. Returns the Response without consuming the
 * body — the caller reads it as a chunked NDJSON stream.
 *
 * Always pass opts.watch = true and opts.resourceVersion when using this for
 * a K8s watch request.
 */
export async function kubeFetchRaw(
  gvr: GroupVersionResource,
  verb: KubeVerb,
  opts: KubeFetchOptions = {},
): Promise<Response> {
  const res = await fetch(buildPath(gvr, verb, opts), {
    method:  VERB_METHODS[verb],
    headers: buildHeaders(verb, opts),
    signal:  opts.signal,
  });

  if (!res.ok) throw await extractError(res);
  return res;
}
