// TokenReviewer — validates bearer tokens via K8s TokenReview API.
//
// The dashboard backend uses this to replace the legacy bearer-middleware
// (which validated tokens against the local TokenManager secret). TokenReview
// delegates validation to the kube-apiserver, which is authoritative for:
//   - ServiceAccount tokens (projected or long-lived)
//   - OIDC tokens (via --oidc-issuer-url)
//   - Kubeconfig user tokens
//
// Usage pattern:
//   const reviewer = new TokenReviewer({ httpClient });
//   const result = await reviewer.review(req.headers['authorization']?.split(' ')[1] ?? '');
//   if (!result.authenticated) { res.writeHead(401); return; }
//   // use result.username / result.groups for impersonation headers

export interface TokenReviewHttpClient {
  post(url: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; body: unknown }>;
}

export interface TokenReviewResult {
  authenticated: boolean;
  username?: string;
  uid?: string;
  groups?: string[];
  /** Raw reason from the API server when authentication fails. */
  reason?: string;
}

export interface TokenReviewerOptions {
  httpClient: TokenReviewHttpClient;
  /** K8s API base URL. Defaults to https://kubernetes.default.svc. */
  apiServer?: string;
  /** SA token for the dashboard's own identity (to make the TokenReview call). */
  saToken?: string;
  /** Audience to validate against (optional — omit for default audiences). */
  audiences?: string[];
}

// K8s TokenReview response shape (authentication.k8s.io/v1).
interface K8sTokenReviewResponse {
  status?: {
    authenticated?: boolean;
    user?: {
      username?: string;
      uid?: string;
      groups?: string[];
    };
    error?: string;
  };
}

export class TokenReviewer {
  private readonly httpClient: TokenReviewHttpClient;
  private readonly apiServer: string;
  private readonly saToken: string;
  private readonly audiences: string[] | undefined;

  constructor(opts: TokenReviewerOptions) {
    this.httpClient = opts.httpClient;
    this.apiServer = (opts.apiServer ?? process.env['KUBE_API_SERVER'] ?? 'https://kubernetes.default.svc').replace(/\/$/, '');
    this.saToken = opts.saToken ?? TokenReviewer.readMountedToken();
    this.audiences = opts.audiences;
  }

  async review(token: string): Promise<TokenReviewResult> {
    if (!token) {
      return { authenticated: false, reason: 'no token provided' };
    }

    const body: Record<string, unknown> = {
      apiVersion: 'authentication.k8s.io/v1',
      kind: 'TokenReview',
      spec: { token },
    };
    if (this.audiences?.length) {
      body['spec'] = { token, audiences: this.audiences };
    }

    let resp: { status: number; body: unknown };
    try {
      resp = await this.httpClient.post(
        `${this.apiServer}/apis/authentication.k8s.io/v1/tokenreviews`,
        body,
        {
          'Authorization': `Bearer ${this.saToken}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
      );
    } catch (err) {
      throw new TokenReviewError(`TokenReview HTTP request failed: ${(err as Error).message}`);
    }

    if (resp.status !== 201) {
      throw new TokenReviewError(`TokenReview returned HTTP ${resp.status}`);
    }

    const review = resp.body as K8sTokenReviewResponse;
    const statusField = review.status;

    if (!statusField?.authenticated) {
      return { authenticated: false, reason: statusField?.error ?? 'authentication failed' };
    }

    return {
      authenticated: true,
      username: statusField.user?.username,
      uid: statusField.user?.uid,
      groups: statusField.user?.groups,
    };
  }

  // Read the mounted SA token from the standard projected volume path.
  static readMountedToken(): string {
    try {
      const fs = require('node:fs') as typeof import('node:fs');
      return fs.readFileSync('/var/run/secrets/kubernetes.io/serviceaccount/token', 'utf8').trim();
    } catch {
      return '';
    }
  }
}

export class TokenReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenReviewError';
  }
}
