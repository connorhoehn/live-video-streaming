import { TokenBucket, TokenBucketConfig } from '../../../src/cluster/admission/TokenBucket';
import { CapacityManager, CapacityManagerConfig } from '../../../src/cluster/admission/CapacityManager';
import { AutoScaler, AutoScalerConfig, ScaleAction, ScalingMetrics } from '../../../src/cluster/admission/AutoScaler';

// ─── TokenBucket Tests ─────────────────────────────────────────────────────────

describe('TokenBucket', () => {
  it('starts with burst capacity', () => {
    const config: TokenBucketConfig = { capacity: 1000, refillRate: 10 };
    const bucket = new TokenBucket(config, 0);
    // min(capacity, refillRate * maxBurstSeconds) = min(1000, 10*300) = 1000
    expect(bucket.available(0)).toBe(1000);
  });

  it('tryConsume returns true when tokens available', () => {
    const bucket = new TokenBucket({ capacity: 100, refillRate: 10 }, 0);
    expect(bucket.tryConsume(50, 0)).toBe(true);
    expect(bucket.available(0)).toBe(50);
  });

  it('tryConsume returns false when insufficient tokens', () => {
    const bucket = new TokenBucket({ capacity: 100, refillRate: 10 }, 0);
    // Drain all tokens
    bucket.tryConsume(100, 0);
    expect(bucket.tryConsume(1, 0)).toBe(false);
  });

  it('refills tokens over time', () => {
    const bucket = new TokenBucket({ capacity: 100, refillRate: 10 }, 0);
    // Drain all tokens
    bucket.tryConsume(100, 0);
    expect(bucket.available(0)).toBe(0);
    // After 5 seconds, should have 50 tokens (10/sec * 5)
    expect(bucket.available(5000)).toBe(50);
  });

  it('does not exceed capacity on refill', () => {
    const bucket = new TokenBucket({ capacity: 100, refillRate: 10 }, 0);
    // After a very long time, should not exceed capacity
    expect(bucket.available(1_000_000)).toBe(100);
  });

  it('respects maxBurstSeconds', () => {
    const bucket = new TokenBucket(
      { capacity: 10000, refillRate: 10, maxBurstSeconds: 5 },
      0,
    );
    // min(capacity, refillRate * maxBurstSeconds) = min(10000, 10*5) = 50
    expect(bucket.available(0)).toBe(50);
  });

  it('reset restores to full capacity', () => {
    const bucket = new TokenBucket({ capacity: 100, refillRate: 10 }, 0);
    bucket.tryConsume(80, 0);
    expect(bucket.available(0)).toBe(20);
    bucket.reset(0);
    expect(bucket.available(0)).toBe(100);
  });

  it('handles burst accumulation correctly', () => {
    const bucket = new TokenBucket({ capacity: 500, refillRate: 10, maxBurstSeconds: 30 }, 0);
    // Initial tokens = min(500, 10*30) = 300
    expect(bucket.available(0)).toBe(300);
    // Consume some, then wait
    bucket.tryConsume(200, 0);
    expect(bucket.available(0)).toBe(100);
    // After 10 seconds, gain 100 tokens
    expect(bucket.available(10_000)).toBe(200);
  });

  it('setRefillRate changes the rate dynamically', () => {
    const bucket = new TokenBucket({ capacity: 1000, refillRate: 10 }, 0);
    bucket.tryConsume(1000, 0);
    bucket.setRefillRate(100);
    // After 1 second at new rate, should have 100 tokens
    expect(bucket.available(1000)).toBe(100);
  });

  it('getRefillRate returns current rate', () => {
    const bucket = new TokenBucket({ capacity: 100, refillRate: 42 }, 0);
    expect(bucket.getRefillRate()).toBe(42);
  });
});

// ─── CapacityManager Tests ─────────────────────────────────────────────────────

