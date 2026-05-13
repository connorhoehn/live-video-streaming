import { LeaderElector } from '../../../../src/controlplane/operator/leaderElection';
import { KubeConfig } from '@kubernetes/client-node';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeApi(overrides: Record<string, unknown> = {}) {
  return {
    readNamespacedLease: jest.fn().mockRejectedValue({ response: { statusCode: 404 } }),
    createNamespacedLease: jest.fn().mockResolvedValue({}),
    replaceNamespacedLease: jest.fn().mockResolvedValue({}),
    ...overrides,
  };
}

function makeKc(api: ReturnType<typeof makeApi>): KubeConfig {
  return { makeApiClient: jest.fn().mockReturnValue(api) } as unknown as KubeConfig;
}

function makeOpts(overrides: Record<string, unknown> = {}) {
  return {
    leaseName: 'test-lease',
    namespace: 'test-ns',
    holderIdentity: 'test-node',
    leaseDurationSeconds: 15,
    retryPeriodMs: 0,
    onStartedLeading: jest.fn().mockResolvedValue(undefined),
    onStoppedLeading: jest.fn(),
    ...overrides,
  };
}

function makeLease(holderIdentity: string, renewedSecondsAgo: number) {
  return {
    spec: {
      holderIdentity,
      leaseDurationSeconds: 15,
      renewTime: new Date(Date.now() - renewedSecondsAgo * 1000),
      leaseTransitions: 0,
    },
  };
}

async function tryAcquire(elector: LeaderElector): Promise<boolean> {
  return (elector as unknown as { tryAcquireOrRenew(): Promise<boolean> }).tryAcquireOrRenew();
}

// ── stop() ────────────────────────────────────────────────────────────────────

describe('stop()', () => {
  it('does not call onStoppedLeading when not the leader', () => {
    const opts = makeOpts();
    const elector = new LeaderElector(makeKc(makeApi()), opts);
    elector.stop();
    expect(opts.onStoppedLeading).not.toHaveBeenCalled();
  });

  it('calls onStoppedLeading when currently the leader', async () => {
    const opts = makeOpts();
    const elector = new LeaderElector(makeKc(makeApi()), opts);
    // acquire leadership, stop from within onStartedLeading
    (opts.onStartedLeading as jest.Mock).mockImplementation(async () => elector.stop());
    await elector.run();
    expect(opts.onStoppedLeading).toHaveBeenCalled();
  });
});

// ── tryAcquireOrRenew() ───────────────────────────────────────────────────────

