import {
  CompactionStrategy,
  CompactionPlan,
  CompactionResult,
  WALSegment,
  WALMetrics,
  CheckpointMetrics,
  CompactionMetrics,
} from '../../../../src/persistence/compaction/types';

// Minimal concrete implementation to exercise base-class methods
class TestStrategy extends CompactionStrategy {
  shouldCompact(_w: WALMetrics, _c: CheckpointMetrics): boolean {
    return true;
  }
  planCompaction(segments: WALSegment[], _c: CheckpointMetrics): CompactionPlan | null {
    if (segments.length === 0) return null;
    return {
      planId: 'test-plan',
      inputSegments: segments,
      outputSegments: [{ segmentId: 'out-1', estimatedSize: 100, lsnRange: { start: 0, end: 10 } }],
      estimatedSpaceSaved: 50,
      estimatedDuration: 100,
      priority: 'low',
    };
  }
  async executeCompaction(plan: CompactionPlan): Promise<CompactionResult> {
    return {
      planId: plan.planId,
      success: true,
      actualSpaceSaved: 50,
      actualDuration: 80,
      segmentsCreated: [],
      segmentsDeleted: [],
      metrics: { entriesProcessed: 10, entriesCompacted: 5, tombstonesRemoved: 2, duplicatesRemoved: 1 },
    };
  }

  // Expose protected methods for testing
  exposedUpdateMetrics(result: CompactionResult): void {
    this.updateMetrics(result);
  }
  exposedValidatePlan(plan: CompactionPlan, segments: WALSegment[]): boolean {
    return this.validatePlan(plan, segments);
  }
  exposedCalculateBenefit(segments: WALSegment[]): number {
    return this.calculateBenefit(segments);
  }
  exposedErrorResult(planId: string, error: unknown, startTime: number): CompactionResult {
    return this.errorResult(planId, error, startTime);
  }
}

function makeSegment(overrides: Partial<WALSegment> = {}): WALSegment {
  return {
    segmentId: 'seg-1',
    filePath: '/data/seg-1.wal',
    startLSN: 0,
    endLSN: 100,
    createdAt: Date.now() - 3600_000,
    sizeBytes: 1024,
    entryCount: 10,
    tombstoneCount: 2,
    isImmutable: true,
    ...overrides,
  };
}

