import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useChannels } from './useChannels';
import { api } from '../lib/api';
import type { Channel, Producer } from '../lib/api';

vi.mock('../lib/api', () => ({
  api: {
    listChannels: vi.fn(),
    listProducers: vi.fn(),
  },
}));

const ch = (arn: string, extra: Partial<Channel> = {}): Channel => ({
  arn,
  name: `Channel ${arn}`,
  ...extra,
});

const prod = (id: string): Producer => ({
  id,
  kind: 'video',
  roomId: 'r1',
  participantId: 'p1',
  nodeId: 'n1',
});

describe('useChannels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listProducers).mockResolvedValue([]);
  });

  it('starts with empty channels and no error', () => {
    vi.mocked(api.listChannels).mockResolvedValue([]);
    const { result } = renderHook(() => useChannels());
    expect(result.current.channels).toHaveLength(0);
    expect(result.current.error).toBeNull();
    expect(result.current.lastPolledAt).toBeNull();
  });

  it('refresh() populates channels from the server', async () => {
    vi.mocked(api.listChannels).mockResolvedValue([ch('arn-1'), ch('arn-2')]);
    const { result } = renderHook(() => useChannels());

    await act(async () => { await result.current.refresh(); });

    expect(result.current.channels).toHaveLength(2);
    expect(result.current.channels.map(c => c.arn)).toEqual(
      expect.arrayContaining(['arn-1', 'arn-2']),
    );
  });

  it('refresh() populates producers', async () => {
    vi.mocked(api.listChannels).mockResolvedValue([]);
    vi.mocked(api.listProducers).mockResolvedValue([prod('p1'), prod('p2')]);
    const { result } = renderHook(() => useChannels());

    await act(async () => { await result.current.refresh(); });

    expect(result.current.producers).toHaveLength(2);
  });

  it('refresh() updates lastPolledAt', async () => {
    vi.mocked(api.listChannels).mockResolvedValue([]);
    const before = Date.now();
    const { result } = renderHook(() => useChannels());

    await act(async () => { await result.current.refresh(); });

    expect(result.current.lastPolledAt).toBeGreaterThanOrEqual(before);
  });

  it('refresh() sets error state when the API throws', async () => {
    vi.mocked(api.listChannels).mockRejectedValue(new Error('network error'));
    const { result } = renderHook(() => useChannels());

    await act(async () => { await result.current.refresh(); });

    expect(result.current.error).toBe('network error');
  });

  it('refresh() clears a prior error on success', async () => {
    vi.mocked(api.listChannels).mockRejectedValueOnce(new Error('transient'));
    const { result } = renderHook(() => useChannels());
    await act(async () => { await result.current.refresh(); });
    expect(result.current.error).toBe('transient');

    vi.mocked(api.listChannels).mockResolvedValue([]);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.error).toBeNull();
  });

  it('server-deleted non-optimistic channel is dropped on refresh()', async () => {
    vi.mocked(api.listChannels).mockResolvedValueOnce([ch('arn-1'), ch('arn-2')]);
    const { result } = renderHook(() => useChannels());
    await act(async () => { await result.current.refresh(); });
    expect(result.current.channels).toHaveLength(2);

    // Second refresh: server only returns arn-1
    vi.mocked(api.listChannels).mockResolvedValue([ch('arn-1')]);
    await act(async () => { await result.current.refresh(); });

    expect(result.current.channels).toHaveLength(1);
    expect(result.current.channels[0].arn).toBe('arn-1');
  });

  it('optimistic channel is kept even when absent from server response', async () => {
    vi.mocked(api.listChannels).mockResolvedValue([ch('arn-server')]);
    const { result } = renderHook(() => useChannels());

    // Insert an optimistic channel before refresh
    act(() => { result.current.setOptimistic(ch('arn-optimistic')); });

    // Refresh: server doesn't know about arn-optimistic yet
    await act(async () => { await result.current.refresh(); });

    const arns = result.current.channels.map(c => c.arn);
    expect(arns).toContain('arn-optimistic');
    expect(arns).toContain('arn-server');
  });

  it('optimistic channel becomes non-optimistic when confirmed by server', async () => {
    vi.mocked(api.listChannels).mockResolvedValue([]);
    const { result } = renderHook(() => useChannels());

    act(() => { result.current.setOptimistic(ch('arn-new')); });
    expect(result.current.channels.find(c => c.arn === 'arn-new')?._optimistic).toBe(true);

    // Server now includes arn-new
    vi.mocked(api.listChannels).mockResolvedValue([ch('arn-new')]);
    await act(async () => { await result.current.refresh(); });

    expect(result.current.channels.find(c => c.arn === 'arn-new')?._optimistic).toBe(false);
  });

  it('setOptimistic() makes a channel immediately visible', () => {
    vi.mocked(api.listChannels).mockResolvedValue([]);
    const { result } = renderHook(() => useChannels());

    act(() => { result.current.setOptimistic(ch('arn-opt')); });

    expect(result.current.channels).toHaveLength(1);
    expect(result.current.channels[0].arn).toBe('arn-opt');
    expect(result.current.channels[0]._optimistic).toBe(true);
  });

  it('removeChannel() removes a channel immediately', async () => {
    vi.mocked(api.listChannels).mockResolvedValue([ch('arn-1'), ch('arn-2')]);
    const { result } = renderHook(() => useChannels());
    await act(async () => { await result.current.refresh(); });

    act(() => { result.current.removeChannel('arn-1'); });

    expect(result.current.channels).toHaveLength(1);
    expect(result.current.channels[0].arn).toBe('arn-2');
  });

  it('upsertChannel() adds or updates a channel immediately with _optimistic=false', () => {
    vi.mocked(api.listChannels).mockResolvedValue([]);
    const { result } = renderHook(() => useChannels());

    act(() => { result.current.upsertChannel(ch('arn-upserted', { name: 'Upserted' })); });

    const found = result.current.channels.find(c => c.arn === 'arn-upserted');
    expect(found?.name).toBe('Upserted');
    expect(found?._optimistic).toBe(false);
  });
});
