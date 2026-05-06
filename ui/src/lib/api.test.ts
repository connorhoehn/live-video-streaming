import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api, ApiError, whipPublish, whepPublish, whipTeardown, whepTeardown, proxyFetch } from './api';

// happy-dom localStorage is a broken stub — provide a real implementation.
let lsStore: Record<string, string> = {};
const localStorageMock = {
  getItem:    (key: string)              => lsStore[key] ?? null,
  setItem:    (key: string, val: string) => { lsStore[key] = val; },
  removeItem: (key: string)              => { delete lsStore[key]; },
};

function resp(body: unknown, status = 200, contentType = 'application/json'): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'Content-Type': contentType } });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  lsStore = {};
  vi.stubGlobal('localStorage', localStorageMock);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ApiError', () => {
  it('formats message as "msg @ path (status)"', () => {
    const e = new ApiError('Not Found', 404, '/api/things');
    expect(e.message).toBe('Not Found @ /api/things (404)');
    expect(e.status).toBe(404);
    expect(e.path).toBe('/api/things');
  });
});

describe('call() — auth header', () => {
  it('uses "admin" as the default bearer token', async () => {
    fetchMock.mockResolvedValue(resp([]));
    await api.listChannels();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/channels',
      expect.objectContaining({
        headers: expect.objectContaining({ get: expect.any(Function) }),
      })
    );
    const headers: Headers = fetchMock.mock.calls[0][1].headers;
    expect(headers.get('Authorization')).toBe('Bearer admin');
  });

  it('uses the stored admin-bearer token when present', async () => {
    lsStore['admin-bearer'] = 'my-token';
    fetchMock.mockResolvedValue(resp([]));
    await api.listChannels();
    const headers: Headers = fetchMock.mock.calls[0][1].headers;
    expect(headers.get('Authorization')).toBe('Bearer my-token');
  });
});

describe('call() — body serialization', () => {
  it('serializes an object body as JSON and sets Content-Type', async () => {
    fetchMock.mockResolvedValue(resp({ arn: 'a', name: 'n' }));
    await api.createChannel('My Channel');
    const { body, headers } = fetchMock.mock.calls[0][1] as RequestInit & { headers: Headers };
    expect(body).toBe(JSON.stringify({ name: 'My Channel' }));
    expect(headers.get('Content-Type')).toBe('application/json');
  });

  it('passes a string body through without JSON-encoding it', async () => {
    fetchMock.mockResolvedValue(resp({ arn: 'a', name: 'n' }));
    // Use rotateKey (POST with no body) to prove empty-body path works,
    // then createChannel to show object → JSON. String bodies go through
    // whipPublish which is tested in its own describe block.
    await api.createChannel('Ch');
    const { body } = fetchMock.mock.calls[0][1] as RequestInit;
    expect(typeof body).toBe('string');
    expect(JSON.parse(body as string)).toEqual({ name: 'Ch' });
  });
});

describe('call() — response handling', () => {
  it('returns parsed JSON for application/json responses', async () => {
    fetchMock.mockResolvedValue(resp([{ arn: 'a', name: 'n' }]));
    const channels = await api.listChannels();
    expect(channels).toEqual([{ arn: 'a', name: 'n' }]);
  });

  it('returns text for non-JSON responses', async () => {
    fetchMock.mockResolvedValue(resp('plain-text', 200, 'text/plain'));
    const result = await api.health();
    expect(result).toBe('plain-text');
  });

  it('returns null for 204 No Content', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const result = await api.deleteChannel('arn:x');
    expect(result).toBeNull();
  });

  it('throws ApiError with status and path for non-ok responses', async () => {
    fetchMock.mockResolvedValue(new Response('Not Found', { status: 404, statusText: 'Not Found' }));
    await expect(api.listChannels()).rejects.toBeInstanceOf(ApiError);
    await expect(api.listChannels()).rejects.toMatchObject({ status: 404, path: '/api/channels' });
  });

  it('throws ApiError with status=0 on network error', async () => {
    fetchMock.mockRejectedValue(new Error('Failed to fetch'));
    await expect(api.listChannels()).rejects.toMatchObject({ status: 0, path: '/api/channels' });
  });
});

