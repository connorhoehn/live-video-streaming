import {
  CompactionStrategyFactory,
} from '../../../../src/persistence/compaction/CompactionStrategyFactory';
import { TimeBasedCompactionStrategy } from '../../../../src/persistence/compaction/TimeBasedCompactionStrategy';
import { SizeTieredCompactionStrategy } from '../../../../src/persistence/compaction/SizeTieredCompactionStrategy';
import { VacuumBasedCompactionStrategy } from '../../../../src/persistence/compaction/VacuumBasedCompactionStrategy';
import { LeveledCompactionStrategy } from '../../../../src/persistence/compaction/LeveledCompactionStrategy';

describe('CompactionStrategyFactory', () => {
  // ── create() ──────────────────────────────────────────────────────────

  it('create("time-based") returns a TimeBasedCompactionStrategy', () => {
    expect(CompactionStrategyFactory.create('time-based')).toBeInstanceOf(TimeBasedCompactionStrategy);
  });

  it('create("size-tiered") returns a SizeTieredCompactionStrategy', () => {
    expect(CompactionStrategyFactory.create('size-tiered')).toBeInstanceOf(SizeTieredCompactionStrategy);
  });

  it('create("vacuum-based") returns a VacuumBasedCompactionStrategy', () => {
    expect(CompactionStrategyFactory.create('vacuum-based')).toBeInstanceOf(VacuumBasedCompactionStrategy);
  });

  it('create("leveled") returns a LeveledCompactionStrategy', () => {
    expect(CompactionStrategyFactory.create('leveled')).toBeInstanceOf(LeveledCompactionStrategy);
  });

  it('create throws for an unknown strategy type', () => {
    expect(() => CompactionStrategyFactory.create('unknown' as never)).toThrow(
      'Unknown compaction strategy type: unknown',
    );
  });

  // ── getAvailableStrategies() ──────────────────────────────────────────

  it('getAvailableStrategies returns all four types', () => {
    const types = CompactionStrategyFactory.getAvailableStrategies();
    expect(types.sort()).toEqual(['leveled', 'size-tiered', 'time-based', 'vacuum-based']);
  });

  // ── getDefaultConfig() ────────────────────────────────────────────────

  it('getDefaultConfig("time-based") contains expected keys', () => {
    const cfg = CompactionStrategyFactory.getDefaultConfig('time-based');
    expect(cfg).toMatchObject({
      maxSegmentAge: expect.any(Number),
      maxSegmentSize: expect.any(Number),
      tombstoneThreshold: expect.any(Number),
      checkpointLagThreshold: expect.any(Number),
    });
  });

  it('getDefaultConfig("size-tiered") contains expected keys', () => {
    const cfg = CompactionStrategyFactory.getDefaultConfig('size-tiered');
    expect(cfg).toMatchObject({
      sizeTiers: expect.any(Array),
      maxSegmentsPerTier: expect.any(Number),
      minSegmentSize: expect.any(Number),
    });
  });

  it('getDefaultConfig("vacuum-based") contains expected keys', () => {
    const cfg = CompactionStrategyFactory.getDefaultConfig('vacuum-based');
    expect(cfg).toMatchObject({
      deadTupleThreshold: expect.any(Number),
      fragmentationThreshold: expect.any(Number),
      vacuumIntervalMs: expect.any(Number),
    });
  });

  it('getDefaultConfig("leveled") contains expected keys', () => {
    const cfg = CompactionStrategyFactory.getDefaultConfig('leveled');
    expect(cfg).toMatchObject({
      maxLevels: expect.any(Number),
      levelSizeMultiplier: expect.any(Number),
      level0SegmentLimit: expect.any(Number),
      baseLevelSize: expect.any(Number),
    });
  });

  // ── createFromConfig() ────────────────────────────────────────────────

  it('createFromConfig merges caller config over defaults', () => {
    const strategy = CompactionStrategyFactory.createFromConfig({
      type: 'time-based',
      config: { maxSegmentAge: 9999 },
    });
    expect(strategy).toBeInstanceOf(TimeBasedCompactionStrategy);
  });

  it('createFromConfig with no config uses defaults', () => {
    const strategy = CompactionStrategyFactory.createFromConfig({ type: 'leveled' });
    expect(strategy).toBeInstanceOf(LeveledCompactionStrategy);
  });

  // ── recommendStrategy() ───────────────────────────────────────────────

  it('recommends size-tiered for write-heavy + high-throughput workloads', () => {
    expect(CompactionStrategyFactory.recommendStrategy({
      writeHeavy: true,
      highThroughputWrites: true,
    })).toBe('size-tiered');
  });

  it('recommends vacuum-based for read-heavy + low-latency workloads', () => {
    expect(CompactionStrategyFactory.recommendStrategy({
      readHeavy: true,
      lowLatencyReads: true,
    })).toBe('vacuum-based');
  });

  it('recommends leveled for mixed workloads', () => {
    expect(CompactionStrategyFactory.recommendStrategy({ mixedWorkload: true })).toBe('leveled');
  });

  it('recommends time-based when storage efficiency is the priority', () => {
    expect(CompactionStrategyFactory.recommendStrategy({
      storageEfficiencyPriority: true,
    })).toBe('time-based');
  });

  it('recommends time-based by default when no profile flags are set', () => {
    expect(CompactionStrategyFactory.recommendStrategy({})).toBe('time-based');
  });
});
