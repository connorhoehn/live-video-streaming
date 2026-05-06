import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api, type Endpoint } from './api';
import {
  getEndpoints, invalidateEndpoints,
  pickEndpoint,
  whipUrl, whepUrl,
} from './endpoints';

vi.mock('./api', () => ({
  api: { listEndpoints: vi.fn() },
}));

function ep(nodeId: string, extra: Partial<Endpoint> = {}): Endpoint {
  return { nodeId, healthy: true, connections: 0, self: false, url: `http://${nodeId}`, ...extra };
}

beforeEach(() => {
  vi.clearAllMocks();
  invalidateEndpoints();
});

describe('getEndpoints', () => {
  it('returns the list from api.listEndpoints', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([ep('n1'), ep('n2')]);
    const list = await getEndpoints();
    expect(list).toHaveLength(2);
    expect(list.map(n => n.nodeId)).toEqual(['n1', 'n2']);
  });

  it('returns [] when the API throws', async () => {
    vi.mocked(api.listEndpoints).mockRejectedValue(new Error('down'));
    expect(await getEndpoints()).toEqual([]);
  });

  it('returns [] when the API returns a non-array', async () => {
    // @ts-expect-error intentional bad value
    vi.mocked(api.listEndpoints).mockResolvedValue(null);
    expect(await getEndpoints()).toEqual([]);
  });

  it('caches the result for 5 s (second call skips network)', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([ep('n1')]);
    await getEndpoints();
    await getEndpoints();
    expect(api.listEndpoints).toHaveBeenCalledTimes(1);
  });

  it('invalidateEndpoints() forces a fresh fetch', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([ep('n1')]);
    await getEndpoints();
    invalidateEndpoints();
    await getEndpoints();
    expect(api.listEndpoints).toHaveBeenCalledTimes(2);
  });
});

describe('pickEndpoint', () => {
  it('returns null when there are no healthy endpoints', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([ep('n1', { healthy: false })]);
    expect(await pickEndpoint()).toBeNull();
  });

  it('returns null when the endpoint list is empty', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([]);
    expect(await pickEndpoint()).toBeNull();
  });

  it('prefers the self node over all others', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([
      ep('n1', { connections: 0 }),
      ep('n2', { self: true, connections: 999 }),
    ]);
    const pick = await pickEndpoint();
    expect(pick?.nodeId).toBe('n2');
  });

  it('picks the node with fewest connections when no self', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([
      ep('n1', { connections: 10 }),
      ep('n2', { connections: 2 }),
      ep('n3', { connections: 7 }),
    ]);
    expect((await pickEndpoint())?.nodeId).toBe('n2');
  });

  it('uses nodeId as a stable tiebreaker when connections are equal', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([
      ep('node-z', { connections: 5 }),
      ep('node-a', { connections: 5 }),
      ep('node-m', { connections: 5 }),
    ]);
    expect((await pickEndpoint())?.nodeId).toBe('node-a');
  });

  it('treats missing connections as Infinity (last resort)', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([
      ep('n1', { connections: undefined }),
      ep('n2', { connections: 3 }),
    ]);
    expect((await pickEndpoint())?.nodeId).toBe('n2');
  });

  it('skips unhealthy nodes in preference logic', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([
      ep('n1', { healthy: false, connections: 0 }),
      ep('n2', { healthy: true,  connections: 99 }),
    ]);
    expect((await pickEndpoint())?.nodeId).toBe('n2');
  });
});

describe('whipUrl / whepUrl', () => {
  it('returns a same-origin path when no healthy endpoints exist', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([]);
    expect(await whipUrl('arn:123')).toBe('/api/channels/arn%3A123/whip');
    expect(await whepUrl('arn:123')).toBe('/api/channels/arn%3A123/whep');
  });

  it('returns a same-origin path when the selected node is self', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([ep('n1', { self: true })]);
    expect(await whipUrl('arn:abc')).toBe('/api/channels/arn%3Aabc/whip');
  });

  it('routes through the proxy for a non-self node', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([ep('node-99')]);
    const url = await whepUrl('arn:xyz');
    expect(url).toBe('/api/proxy/node-99/api/channels/arn%3Axyz/whep');
  });

  it('encodes special characters in the ARN', async () => {
    vi.mocked(api.listEndpoints).mockResolvedValue([]);
    expect(await whipUrl('arn:aws:ivs:us-east-1:123:channel/abc')).toBe(
      '/api/channels/arn%3Aaws%3Aivs%3Aus-east-1%3A123%3Achannel%2Fabc/whip',
    );
  });
});