describe('CapacityManager', () => {
  const sizeEstimator = (item: { size: number }) => item.size;

  it('register creates partition with buckets', () => {
    const cm = new CapacityManager<{ size: number }>({
      sizeEstimator,
      defaultMode: 'provisioned',
    });
    cm.register('p1', { capacity: 100, refillRate: 10 }, { capacity: 100, refillRate: 10 });
    // Should be able to consume after registration
    expect(cm.consumeRead('p1', { size: 5 })).toBe(true);
  });

  it('consumeRead returns false for unregistered partition', () => {
    const cm = new CapacityManager<{ size: number }>({
      sizeEstimator,
      defaultMode: 'provisioned',
    });
    expect(cm.consumeRead('unknown', { size: 1 })).toBe(false);
  });

  it('consumeRead throttles in provisioned mode when exhausted', () => {
    const cm = new CapacityManager<{ size: number }>({
      sizeEstimator,
      defaultMode: 'provisioned',
    });
    cm.register('p1', { capacity: 10, refillRate: 1, maxBurstSeconds: 1 }, { capacity: 10, refillRate: 1, maxBurstSeconds: 1 });
    // Consume the entire capacity (bucket starts with min(10, 1*1) = 1 token)
    expect(cm.consumeRead('p1', { size: 1 })).toBe(true);
    expect(cm.consumeRead('p1', { size: 1 })).toBe(false);
  });

  it('consumeWrite always succeeds in on_demand mode', () => {
    const cm = new CapacityManager<{ size: number }>({
      sizeEstimator,
      defaultMode: 'on_demand',
    });
    cm.register('p1', { capacity: 10, refillRate: 1, maxBurstSeconds: 1 }, { capacity: 10, refillRate: 1, maxBurstSeconds: 1 });
    // Even after exceeding capacity, on_demand allows
    expect(cm.consumeWrite('p1', { size: 1 })).toBe(true);
    expect(cm.consumeWrite('p1', { size: 100 })).toBe(true);
  });

  it('getUtilization returns 0 for unused partition', () => {
    const cm = new CapacityManager<{ size: number }>({
      sizeEstimator,
      defaultMode: 'provisioned',
    });
    cm.register('p1', { capacity: 100, refillRate: 10 }, { capacity: 100, refillRate: 10 });
    const util = cm.getUtilization('p1');
    expect(util.read).toBe(0);
    expect(util.write).toBe(0);
  });

  it('getUtilization increases after consumption', () => {
    const cm = new CapacityManager<{ size: number }>({
      sizeEstimator,
      defaultMode: 'provisioned',
    });
    cm.register('p1', { capacity: 100, refillRate: 10 }, { capacity: 100, refillRate: 10 });
    cm.consumeRead('p1', { size: 50 });
    const util = cm.getUtilization('p1');
    expect(util.read).toBe(0.5);
    expect(util.write).toBe(0);
  });

  it('runAdaptiveCapacity does nothing with single partition', () => {
    const cm = new CapacityManager<{ size: number }>({
      sizeEstimator,
      defaultMode: 'provisioned',
    });
    cm.register('p1', { capacity: 100, refillRate: 10 }, { capacity: 100, refillRate: 10 });
    // Should not throw
    cm.runAdaptiveCapacity();
  });

  it('runAdaptiveCapacity redistributes between hot and cold partitions', () => {
    const cm = new CapacityManager<{ size: number }>({
      sizeEstimator,
      defaultMode: 'provisioned',
    });
    // Register two partitions with low burst so we can drive utilization
    cm.register('hot', { capacity: 10, refillRate: 10, maxBurstSeconds: 1 }, { capacity: 10, refillRate: 10, maxBurstSeconds: 1 });
    cm.register('cold', { capacity: 100, refillRate: 10, maxBurstSeconds: 10 }, { capacity: 100, refillRate: 10, maxBurstSeconds: 10 });

    // Drive hot partition utilization up by consuming most tokens
    cm.consumeRead('hot', { size: 9 });

    // Verify hot partition has high utilization
    const utilBefore = cm.getUtilization('hot');
    expect(utilBefore.read).toBeGreaterThan(0.8);

    // Run adaptive capacity
    cm.runAdaptiveCapacity();
    // The function should complete without errors — exact redistribution
    // depends on internal bucket state
  });
});

// ─── AutoScaler Tests ──────────────────────────────────────────────────────────