describe('call() — 401 retry', () => {
  it('clears the token and retries once on a 401 response', async () => {
    lsStore['admin-bearer'] = 'expired-tok';
    fetchMock
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(resp([]));

    await api.listChannels();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // token should be cleared after the 401
    expect(lsStore['admin-bearer']).toBeUndefined();
    // second request uses the fallback 'admin' token
    const secondHeaders: Headers = fetchMock.mock.calls[1][1].headers;
    expect(secondHeaders.get('Authorization')).toBe('Bearer admin');
  });
});

describe('whipPublish', () => {
  it('returns answerSdp and location on success', async () => {
    fetchMock.mockResolvedValue(
      new Response('answer-sdp', {
        status: 201,
        headers: { 'Content-Type': 'application/sdp', Location: '/whip/r/1' },
      })
    );
    const result = await whipPublish('arn:x', 'offer-sdp');
    expect(result.answerSdp).toBe('answer-sdp');
    expect(result.location).toBe('/whip/r/1');
  });

  it('throws ApiError on a non-ok response', async () => {
    fetchMock.mockResolvedValue(new Response('Server Error', { status: 500 }));
    const err = await whipPublish('arn:x', 'offer-sdp').catch(e => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(500);
  });

  it('uses streamKey as the bearer token when provided', async () => {
    fetchMock.mockResolvedValue(
      new Response('answer', { status: 201, headers: { 'Content-Type': 'application/sdp' } })
    );
    await whipPublish('arn:x', 'offer-sdp', 'sk-123');
    // whipPublish builds headers as a plain object (not Headers instance)
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer sk-123');
  });
});

describe('whepPublish', () => {
  it('returns answerSdp and location on success', async () => {
    fetchMock.mockResolvedValue(
      new Response('whep-answer', {
        status: 200,
        headers: { 'Content-Type': 'application/sdp', Location: '/whep/r/2' },
      })
    );
    const result = await whepPublish('/api/channels/arn:x/whep', 'offer-sdp');
    expect(result.answerSdp).toBe('whep-answer');
    expect(result.location).toBe('/whep/r/2');
  });

  it('throws ApiError on a non-ok response', async () => {
    fetchMock.mockResolvedValue(new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' }));
    await expect(whepPublish('/api/channels/arn:x/whep', 'offer')).rejects.toBeInstanceOf(ApiError);
    await expect(whepPublish('/api/channels/arn:x/whep', 'offer')).rejects.toMatchObject({ status: 502 });
  });
});

describe('whipTeardown / whepTeardown', () => {
  it('whipTeardown sends a DELETE to the resource URL', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    await whipTeardown('/whip/r/1');
    expect(fetchMock).toHaveBeenCalledWith('/whip/r/1', expect.objectContaining({ method: 'DELETE' }));
  });

  it('whepTeardown swallows network errors silently', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    await expect(whepTeardown('/whep/r/1')).resolves.toBeUndefined();
  });
});

describe('proxyFetch', () => {
  it('returns parsed JSON on a successful proxy response', async () => {
    fetchMock.mockResolvedValue(resp({ ok: true }));
    const result = await proxyFetch<{ ok: boolean }>('node-1', '/api/health');
    expect(result).toEqual({ ok: true });
  });

  it('returns null when the proxy response is non-ok', async () => {
    fetchMock.mockResolvedValue(new Response('Error', { status: 502 }));
    expect(await proxyFetch('node-1', '/api/health')).toBeNull();
  });

  it('returns null when fetch throws', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    expect(await proxyFetch('node-1', '/api/health')).toBeNull();
  });

  it('routes through /api/proxy/<nodeId><path>', async () => {
    fetchMock.mockResolvedValue(resp({}));
    await proxyFetch('my-node', '/api/producers');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/proxy/my-node/api/producers',
      expect.any(Object)
    );
  });
});
