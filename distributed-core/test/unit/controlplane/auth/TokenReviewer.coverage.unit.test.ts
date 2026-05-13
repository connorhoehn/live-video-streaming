/**
 * Coverage tests for TokenReviewer (src/controlplane/k8s/auth/TokenReviewer.ts).
 *
 * Uses a mock httpClient so no real k8s cluster is needed. Covers:
 *   - Empty-token fast path (line 66-68)
 *   - Audiences injected into request body (line 75-77)
 *   - HTTP request throws → TokenReviewError (line 91)
 *   - Non-201 HTTP status → TokenReviewError (line 95)
 *   - Unauthenticated response (with/without error field) (lines 101-103)
 *   - Authenticated response with full user fields (lines 105-110)
 *   - Authenticated response with minimal user fields
 *   - TokenReviewError name property
 *   - apiServer trailing-slash normalization (line 60)
 *   - static readMountedToken() graceful fallback
 */

import { TokenReviewer, TokenReviewError } from '../../../../src/controlplane/k8s/auth/TokenReviewer';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClient(
  statusCode: number,
  responseBody: unknown,
): { post: jest.Mock } {
  return {
    post: jest.fn().mockResolvedValue({ status: statusCode, body: responseBody }),
  };
}

function makeSuccessBody(username = 'alice', uid = 'u-1', groups = ['dev']): unknown {
  return {
    status: {
      authenticated: true,
      user: { username, uid, groups },
    },
  };
}

function makeUnauthBody(error?: string): unknown {
  return {
    status: {
      authenticated: false,
      ...(error ? { error } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Empty-token fast path
// ---------------------------------------------------------------------------

describe('TokenReviewer — empty token fast path', () => {
  it('returns authenticated=false immediately without HTTP call', async () => {
    const client = { post: jest.fn() };
    const reviewer = new TokenReviewer({ httpClient: client, saToken: 'sa-tok' });

    const result = await reviewer.review('');
    expect(result.authenticated).toBe(false);
    expect(result.reason).toBe('no token provided');
    expect(client.post).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// HTTP error path
// ---------------------------------------------------------------------------

describe('TokenReviewer — HTTP errors', () => {
  it('throws TokenReviewError when httpClient.post rejects', async () => {
    const client = { post: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) };
    const reviewer = new TokenReviewer({ httpClient: client, saToken: 'sa-tok' });

    await expect(reviewer.review('some-token')).rejects.toThrow(TokenReviewError);
    await expect(reviewer.review('some-token')).rejects.toThrow('TokenReview HTTP request failed: ECONNREFUSED');
  });

  it('throws TokenReviewError when HTTP status is not 201', async () => {
    const client = makeClient(500, {});
    const reviewer = new TokenReviewer({ httpClient: client, saToken: 'sa-tok' });

    await expect(reviewer.review('tok')).rejects.toThrow(TokenReviewError);
    await expect(reviewer.review('tok')).rejects.toThrow('TokenReview returned HTTP 500');
  });

  it('TokenReviewError has correct name', () => {
    const err = new TokenReviewError('oops');
    expect(err.name).toBe('TokenReviewError');
    expect(err.message).toBe('oops');
  });
});

// ---------------------------------------------------------------------------
// Unauthenticated response
// ---------------------------------------------------------------------------

describe('TokenReviewer — unauthenticated response', () => {
  it('returns authenticated=false with server error message', async () => {
    const client = makeClient(201, makeUnauthBody('token expired'));
    const reviewer = new TokenReviewer({ httpClient: client, saToken: 'sa-tok' });

    const result = await reviewer.review('bad-token');
    expect(result.authenticated).toBe(false);
    expect(result.reason).toBe('token expired');
  });

  it('uses fallback reason when no error field in response', async () => {
    const client = makeClient(201, makeUnauthBody());
    const reviewer = new TokenReviewer({ httpClient: client, saToken: 'sa-tok' });

    const result = await reviewer.review('bad-token');
    expect(result.authenticated).toBe(false);
    expect(result.reason).toBe('authentication failed');
  });
});

// ---------------------------------------------------------------------------
// Authenticated response
// ---------------------------------------------------------------------------

describe('TokenReviewer — authenticated response', () => {
  it('returns authenticated=true with username, uid, and groups', async () => {
    const client = makeClient(201, makeSuccessBody('alice', 'uid-42', ['group-a', 'group-b']));
    const reviewer = new TokenReviewer({ httpClient: client, saToken: 'sa-tok' });

    const result = await reviewer.review('valid-token');
    expect(result.authenticated).toBe(true);
    expect(result.username).toBe('alice');
    expect(result.uid).toBe('uid-42');
    expect(result.groups).toEqual(['group-a', 'group-b']);
  });

  it('returns authenticated=true with no groups when user.groups is absent', async () => {
    const client = makeClient(201, {
      status: { authenticated: true, user: { username: 'bob' } },
    });
    const reviewer = new TokenReviewer({ httpClient: client, saToken: 'sa-tok' });

    const result = await reviewer.review('tok');
    expect(result.authenticated).toBe(true);
    expect(result.username).toBe('bob');
    expect(result.groups).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Audiences injected into request body
// ---------------------------------------------------------------------------

describe('TokenReviewer — audiences', () => {
  it('includes audiences array in spec when audiences option is provided', async () => {
    const client = makeClient(201, makeSuccessBody());
    const reviewer = new TokenReviewer({
      httpClient: client,
      saToken: 'sa-tok',
      audiences: ['api://my-app'],
    });

    await reviewer.review('tok');
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec.audiences).toEqual(['api://my-app']);
  });

  it('omits audiences from spec when not provided', async () => {
    const client = makeClient(201, makeSuccessBody());
    const reviewer = new TokenReviewer({ httpClient: client, saToken: 'sa-tok' });

    await reviewer.review('tok');
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec.audiences).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// apiServer trailing-slash normalization
// ---------------------------------------------------------------------------

describe('TokenReviewer — apiServer URL normalization', () => {
  it('strips trailing slash from custom apiServer', async () => {
    const client = makeClient(201, makeSuccessBody());
    const reviewer = new TokenReviewer({
      httpClient: client,
      saToken: 'sa-tok',
      apiServer: 'https://my-k8s.example.com/',
    });

    await reviewer.review('tok');
    const url: string = client.post.mock.calls[0][0];
    expect(url).not.toContain('//apis');
    expect(url).toContain('https://my-k8s.example.com/apis/');
  });
});

// ---------------------------------------------------------------------------
// static readMountedToken
// ---------------------------------------------------------------------------

describe('TokenReviewer — static readMountedToken()', () => {
  it('returns empty string when the SA token file is missing', () => {
    // In CI / local dev, /var/run/secrets/... does not exist
    const token = TokenReviewer.readMountedToken();
    expect(typeof token).toBe('string');
    // Will be '' in non-k8s environments; just verify no throw
  });
});