describe('tryAcquireOrRenew()', () => {
  it('returns false when readNamespacedLease throws a non-404 error', async () => {
    const api = makeApi({ readNamespacedLease: jest.fn().mockRejectedValue(new Error('timeout')) });
    const elector = new LeaderElector(makeKc(api), makeOpts());
    expect(await tryAcquire(elector)).toBe(false);
  });

  it('returns false when readNamespacedLease throws a 500 (isNotFound=false)', async () => {
    const api = makeApi({ readNamespacedLease: jest.fn().mockRejectedValue({ response: { statusCode: 500 } }) });
    const elector = new LeaderElector(makeKc(api), makeOpts());
    expect(await tryAcquire(elector)).toBe(false);
  });

  it('returns false when readNamespacedLease throws null (isNotFound null-guard)', async () => {
    const api = makeApi({ readNamespacedLease: jest.fn().mockRejectedValue(null) });
    const elector = new LeaderElector(makeKc(api), makeOpts());
    expect(await tryAcquire(elector)).toBe(false);
  });

  it('creates a new lease when none exists (404) and returns true', async () => {
    const elector = new LeaderElector(makeKc(makeApi()), makeOpts());
    expect(await tryAcquire(elector)).toBe(true);
  });

  it('returns false when no existing lease and createNamespacedLease fails', async () => {
    const api = makeApi({ createNamespacedLease: jest.fn().mockRejectedValue(new Error('conflict')) });
    const elector = new LeaderElector(makeKc(api), makeOpts());
    expect(await tryAcquire(elector)).toBe(false);
  });

  it('renews the lease when same holder and not expired → returns true', async () => {
    const api = makeApi({ readNamespacedLease: jest.fn().mockResolvedValue({ body: makeLease('test-node', 3) }) });
    const elector = new LeaderElector(makeKc(api), makeOpts());
    expect(await tryAcquire(elector)).toBe(true);
    expect(api.replaceNamespacedLease).toHaveBeenCalled();
    const spec = (api.replaceNamespacedLease.mock.calls[0][2] as { spec: { leaseTransitions: number } }).spec;
    expect(spec.leaseTransitions).toBe(0); // same holder → no increment
  });

  it('returns false when same holder and replaceNamespacedLease fails', async () => {
    const api = makeApi({
      readNamespacedLease: jest.fn().mockResolvedValue({ body: makeLease('test-node', 3) }),
      replaceNamespacedLease: jest.fn().mockRejectedValue(new Error('conflict')),
    });
    const elector = new LeaderElector(makeKc(api), makeOpts());
    expect(await tryAcquire(elector)).toBe(false);
  });

  it('returns false when different holder holds a non-expired lease', async () => {
    const api = makeApi({ readNamespacedLease: jest.fn().mockResolvedValue({ body: makeLease('other-node', 3) }) });
    const elector = new LeaderElector(makeKc(api), makeOpts());
    expect(await tryAcquire(elector)).toBe(false);
    expect(api.replaceNamespacedLease).not.toHaveBeenCalled();
  });

  it('takes over an expired foreign lease and increments leaseTransitions', async () => {
    const api = makeApi({ readNamespacedLease: jest.fn().mockResolvedValue({ body: makeLease('other-node', 20) }) });
    const elector = new LeaderElector(makeKc(api), makeOpts());
    expect(await tryAcquire(elector)).toBe(true);
    const spec = (api.replaceNamespacedLease.mock.calls[0][2] as { spec: { leaseTransitions: number } }).spec;
    expect(spec.leaseTransitions).toBe(1);
  });

  it('treats missing renewTime as expired and renews successfully', async () => {
    const lease = { spec: { holderIdentity: 'test-node', leaseDurationSeconds: 15, renewTime: undefined, leaseTransitions: 0 } };
    const api = makeApi({ readNamespacedLease: jest.fn().mockResolvedValue({ body: lease }) });
    const elector = new LeaderElector(makeKc(api), makeOpts());
    expect(await tryAcquire(elector)).toBe(true);
  });
});

// ── run() happy path ──────────────────────────────────────────────────────────

describe('run()', () => {
  it('sets isLeader=true and calls onStartedLeading when lease is acquired', async () => {
    const opts = makeOpts();
    const elector = new LeaderElector(makeKc(makeApi()), opts);
    (opts.onStartedLeading as jest.Mock).mockImplementation(async () => elector.stop());
    await elector.run();
    expect(opts.onStartedLeading).toHaveBeenCalledTimes(1);
  });

  it('calls release() (onStoppedLeading) when onStartedLeading rejects', async () => {
    const opts = makeOpts({ onStartedLeading: jest.fn().mockRejectedValue(new Error('boom')) });
    let callCount = 0;
    const api = makeApi({
      readNamespacedLease: jest.fn().mockImplementation(() => {
        callCount++;
        // First call: 404 → create new lease (acquired=true, becomes leader)
        // Second call: non-404 error → acquired=false so loop can exit via while(running)
        if (callCount === 1) return Promise.reject({ response: { statusCode: 404 } });
        return Promise.reject(new Error('timeout'));
      }),
    });
    const elector = new LeaderElector(makeKc(api), opts);
    await elector.run();
    expect(opts.onStoppedLeading).toHaveBeenCalled();
  });
});