describe('CompactionStrategy (base class)', () => {
  let strategy: TestStrategy;

  beforeEach(() => {
    strategy = new TestStrategy();
  });

  describe('constructor', () => {
    it('initialises metrics with zero counts', () => {
      const m = strategy.getMetrics();
      expect(m.totalRuns).toBe(0);
      expect(m.successfulRuns).toBe(0);
      expect(m.totalSpaceSaved).toBe(0);
      expect(m.isRunning).toBe(false);
    });

    it('sets strategy name to the subclass name', () => {
      expect(strategy.getMetrics().strategy).toBe('TestStrategy');
    });

    it('accepts a config object', () => {
      const s = new TestStrategy({ threshold: 5 });
      expect((s as any).config.threshold).toBe(5);
    });
  });

  describe('getMetrics()', () => {
    it('returns a copy so mutations do not affect internal state', () => {
      const m1 = strategy.getMetrics();
      m1.totalRuns = 999;
      expect(strategy.getMetrics().totalRuns).toBe(0);
    });
  });

  describe('updateMetrics()', () => {
    it('increments totalRuns on every call', () => {
      strategy.exposedUpdateMetrics({ planId: 'p1', success: true, actualSpaceSaved: 10, actualDuration: 50, segmentsCreated: [], segmentsDeleted: [], metrics: { entriesProcessed: 0, entriesCompacted: 0, tombstonesRemoved: 0, duplicatesRemoved: 0 } });
      expect(strategy.getMetrics().totalRuns).toBe(1);
    });

    it('increments successfulRuns only on success', () => {
      strategy.exposedUpdateMetrics({ planId: 'p1', success: true, actualSpaceSaved: 20, actualDuration: 50, segmentsCreated: [], segmentsDeleted: [], metrics: { entriesProcessed: 0, entriesCompacted: 0, tombstonesRemoved: 0, duplicatesRemoved: 0 } });
      strategy.exposedUpdateMetrics({ planId: 'p2', success: false, actualSpaceSaved: 0, actualDuration: 10, segmentsCreated: [], segmentsDeleted: [], metrics: { entriesProcessed: 0, entriesCompacted: 0, tombstonesRemoved: 0, duplicatesRemoved: 0 } });

      const m = strategy.getMetrics();
      expect(m.totalRuns).toBe(2);
      expect(m.successfulRuns).toBe(1);
      expect(m.totalSpaceSaved).toBe(20);
    });

    it('computes averageDuration correctly', () => {
      strategy.exposedUpdateMetrics({ planId: 'p1', success: true, actualSpaceSaved: 0, actualDuration: 100, segmentsCreated: [], segmentsDeleted: [], metrics: { entriesProcessed: 0, entriesCompacted: 0, tombstonesRemoved: 0, duplicatesRemoved: 0 } });
      strategy.exposedUpdateMetrics({ planId: 'p2', success: true, actualSpaceSaved: 0, actualDuration: 200, segmentsCreated: [], segmentsDeleted: [], metrics: { entriesProcessed: 0, entriesCompacted: 0, tombstonesRemoved: 0, duplicatesRemoved: 0 } });

      expect(strategy.getMetrics().averageDuration).toBe(150);
    });

    it('sets isRunning to false and updates lastRunTimestamp', () => {
      const before = Date.now();
      strategy.exposedUpdateMetrics({ planId: 'p1', success: true, actualSpaceSaved: 0, actualDuration: 1, segmentsCreated: [], segmentsDeleted: [], metrics: { entriesProcessed: 0, entriesCompacted: 0, tombstonesRemoved: 0, duplicatesRemoved: 0 } });

      const m = strategy.getMetrics();
      expect(m.isRunning).toBe(false);
      expect(m.lastRunTimestamp).toBeGreaterThanOrEqual(before);
    });
  });

  describe('validatePlan()', () => {
    it('returns true when all input segments exist and are immutable', () => {
      const seg = makeSegment({ segmentId: 'seg-ok', isImmutable: true });
      const plan: CompactionPlan = {
        planId: 'p1',
        inputSegments: [seg],
        outputSegments: [{ segmentId: 'out', estimatedSize: 100, lsnRange: { start: 0, end: 10 } }],
        estimatedSpaceSaved: 50, estimatedDuration: 10, priority: 'low',
      };

      expect(strategy.exposedValidatePlan(plan, [seg])).toBe(true);
    });

    it('returns false when an input segment is not in the segments list', () => {
      const seg = makeSegment({ segmentId: 'seg-a' });
      const other = makeSegment({ segmentId: 'seg-b' });
      const plan: CompactionPlan = {
        planId: 'p1',
        inputSegments: [other], // 'seg-b' not in provided [seg-a]
        outputSegments: [{ segmentId: 'out', estimatedSize: 100, lsnRange: { start: 0, end: 10 } }],
        estimatedSpaceSaved: 50, estimatedDuration: 10, priority: 'low',
      };

      expect(strategy.exposedValidatePlan(plan, [seg])).toBe(false);
    });

    it('returns false when an input segment is not immutable', () => {
      const seg = makeSegment({ segmentId: 'seg-mutable', isImmutable: false });
      const plan: CompactionPlan = {
        planId: 'p1',
        inputSegments: [seg],
        outputSegments: [{ segmentId: 'out', estimatedSize: 100, lsnRange: { start: 0, end: 10 } }],
        estimatedSpaceSaved: 50, estimatedDuration: 10, priority: 'low',
      };

      expect(strategy.exposedValidatePlan(plan, [seg])).toBe(false);
    });

    it('returns false when an output segment has invalid LSN range (start >= end)', () => {
      const seg = makeSegment({ segmentId: 'seg-ok', isImmutable: true });
      const plan: CompactionPlan = {
        planId: 'p1',
        inputSegments: [seg],
        outputSegments: [{ segmentId: 'out', estimatedSize: 100, lsnRange: { start: 10, end: 10 } }], // start === end
        estimatedSpaceSaved: 50, estimatedDuration: 10, priority: 'low',
      };

      expect(strategy.exposedValidatePlan(plan, [seg])).toBe(false);
    });
  });

  describe('calculateBenefit()', () => {
    it('returns a higher benefit for segments with more tombstones', () => {
      const high = makeSegment({ tombstoneCount: 9, entryCount: 10 }); // 90% tombstone ratio
      const low = makeSegment({ tombstoneCount: 1, entryCount: 10 });  // 10% tombstone ratio

      const highBenefit = strategy.exposedCalculateBenefit([high]);
      const lowBenefit = strategy.exposedCalculateBenefit([low]);

      expect(highBenefit).toBeGreaterThan(lowBenefit);
    });

    it('returns a value between 0 and 1', () => {
      const seg = makeSegment({ tombstoneCount: 5, entryCount: 10 });
      const benefit = strategy.exposedCalculateBenefit([seg]);
      expect(benefit).toBeGreaterThanOrEqual(0);
      expect(benefit).toBeLessThanOrEqual(1);
    });
  });

  describe('errorResult()', () => {
    it('returns a failed CompactionResult with zero space saved', () => {
      const err = new Error('disk full');
      const start = Date.now() - 100;
      const result = strategy.exposedErrorResult('plan-err', err, start);

      expect(result.planId).toBe('plan-err');
      expect(result.success).toBe(false);
      expect(result.actualSpaceSaved).toBe(0);
      expect(result.error).toBe(err);
      expect(result.segmentsCreated).toHaveLength(0);
      expect(result.segmentsDeleted).toHaveLength(0);
      expect(result.actualDuration).toBeGreaterThanOrEqual(100);
    });

    it('metrics in error result are all zero', () => {
      const result = strategy.exposedErrorResult('p', new Error('oops'), Date.now());
      expect(result.metrics.entriesProcessed).toBe(0);
      expect(result.metrics.tombstonesRemoved).toBe(0);
    });
  });
});
