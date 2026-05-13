/**
 * Coverage tests for SubjectAccessReviewer
 * (src/controlplane/k8s/auth/SubjectAccessReviewer.ts).
 *
 * Uses a mock httpClient — no real k8s cluster needed. Covers:
 *   - HTTP request throws → SubjectAccessReviewError (line 106)
 *   - Non-201 HTTP status → SubjectAccessReviewError (line 110)
 *   - denied=true response → returns false (line 115)
 *   - allowed=true response → returns true (line 116)
 *   - allowed=false, denied=false → returns false
 *   - Optional fields: namespace, name, subresource, uid (lines 79-91)
 *   - SubjectAccessReviewError name property
 *   - apiServer trailing-slash normalization (line 68)
 *   - groups defaulting to [] when not provided (line 89)
 */

import {
  SubjectAccessReviewer,
  SubjectAccessReviewError,
} from '../../../../src/controlplane/k8s/auth/SubjectAccessReviewer';
import type { SubjectAccessRequest } from '../../../../src/controlplane/k8s/auth/SubjectAccessReviewer';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClient(statusCode: number, responseBody: unknown) {
  return { post: jest.fn().mockResolvedValue({ status: statusCode, body: responseBody }) };
}

function allowedBody(allowed = true, denied = false): unknown {
  return { status: { allowed, denied } };
}

const BASE_REQ: SubjectAccessRequest = {
  username: 'alice',
  verb: 'get',
  resource: 'workloads',
};

// ---------------------------------------------------------------------------
// HTTP error paths
// ---------------------------------------------------------------------------

describe('SubjectAccessReviewer — HTTP errors', () => {
  it('throws SubjectAccessReviewError when httpClient.post rejects', async () => {
    const client = { post: jest.fn().mockRejectedValue(new Error('connection refused')) };
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await expect(sar.check(BASE_REQ)).rejects.toThrow(SubjectAccessReviewError);
    await expect(sar.check(BASE_REQ)).rejects.toThrow('SubjectAccessReview HTTP request failed: connection refused');
  });

  it('throws SubjectAccessReviewError when HTTP status is not 201', async () => {
    const client = makeClient(403, {});
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await expect(sar.check(BASE_REQ)).rejects.toThrow(SubjectAccessReviewError);
    await expect(sar.check(BASE_REQ)).rejects.toThrow('SubjectAccessReview returned HTTP 403');
  });

  it('SubjectAccessReviewError has correct name', () => {
    const err = new SubjectAccessReviewError('nope');
    expect(err.name).toBe('SubjectAccessReviewError');
    expect(err.message).toBe('nope');
  });
});

// ---------------------------------------------------------------------------
// Access decisions
// ---------------------------------------------------------------------------

describe('SubjectAccessReviewer — access decisions', () => {
  it('returns true when allowed=true and denied=false', async () => {
    const client = makeClient(201, allowedBody(true, false));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    expect(await sar.check(BASE_REQ)).toBe(true);
  });

  it('returns false when denied=true (even if allowed is also true)', async () => {
    const client = makeClient(201, allowedBody(true, true));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    expect(await sar.check(BASE_REQ)).toBe(false);
  });

  it('returns false when allowed=false and denied=false', async () => {
    const client = makeClient(201, allowedBody(false, false));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    expect(await sar.check(BASE_REQ)).toBe(false);
  });

  it('returns false when status field is empty', async () => {
    const client = makeClient(201, {});
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    expect(await sar.check(BASE_REQ)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Optional fields in resource attributes
// ---------------------------------------------------------------------------

describe('SubjectAccessReviewer — optional request fields', () => {
  it('includes namespace when provided', async () => {
    const client = makeClient(201, allowedBody(true));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await sar.check({ ...BASE_REQ, namespace: 'prod' });
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec.resourceAttributes.namespace).toBe('prod');
  });

  it('omits namespace when not provided', async () => {
    const client = makeClient(201, allowedBody(true));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await sar.check(BASE_REQ);
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec.resourceAttributes).not.toHaveProperty('namespace');
  });

  it('includes name when provided', async () => {
    const client = makeClient(201, allowedBody(true));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await sar.check({ ...BASE_REQ, name: 'my-workload' });
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec.resourceAttributes.name).toBe('my-workload');
  });

  it('includes subresource when provided', async () => {
    const client = makeClient(201, allowedBody(true));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await sar.check({ ...BASE_REQ, subresource: 'status' });
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec.resourceAttributes.subresource).toBe('status');
  });

  it('includes uid when provided', async () => {
    const client = makeClient(201, allowedBody(true));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await sar.check({ ...BASE_REQ, uid: 'u-99' });
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec.uid).toBe('u-99');
  });

  it('omits uid when not provided', async () => {
    const client = makeClient(201, allowedBody(true));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await sar.check(BASE_REQ);
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec).not.toHaveProperty('uid');
  });

  it('defaults groups to [] when not in request', async () => {
    const client = makeClient(201, allowedBody(true));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await sar.check(BASE_REQ); // no groups field
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec.groups).toEqual([]);
  });

  it('passes through groups when provided', async () => {
    const client = makeClient(201, allowedBody(true));
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'sa' });
    await sar.check({ ...BASE_REQ, groups: ['admins', 'devs'] });
    const body = client.post.mock.calls[0][1] as any;
    expect(body.spec.groups).toEqual(['admins', 'devs']);
  });
});

// ---------------------------------------------------------------------------
// apiServer trailing-slash normalization
// ---------------------------------------------------------------------------

describe('SubjectAccessReviewer — apiServer normalization', () => {
  it('strips trailing slash from apiServer', async () => {
    const client = makeClient(201, allowedBody(true));
    const sar = new SubjectAccessReviewer({
      httpClient: client,
      saToken: 'sa',
      apiServer: 'https://k8s.example.com/',
    });
    await sar.check(BASE_REQ);
    const url: string = client.post.mock.calls[0][0];
    expect(url).toContain('https://k8s.example.com/apis/');
    expect(url).not.toContain('//apis');
  });
});
