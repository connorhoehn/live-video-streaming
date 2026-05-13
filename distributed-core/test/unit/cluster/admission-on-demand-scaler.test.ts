import { OnDemandScaler } from '../../../src/cluster/admission/OnDemandScaler';
import type { OnDemandScalerConfig, OnDemandScalingEvent } from '../../../src/cluster/admission/OnDemandScaler';

describe('OnDemandScaler', () => {
  const baseConfig: Partial<OnDemandScalerConfig> = {
    initialCapacity: 100,
    maxCapacity: 40000,
    scaleUpThreshold: 0.75,
    scaleDownThreshold: 0.20,
    scaleUpCooldownMs: 1800000,
    scaleDownCooldownMs: 3600000,
    scaleDownChecks: 5,
    evaluationIntervalMs: 60000,
  };

  let currentTime: number;
  let utilizationMap: Map<string, number>;
  let appliedCapacities: Array<{ id: string; capacity: number }>;

  function createScaler(configOverrides?: Partial<OnDemandScalerConfig>) {
    return new OnDemandScaler(
      { ...baseConfig, ...configOverrides },
      (id) => utilizationMap.get(id) ?? 0,
      (id, cap) => appliedCapacities.push({ id, capacity: cap }),
      { nowFn: () => currentTime },
    );
  }

  beforeEach(() => {
    currentTime = 0;
    utilizationMap = new Map();
    appliedCapacities = [];
  });

  // ─── Test 1: registerPartition sets initial capacity ─────────────────────────

  it('registerPartition sets initial capacity', () => {
    const scaler = createScaler();
    scaler.registerPartition('p1');
    expect(scaler.getCapacity('p1')).toBe(100);
  });

  // ─── Test 2: unregisterPartition removes tracking ───────────────────────────

  it('unregisterPartition removes tracking', () => {
    const scaler = createScaler();
    scaler.registerPartition('p1');
    expect(scaler.getCapacity('p1')).toBe(100);
    scaler.unregisterPartition('p1');
    expect(scaler.getCapacity('p1')).toBeUndefined();
  });

  // ─── Test 3: check() no-op when within thresholds ──────────────────────────

  it('check() is a no-op when utilization is within thresholds', () => {
    const scaler = createScaler();
    scaler.registerPartition('p1');
    utilizationMap.set('p1', 0.50); // between 0.20 and 0.75

    scaler.check();

    expect(scaler.getCapacity('p1')).toBe(100);
    expect(appliedCapacities).toHaveLength(0);
    expect(scaler.getScalingEvents()).toHaveLength(0);
  });

  // ─── Test 4: check() doubles on high utilization ────────────────────────────

  it('check() doubles capacity when utilization >= scaleUpThreshold', () => {
    const scaler = createScaler();
    scaler.registerPartition('p1');
    utilizationMap.set('p1', 0.80);

    scaler.check();

    expect(scaler.getCapacity('p1')).toBe(200);
    expect(appliedCapacities).toEqual([{ id: 'p1', capacity: 200 }]);
  });

  // ─── Test 5: check() jumps to historical peak if > doubled ─────────────────

  it('check() jumps to historical peak if it exceeds doubled value', () => {
    const scaler = createScaler();
    scaler.registerPartition('p1');
    utilizationMap.set('p1', 0.80);

    // Scale up several times to build a high peak
    scaler.check(); // 100 -> 200
    currentTime += 1800000;
    scaler.check(); // 200 -> 400
    currentTime += 1800000;
    scaler.check(); // 400 -> 800

    expect(scaler.getCapacity('p1')).toBe(800);

    // Now scale down to 100
    utilizationMap.set('p1', 0.10);
    currentTime += 3600000;
    for (let i = 0; i < 5; i++) scaler.check(); // lowCount reaches 5 -> halves to 400
    currentTime += 3600000;
    for (let i = 0; i < 5; i++) scaler.check(); // -> 200
    currentTime += 3600000;
    for (let i = 0; i < 5; i++) scaler.check(); // -> 100

    expect(scaler.getCapacity('p1')).toBe(100);

    // Now scale up again — doubled would be 200, but peak is 800
    utilizationMap.set('p1', 0.80);
    currentTime += 1800000;
    scaler.check();

    expect(scaler.getCapacity('p1')).toBe(800);
  });

  // ─── Test 6: check() caps at maxCapacity ────────────────────────────────────

  it('check() caps at maxCapacity', () => {
    const scaler = createScaler({ initialCapacity: 25000, maxCapacity: 40000 });
    scaler.registerPartition('p1');
    utilizationMap.set('p1', 0.80);

    scaler.check(); // 25000 * 2 = 50000, capped at 40000

    expect(scaler.getCapacity('p1')).toBe(40000);
    expect(appliedCapacities[0]).toEqual({ id: 'p1', capacity: 40000 });
  });

  // ─── Test 7: check() halves after scaleDownChecks low readings ──────────────

  it('check() halves capacity after scaleDownChecks consecutive low readings', () => {
    const scaler = createScaler({ scaleDownChecks: 3 });
    scaler.registerPartition('p1');

    // First scale up so we have room to scale down
    utilizationMap.set('p1', 0.80);
    scaler.check(); // 100 -> 200

    // Now go low
    utilizationMap.set('p1', 0.10);
    currentTime += 3600000; // ensure cooldown is clear

    scaler.check(); // lowCount = 1
    scaler.check(); // lowCount = 2
    expect(scaler.getCapacity('p1')).toBe(200); // not yet

    scaler.check(); // lowCount = 3 -> halves
    expect(scaler.getCapacity('p1')).toBe(100);
  });

  // ─── Test 8: check() floors at initialCapacity ─────────────────────────────

  it('check() floors at initialCapacity on scale-down', () => {
    const scaler = createScaler({ initialCapacity: 100, scaleDownChecks: 2 });
    scaler.registerPartition('p1');

    // Scale up first
    utilizationMap.set('p1', 0.80);
    scaler.check(); // 100 -> 200

    // Scale down
    utilizationMap.set('p1', 0.10);
    currentTime += 3600000;
    scaler.check();
    scaler.check(); // lowCount 2 -> halves to 100

    expect(scaler.getCapacity('p1')).toBe(100);

    // Try to scale down again — should stay at 100
    currentTime += 3600000;
    scaler.check();
    scaler.check();

    expect(scaler.getCapacity('p1')).toBe(100);
  });

  // ─── Test 9: Scale-up cooldown respected ────────────────────────────────────

  it('respects scale-up cooldown', () => {
    const scaler = createScaler({ scaleUpCooldownMs: 5000 });
    scaler.registerPartition('p1');
    utilizationMap.set('p1', 0.80);

    scaler.check(); // 100 -> 200
    expect(scaler.getCapacity('p1')).toBe(200);

    currentTime += 2000; // only 2s, cooldown is 5s
    scaler.check();
    expect(scaler.getCapacity('p1')).toBe(200); // blocked

    currentTime += 3000; // now at 5s total
    scaler.check();
    expect(scaler.getCapacity('p1')).toBe(400); // allowed
  });

  // ─── Test 10: Scale-down cooldown respected ─────────────────────────────────

  it('respects scale-down cooldown', () => {
    const scaler = createScaler({
      scaleDownCooldownMs: 10000,
      scaleDownChecks: 1,
    });
    scaler.registerPartition('p1');

    // Scale up
    utilizationMap.set('p1', 0.80);
    scaler.check(); // 100 -> 200
    currentTime += 1800000;
    scaler.check(); // 200 -> 400

    // First scale-down
    utilizationMap.set('p1', 0.10);
    currentTime += 10000; // cooldown satisfied (never scaled down before)
    scaler.check(); // lowCount = 1 -> halves to 200
    expect(scaler.getCapacity('p1')).toBe(200);

    // Immediate second attempt — cooldown blocks
    scaler.check(); // lowCount = 1 but cooldown not expired
    expect(scaler.getCapacity('p1')).toBe(200);

    // After cooldown
    currentTime += 10000;
    scaler.check(); // lowCount = 1 -> halves to 100
    expect(scaler.getCapacity('p1')).toBe(100);
  });

  // ─── Test 11: start/stop/isRunning lifecycle ────────────────────────────────

  it('start/stop/isRunning lifecycle works correctly', () => {
    const scaler = createScaler();

    expect(scaler.isRunning()).toBe(false);

    scaler.start();
    expect(scaler.isRunning()).toBe(true);

    // Starting again is idempotent
    scaler.start();
    expect(scaler.isRunning()).toBe(true);

    scaler.stop();
    expect(scaler.isRunning()).toBe(false);

    // Stopping again is idempotent
    scaler.stop();
    expect(scaler.isRunning()).toBe(false);
  });

  // ─── Test 12: getScalingEvents accumulates events ───────────────────────────

  it('getScalingEvents accumulates all scaling events', () => {
    const scaler = createScaler({ scaleDownChecks: 1 });
    scaler.registerPartition('p1');

    utilizationMap.set('p1', 0.80);
    currentTime = 1000;
    scaler.check(); // scale up 100 -> 200

    utilizationMap.set('p1', 0.10);
    currentTime += 3600000;
    scaler.check(); // scale down 200 -> 100

    const events = scaler.getScalingEvents();
    expect(events).toHaveLength(2);

    expect(events[0]).toEqual({
      partitionId: 'p1',
      timestamp: 1000,
      direction: 'up',
      previousCapacity: 100,
      newCapacity: 200,
    });

    expect(events[1]).toEqual({
      partitionId: 'p1',
      timestamp: 1000 + 3600000,
      direction: 'down',
      previousCapacity: 200,
      newCapacity: 100,
    });
  });

  // ─── Test 13: Multiple partitions scale independently ──────────────────────

  it('multiple partitions scale independently', () => {
    const scaler = createScaler();
    scaler.registerPartition('p1');
    scaler.registerPartition('p2');

    utilizationMap.set('p1', 0.80);
    utilizationMap.set('p2', 0.50);

    scaler.check();

    expect(scaler.getCapacity('p1')).toBe(200); // scaled up
    expect(scaler.getCapacity('p2')).toBe(100); // unchanged

    utilizationMap.set('p1', 0.50);
    utilizationMap.set('p2', 0.90);
    currentTime += 1800000;

    scaler.check();

    expect(scaler.getCapacity('p1')).toBe(200); // unchanged
    expect(scaler.getCapacity('p2')).toBe(200); // scaled up
  });

  // ─── Test 14: Historical peak retained after scale-down ────────────────────

  it('historical peak is retained after scale-down', () => {
    const scaler = createScaler({ scaleDownChecks: 1, scaleUpCooldownMs: 0, scaleDownCooldownMs: 0 });
    scaler.registerPartition('p1');

    // Scale up to peak of 400
    utilizationMap.set('p1', 0.80);
    scaler.check(); // 100 -> 200
    scaler.check(); // 200 -> 400

    // Scale down
    utilizationMap.set('p1', 0.10);
    scaler.check(); // 400 -> 200
    scaler.check(); // 200 -> 100

    expect(scaler.getCapacity('p1')).toBe(100);

    // Scale back up — should jump to peak (400), not just double (200)
    utilizationMap.set('p1', 0.80);
    scaler.check();
    expect(scaler.getCapacity('p1')).toBe(400);
  });
});
