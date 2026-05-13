// SubjectAccessReviewer — checks authorization via K8s SubjectAccessReview API.
//
// After TokenReview confirms the user's identity, SubjectAccessReview verifies
// that the user is actually allowed to perform the requested action. The check
// uses the kube-apiserver as the policy engine — meaning cluster RBAC (not the
// dashboard's own ACL) is the source of truth.
//
// Two use cases:
//   1. Non-impersonated read-only actions: the dashboard calls SAR using the user's
//      username/groups from the TokenReview result.
//   2. Pre-flight check before forwarding mutating requests: confirm the user can
//      perform the verb before proxying it with impersonation headers.
//
// Usage:
//   const sar = new SubjectAccessReviewer({ httpClient });
//   const allowed = await sar.check({
//     username: tokenResult.username,
//     groups: tokenResult.groups,
//     verb: 'get',
//     resource: 'workloads',
//     group: 'distributed-core.dev',
//     namespace: 'default',
//   });
//   if (!allowed) { res.writeHead(403); return; }

export interface SarHttpClient {
  post(url: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; body: unknown }>;
}

export interface SubjectAccessRequest {
  username: string;
  groups?: string[];
  uid?: string;
  verb: string;           // e.g. 'get', 'list', 'create', 'update', 'patch', 'delete'
  resource: string;       // e.g. 'workloads', 'pods'
  group?: string;         // API group, e.g. 'distributed-core.dev' or '' for core
  version?: string;       // API version, e.g. 'v1alpha1'
  namespace?: string;     // Omit for cluster-scoped resources
  name?: string;          // Specific resource name (for per-object checks)
  subresource?: string;   // e.g. 'status', 'log'
}

export interface SubjectAccessReviewerOptions {
  httpClient: SarHttpClient;
  /** K8s API base URL. Defaults to https://kubernetes.default.svc. */
  apiServer?: string;
  /** SA token for the dashboard's own identity. */
  saToken?: string;
}

// K8s SubjectAccessReview response shape (authorization.k8s.io/v1).
interface K8sSarResponse {
  status?: {
    allowed?: boolean;
    denied?: boolean;
    reason?: string;
    evaluationError?: string;
  };
}

export class SubjectAccessReviewer {
  private readonly httpClient: SarHttpClient;
  private readonly apiServer: string;
  private readonly saToken: string;

  constructor(opts: SubjectAccessReviewerOptions) {
    this.httpClient = opts.httpClient;
    this.apiServer = (opts.apiServer ?? process.env['KUBE_API_SERVER'] ?? 'https://kubernetes.default.svc').replace(/\/$/, '');
    this.saToken = opts.saToken ?? readMountedToken();
  }

  async check(req: SubjectAccessRequest): Promise<boolean> {
    const resourceAttributes: Record<string, unknown> = {
      verb: req.verb,
      resource: req.resource,
      group: req.group ?? '',
      version: req.version ?? '',
    };
    if (req.namespace) resourceAttributes['namespace'] = req.namespace;
    if (req.name) resourceAttributes['name'] = req.name;
    if (req.subresource) resourceAttributes['subresource'] = req.subresource;

    const body = {
      apiVersion: 'authorization.k8s.io/v1',
      kind: 'SubjectAccessReview',
      spec: {
        user: req.username,
        groups: req.groups ?? [],
        ...(req.uid ? { uid: req.uid } : {}),
        resourceAttributes,
      },
    };

    let resp: { status: number; body: unknown };
    try {
      resp = await this.httpClient.post(
        `${this.apiServer}/apis/authorization.k8s.io/v1/subjectaccessreviews`,
        body,
        {
          'Authorization': `Bearer ${this.saToken}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
      );
    } catch (err) {
      throw new SubjectAccessReviewError(`SubjectAccessReview HTTP request failed: ${(err as Error).message}`);
    }

    if (resp.status !== 201) {
      throw new SubjectAccessReviewError(`SubjectAccessReview returned HTTP ${resp.status}`);
    }

    const review = resp.body as K8sSarResponse;
    // denied takes precedence; if denied is explicitly true, not allowed.
    if (review.status?.denied) return false;
    return review.status?.allowed === true;
  }
}

export class SubjectAccessReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubjectAccessReviewError';
  }
}

function readMountedToken(): string {
  try {
    const fs = require('node:fs') as typeof import('node:fs');
    return fs.readFileSync('/var/run/secrets/kubernetes.io/serviceaccount/token', 'utf8').trim();
  } catch {
    return '';
  }
}
