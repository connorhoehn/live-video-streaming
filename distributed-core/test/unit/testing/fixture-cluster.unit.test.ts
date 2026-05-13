import { FixtureCluster } from '../../../src/testing/FixtureCluster';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';

describe('FixtureCluster', () => {
  let cluster: FixtureCluster | null = null;

  afterEach(async () => {
    if (cluster) {
      await cluster.stop();
      cluster = null;
    }
    InMemoryAdapter.clearRegistry();
  }, 30000);

  it('defaults to size 3 with in-memory transport', () => {
    cluster = new FixtureCluster();
    expect(cluster.size).toBe(3);
    expect(cluster.isStarted()).toBe(false);
  });

  it('respects size override', async () => {
    cluster = new FixtureCluster({ size: 4 });
    await cluster.start();
    expect(cluster.size).toBe(4);
    expect(cluster.getNodes()).toHaveLength(4);
  }, 30000);

  it('start() launches every node and isStarted() flips true', async () => {
    cluster = new FixtureCluster({ size: 2 });
    await cluster.start();

    expect(cluster.isStarted()).toBe(true);
    for (const node of cluster.getNodes()) {
      expect(node.isRunning()).toBe(true);
    }
  }, 30000);

  it('start() is idempotent', async () => {
    cluster = new FixtureCluster({ size: 2 });
    await cluster.start();
    await cluster.start(); // second call is a no-op
    expect(cluster.isStarted()).toBe(true);
  }, 30000);

  it('stop() before start() is safe', async () => {
    cluster = new FixtureCluster({ size: 2 });
    await cluster.stop();
    expect(cluster.isStarted()).toBe(false);
  });

  it('getNode() throws before start()', () => {
    cluster = new FixtureCluster({ size: 2 });
    expect(() => cluster!.getNode(0)).toThrow(/start\(\)/);
  });

  it('waitForConvergence() resolves true once all nodes see each other', async () => {
    cluster = new FixtureCluster({ size: 3 });
    await cluster.start();

    const converged = await cluster.waitForConvergence(10000);
    expect(converged).toBe(true);
    expect(cluster.allReady()).toBe(true);
  }, 30000);

  it('waitForConvergence() returns false on timeout when never converging', async () => {
    // size 1 always converges trivially, so to force a timeout we need a
    // multi-node cluster that hasn't been started yet.
    cluster = new FixtureCluster({ size: 3 });
    // Bring up only the underlying handle without starting nodes
    // (start() of FixtureCluster does both).
    await (cluster as unknown as { handle: null }).handle; // no-op, but creates handle
    // Manually create cluster handle by calling start then immediately stop nodes:
    await cluster.start();
    // Stop two of the three nodes — remaining node sees 1 member, but expects 3.
    await cluster.kill(1);
    await cluster.kill(2);

    const result = await cluster.waitForConvergence(150);
    expect(result).toBe(false);
  }, 30000);

  it('kill(index) gracefully stops the node', async () => {
    cluster = new FixtureCluster({ size: 3 });
    await cluster.start();

    await cluster.kill(1);
    expect(cluster.getNode(1).isRunning()).toBe(false);
    // Other nodes still up
    expect(cluster.getNode(0).isRunning()).toBe(true);
    expect(cluster.getNode(2).isRunning()).toBe(true);
  }, 30000);

  it('allReady() returns false before start()', () => {
    cluster = new FixtureCluster({ size: 2 });
    expect(cluster.allReady()).toBe(false);
  });

  it('respects per-node overrides via the underlying createCluster options', async () => {
    cluster = new FixtureCluster({
      size: 2,
      nodes: [{ id: 'fixture-alpha' }, { id: 'fixture-beta' }],
    });
    await cluster.start();

    expect(cluster.getNodeById('fixture-alpha')?.id).toBe('fixture-alpha');
    expect(cluster.getNodeById('fixture-beta')?.id).toBe('fixture-beta');
  }, 30000);
});