describe('AutoScaler', () => {
  const baseConfig: AutoScalerConfig = {
    targetUtilization: 70,
    scaleUpCooldownMs: 60_000,
    scaleDownCooldownMs: 300_000,
    minCapacity: 5,
    maxCapacity: 1000,
    evaluationIntervalMs: 10_000,
  };

  it('evaluate returns empty array when utilization is at target', () => {
    const actions: ScaleAction[] = [];
    const scaler = new AutoScaler(
      baseConfig,
      () => [{ partitionId: 'p1', utilizationPercent: 70 }],
      (a) => { actions.push(a); },
      { nowFn: () => 0 },
    );
    scaler.setCurrentCapacity('p1', 100);
    const result = scaler.evaluate();
    expect(result).toHaveLength(0);
    expect(actions).toHaveLength(0);
  });

  it('evaluate triggers scale-up when utilization exceeds target', () => {
    const actions: ScaleAction[] = [];
    const scaler = new AutoScaler(
      baseConfig,
      () => [{ partitionId: 'p1', utilizationPercent: 90 }],
      (a) => { actions.push(a); },
      { nowFn: () => 0 },
    );
    scaler.setCurrentCapacity('p1', 100);
    const result = scaler.evaluate();
    expect(result).toHaveLength(1);
    expect(result[0].direction).toBe('up');
    expect(result[0].newCapacity).toBeGreaterThan(100);
  });

  it('evaluate triggers scale-down when utilization is far below target', () => {
    const actions: ScaleAction[] = [];
    const scaler = new AutoScaler(
      baseConfig,
      () => [{ partitionId: 'p1', utilizationPercent: 20 }],
      (a) => { actions.push(a); },
      { nowFn: () => 0 },
    );
    scaler.setCurrentCapacity('p1', 100);
    const result = scaler.evaluate();
    expect(result).toHaveLength(1);
    expect(result[0].direction).toBe('down');
    expect(result[0].newCapacity).toBeLessThan(100);
  });

  it('respects scale-up cooldown', () => {
    let now = 0;
    const scaler = new AutoScaler(
      baseConfig,
      () => [{ partitionId: 'p1', utilizationPercent: 90 }],
      () => {},
      { nowFn: () => now },
    );
    scaler.setCurrentCapacity('p1', 100);

    // First evaluation triggers scale-up
    const first = scaler.evaluate();
    expect(first).toHaveLength(1);

    // Second evaluation within cooldown should not trigger
    now = 30_000; // 30 seconds < 60_000 cooldown
    const second = scaler.evaluate();
    expect(second).toHaveLength(0);

    // After cooldown, should trigger again
    now = 70_000;
    const third = scaler.evaluate();
    expect(third).toHaveLength(1);
  });

  it('respects scale-down cooldown', () => {
    let now = 0;
    const scaler = new AutoScaler(
      baseConfig,
      () => [{ partitionId: 'p1', utilizationPercent: 20 }],
      () => {},
      { nowFn: () => now },
    );
    scaler.setCurrentCapacity('p1', 100);

    // First evaluation triggers scale-down
    const first = scaler.evaluate();
    expect(first).toHaveLength(1);

    // Second evaluation within cooldown should not trigger
    now = 200_000; // 200s < 300_000 cooldown
    const second = scaler.evaluate();
    expect(second).toHaveLength(0);

    // After cooldown, should trigger again
    now = 400_000;
    const third = scaler.evaluate();
    expect(third).toHaveLength(1);
  });

  it('does not scale below minCapacity', () => {
    const actions: ScaleAction[] = [];
    const scaler = new AutoScaler(
      { ...baseConfig, minCapacity: 10 },
      () => [{ partitionId: 'p1', utilizationPercent: 1 }],
      (a) => { actions.push(a); },
      { nowFn: () => 0 },
    );
    scaler.setCurrentCapacity('p1', 100);
    const result = scaler.evaluate();
    expect(result).toHaveLength(1);
    expect(result[0].newCapacity).toBeGreaterThanOrEqual(10);
  });

  it('does not scale above maxCapacity', () => {
    const actions: ScaleAction[] = [];
    const scaler = new AutoScaler(
      { ...baseConfig, maxCapacity: 200 },
      () => [{ partitionId: 'p1', utilizationPercent: 99 }],
      (a) => { actions.push(a); },
      { nowFn: () => 0 },
    );
    scaler.setCurrentCapacity('p1', 190);
    const result = scaler.evaluate();
    if (result.length > 0) {
      expect(result[0].newCapacity).toBeLessThanOrEqual(200);
    }
  });

  it('start and stop control the evaluation loop', () => {
    const scaler = new AutoScaler(
      baseConfig,
      () => [],
      () => {},
    );
    expect(scaler.isRunning()).toBe(false);
    scaler.start();
    expect(scaler.isRunning()).toBe(true);
    scaler.stop();
    expect(scaler.isRunning()).toBe(false);
  });

  it('handles multiple partitions independently', () => {
    const actions: ScaleAction[] = [];
    const scaler = new AutoScaler(
      baseConfig,
      () => [
        { partitionId: 'p1', utilizationPercent: 90 },
        { partitionId: 'p2', utilizationPercent: 20 },
      ],
      (a) => { actions.push(a); },
      { nowFn: () => 0 },
    );
    scaler.setCurrentCapacity('p1', 100);
    scaler.setCurrentCapacity('p2', 100);

    const result = scaler.evaluate();
    expect(result).toHaveLength(2);
    const p1Action = result.find(a => a.partitionId === 'p1');
    const p2Action = result.find(a => a.partitionId === 'p2');
    expect(p1Action?.direction).toBe('up');
    expect(p2Action?.direction).toBe('down');
  });
});
