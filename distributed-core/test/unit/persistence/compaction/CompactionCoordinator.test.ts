import { CompactionCoordinator, CompactionCoordinatorConfig } from '../../../../src/persistence/compaction/CompactionCoordinator';
import { TimeBasedCompactionStrategy } from '../../../../src/persistence/compaction/TimeBasedCompactionStrategy';
import { WALMetrics, CheckpointMetrics } from '../../../../src/persistence/compaction/types';
import * as fs from 'fs/promises';
import { WALReaderImpl } from '../../../../src/persistence/wal/WALReader';
import { CheckpointReaderImpl } from '../../../../src/persistence/checkpoint/CheckpointReader';

jest.mock('fs/promises');
jest.mock('../../../../src/persistence/wal/WALReader');
jest.mock('../../../../src/persistence/checkpoint/CheckpointReader');

describe('CompactionCoordinator', () => {
  let coordinator: CompactionCoordinator;
  let mockConfig: CompactionCoordinatorConfig;

  beforeEach(() => {
    mockConfig = {
      strategy: new TimeBasedCompactionStrategy(),
      walPath: '/test/wal',
      checkpointPath: '/test/checkpoint',
      schedulingInterval: 5000, // 5 seconds for testing
      maxConcurrentCompactions: 1,
      enableAutoScheduling: false // Disable for tests
    };
    
    coordinator = new CompactionCoordinator(mockConfig);
  });

  afterEach(async () => {
    if (coordinator.getStatus().isStarted) {
      await coordinator.stop();
    }
  });

  describe('constructor', () => {
    test('should initialize with strategy instance', () => {
      const config = { ...mockConfig, strategy: new TimeBasedCompactionStrategy() };
      const coord = new CompactionCoordinator(config);
      expect(coord).toBeInstanceOf(CompactionCoordinator);
    });

    test('should initialize with strategy type string', () => {
      const config = { ...mockConfig, strategy: 'time-based' as const };
      const coord = new CompactionCoordinator(config);
      expect(coord).toBeInstanceOf(CompactionCoordinator);
    });

    test('should initialize with strategy config object', () => {
      const config = {
        ...mockConfig,
        strategy: {
          type: 'time-based' as const,
          config: { maxSegmentAge: 12 * 60 * 60 * 1000 }
        }
      };
      const coord = new CompactionCoordinator(config);
      expect(coord).toBeInstanceOf(CompactionCoordinator);
    });
  });

  describe('lifecycle', () => {
    test('should start successfully', async () => {
      await coordinator.start();
      
      const status = coordinator.getStatus();
      expect(status.isStarted).toBe(true);
      expect(status.strategy).toBe('TimeBasedCompactionStrategy');
    });

    test('should stop successfully', async () => {
      await coordinator.start();
      await coordinator.stop();
      
      const status = coordinator.getStatus();
      expect(status.isStarted).toBe(false);
    });

    test('should not start twice', async () => {
      await coordinator.start();
      await coordinator.start(); // Should not throw
      
      const status = coordinator.getStatus();
      expect(status.isStarted).toBe(true);
    });

    test('should emit coordinator events', async () => {
      const startedEvents: any[] = [];
      const stoppedEvents: any[] = [];
      
      coordinator.on('coordinator:started', (event) => startedEvents.push(event));
      coordinator.on('coordinator:stopped', (event) => stoppedEvents.push(event));
      
      await coordinator.start();
      await coordinator.stop();
      
      expect(startedEvents).toHaveLength(1);
      expect(stoppedEvents).toHaveLength(1);
      expect(startedEvents[0]).toHaveProperty('strategy', 'TimeBasedCompactionStrategy');
    });
  });

  describe('triggerCompactionCheck', () => {
    beforeEach(async () => {
      await coordinator.start();
    });

    test('should return null when not started', async () => {
      await coordinator.stop();
      
      await expect(coordinator.triggerCompactionCheck()).rejects.toThrow('not started');
    });

    test('should handle case when no compaction needed', async () => {
      // Mock the strategy to return false for shouldCompact
      jest.spyOn(coordinator['strategy'], 'shouldCompact').mockReturnValue(false);
      
      const result = await coordinator.triggerCompactionCheck();
      expect(result).toBeNull();
    });

    test('should handle case when no compaction plan available', async () => {
      // Mock the strategy to return true for shouldCompact but null plan
      jest.spyOn(coordinator['strategy'], 'shouldCompact').mockReturnValue(true);
      jest.spyOn(coordinator['strategy'], 'planCompaction').mockReturnValue(null);
      
      const result = await coordinator.triggerCompactionCheck();
      expect(result).toBeNull();
    });

    test('should execute compaction when plan is available', async () => {
      // Mock strategy methods
      jest.spyOn(coordinator['strategy'], 'shouldCompact').mockReturnValue(true);
      jest.spyOn(coordinator['strategy'], 'planCompaction').mockReturnValue({
        planId: 'test-plan',
        inputSegments: [],
        outputSegments: [],
        estimatedSpaceSaved: 1000,
        estimatedDuration: 5000,
        priority: 'medium'
      });
      jest.spyOn(coordinator['strategy'], 'executeCompaction').mockResolvedValue({
        planId: 'test-plan',
        success: true,
        actualSpaceSaved: 1000,
        actualDuration: 4000,
        segmentsCreated: [],
        segmentsDeleted: [],
        metrics: {
          entriesProcessed: 100,
          entriesCompacted: 80,
          tombstonesRemoved: 20,
          duplicatesRemoved: 10
        }
      });
      
      const result = await coordinator.triggerCompactionCheck();
      expect(result).not.toBeNull();
      expect(result!.success).toBe(true);
      expect(result!.planId).toBe('test-plan');
    });
  });

  describe('getStatus', () => {
    test('should return correct status when stopped', () => {
      const status = coordinator.getStatus();
      
      expect(status.isStarted).toBe(false);
      expect(status.strategy).toBe('TimeBasedCompactionStrategy');
      expect(status.runningCompactions).toHaveLength(0);
      expect(status.strategyMetrics).toBeDefined();
    });

    test('should return correct status when started', async () => {
      await coordinator.start();
      const status = coordinator.getStatus();
      
      expect(status.isStarted).toBe(true);
      expect(status.strategy).toBe('TimeBasedCompactionStrategy');
    });
  });

  describe('switchStrategy', () => {
    beforeEach(async () => {
      await coordinator.start();
    });

    test('should switch to different strategy', async () => {
      const initialStatus = coordinator.getStatus();
      expect(initialStatus.strategy).toBe('TimeBasedCompactionStrategy');
      
      await coordinator.switchStrategy('size-tiered');
      
      const newStatus = coordinator.getStatus();
      expect(newStatus.strategy).toBe('SizeTieredCompactionStrategy');
    });

    test('should emit strategy change event', async () => {
      const changeEvents: any[] = [];
      coordinator.on('strategy:changed', (event) => changeEvents.push(event));
      
      await coordinator.switchStrategy('size-tiered', { bucketSize: 6 });
      
      expect(changeEvents).toHaveLength(1);
      expect(changeEvents[0]).toHaveProperty('oldStrategy', 'TimeBasedCompactionStrategy');
      expect(changeEvents[0]).toHaveProperty('newStrategy', 'SizeTieredCompactionStrategy');
      expect(changeEvents[0]).toHaveProperty('config', { bucketSize: 6 });
    });
  });

  // ─── additional lifecycle / guard paths ─────────────────────────────────

  describe('lifecycle — additional', () => {
    test('stop() is a no-op when not started', async () => {
      // coordinator is not started in beforeEach for this suite
      await coordinator.stop();
      expect(coordinator.getStatus().isStarted).toBe(false);
    });

    test('start() emits coordinator:started with strategy name', async () => {
      const events: any[] = [];
      coordinator.on('coordinator:started', e => events.push(e));
      await coordinator.start();
      expect(events).toHaveLength(1);
      expect(events[0].strategy).toBe('TimeBasedCompactionStrategy');
    });

    test('auto-scheduling fires triggerCompactionCheck on interval', async () => {
      jest.useFakeTimers();
      const autoCoord = new CompactionCoordinator({
        ...mockConfig,
        enableAutoScheduling: true,
        schedulingInterval: 1000,
      });
      const spy = jest.spyOn(autoCoord as any, 'triggerCompactionCheck').mockResolvedValue(null);
      await autoCoord.start();
      await jest.advanceTimersByTimeAsync(1001);
      expect(spy).toHaveBeenCalledTimes(1);
      await autoCoord.stop();
      jest.useRealTimers();
    });
  });

  // ─── triggerCompactionCheck — additional ─────────────────────────────────

  describe('triggerCompactionCheck — additional', () => {
    beforeEach(async () => {
      await coordinator.start();
    });

    test('returns null when at max concurrent compactions', async () => {
      (coordinator as any).runningCompactions.add('in-flight-1');
      try {
        const result = await coordinator.triggerCompactionCheck();
        expect(result).toBeNull();
      } finally {
        (coordinator as any).runningCompactions.clear();
      }
    });

    test('emits compaction:failed when strategy.executeCompaction throws', async () => {
      jest.spyOn(coordinator['strategy'], 'shouldCompact').mockReturnValue(true);
      jest.spyOn(coordinator['strategy'], 'planCompaction').mockReturnValue({
        planId: 'fail-plan', inputSegments: [], outputSegments: [],
        estimatedSpaceSaved: 0, estimatedDuration: 0, priority: 'low',
      });
      jest.spyOn(coordinator['strategy'], 'executeCompaction').mockRejectedValue(new Error('disk full'));

      const failedEvents: any[] = [];
      coordinator.on('compaction:failed', e => failedEvents.push(e));

      await expect(coordinator.triggerCompactionCheck()).rejects.toThrow('disk full');
      expect(failedEvents).toHaveLength(1);
      expect(failedEvents[0].planId).toBe('fail-plan');
      expect(failedEvents[0].error).toBeInstanceOf(Error);
    });
  });

  // ─── deriveWALMetrics (private) ──────────────────────────────────────────

  describe('deriveWALMetrics', () => {
    function makeSeg(overrides: Record<string, any> = {}): any {
      return { entryCount: 10, tombstoneCount: 2, sizeBytes: 1000, createdAt: Date.now() - 5000, ...overrides };
    }

    test('returns zero metrics for empty segments array', () => {
      const m = (coordinator as any).deriveWALMetrics([]);
      expect(m.segmentCount).toBe(0);
      expect(m.totalSizeBytes).toBe(0);
      expect(m.tombstoneRatio).toBe(0);
    });

    test('computes correct aggregate metrics from segments', () => {
      const segments = [makeSeg({ entryCount: 10, tombstoneCount: 3, sizeBytes: 1000 }), makeSeg({ entryCount: 20, tombstoneCount: 5, sizeBytes: 2000 })];
      const m = (coordinator as any).deriveWALMetrics(segments);
      expect(m.segmentCount).toBe(2);
      expect(m.totalSizeBytes).toBe(3000);
      expect(m.tombstoneRatio).toBeCloseTo(8 / 30, 5); // 8 tombstones / 30 total
    });

    test('tombstoneRatio is 0 when all entries are live', () => {
      const m = (coordinator as any).deriveWALMetrics([makeSeg({ entryCount: 10, tombstoneCount: 0 })]);
      expect(m.tombstoneRatio).toBe(0);
    });

    test('oldestSegmentAge reflects the oldest createdAt', () => {
      const old = makeSeg({ createdAt: Date.now() - 60_000 });
      const recent = makeSeg({ createdAt: Date.now() - 1_000 });
      const m = (coordinator as any).deriveWALMetrics([old, recent]);
      expect(m.oldestSegmentAge).toBeGreaterThanOrEqual(60_000 - 100);
    });
  });

  // ─── deriveCheckpointMetrics (private) ───────────────────────────────────

  describe('deriveCheckpointMetrics', () => {
    function makeSeg(endLSN: number): any {
      return { endLSN, entryCount: 1, tombstoneCount: 0, sizeBytes: 100, createdAt: Date.now(), startLSN: endLSN - 1 };
    }

    test('returns zero metrics when snapshot is null', () => {
      const m = (coordinator as any).deriveCheckpointMetrics(null, []);
      expect(m.lastCheckpointLSN).toBe(0);
      expect(m.segmentsSinceCheckpoint).toBe(0);
    });

    test('counts segments with endLSN > snapshot.lsn', () => {
      const snapshot = { lsn: 50, timestamp: Date.now() - 1000 };
      const segs = [makeSeg(30), makeSeg(60), makeSeg(80)];
      const m = (coordinator as any).deriveCheckpointMetrics(snapshot, segs);
      expect(m.lastCheckpointLSN).toBe(50);
      expect(m.segmentsSinceCheckpoint).toBe(2); // LSNs 60 and 80
    });

    test('lastCheckpointAge reflects snapshot timestamp', () => {
      const ts = Date.now() - 5000;
      const m = (coordinator as any).deriveCheckpointMetrics({ lsn: 0, timestamp: ts }, []);
      expect(m.lastCheckpointAge).toBeGreaterThanOrEqual(5000 - 100);
    });
  });

  // ─── loadWALSegments (private) ───────────────────────────────────────────

  describe('loadWALSegments', () => {
    test('returns empty array when walPath directory does not exist', async () => {
      const segs = await (coordinator as any).loadWALSegments();
      expect(segs).toEqual([]);
    });
  });

  describe('compaction events', () => {
    beforeEach(async () => {
      await coordinator.start();
    });

    test('should emit compaction events during execution', async () => {
      const startedEvents: any[] = [];
      const completedEvents: any[] = [];

      coordinator.on('compaction:started', (event) => startedEvents.push(event));
      coordinator.on('compaction:completed', (event) => completedEvents.push(event));

      // Mock strategy for successful compaction
      jest.spyOn(coordinator['strategy'], 'shouldCompact').mockReturnValue(true);
      jest.spyOn(coordinator['strategy'], 'planCompaction').mockReturnValue({
        planId: 'event-test-plan',
        inputSegments: [],
        outputSegments: [],
        estimatedSpaceSaved: 2000,
        estimatedDuration: 3000,
        priority: 'high'
      });
      jest.spyOn(coordinator['strategy'], 'executeCompaction').mockResolvedValue({
        planId: 'event-test-plan',
        success: true,
        actualSpaceSaved: 1800,
        actualDuration: 2800,
        segmentsCreated: [],
        segmentsDeleted: [],
        metrics: {
          entriesProcessed: 200,
          entriesCompacted: 180,
          tombstonesRemoved: 20,
          duplicatesRemoved: 5
        }
      });

      await coordinator.triggerCompactionCheck();

      expect(startedEvents).toHaveLength(1);
      expect(completedEvents).toHaveLength(1);

      expect(startedEvents[0]).toHaveProperty('planId', 'event-test-plan');
      expect(startedEvents[0]).toHaveProperty('strategy', 'TimeBasedCompactionStrategy');
      expect(completedEvents[0]).toHaveProperty('planId', 'event-test-plan');
      expect(completedEvents[0]).toHaveProperty('success', true);
    });

    test('should emit failed event on compaction error', async () => {
      const failedEvents: any[] = [];
      coordinator.on('compaction:failed', (event) => failedEvents.push(event));

      jest.spyOn(coordinator['strategy'], 'shouldCompact').mockReturnValue(true);
      jest.spyOn(coordinator['strategy'], 'planCompaction').mockReturnValue({
        planId: 'fail-plan',
        inputSegments: [],
        outputSegments: [],
        estimatedSpaceSaved: 100,
        estimatedDuration: 1000,
        priority: 'low'
      });
      jest.spyOn(coordinator['strategy'], 'executeCompaction').mockRejectedValue(new Error('Compaction failed'));

      await expect(coordinator.triggerCompactionCheck()).rejects.toThrow('Compaction failed');

      expect(failedEvents).toHaveLength(1);
      expect(failedEvents[0]).toHaveProperty('planId', 'fail-plan');
      expect(failedEvents[0].error).toBeInstanceOf(Error);
    });
  });

  describe('auto-scheduling', () => {
    test('should start auto-scheduling when enabled', async () => {
      const autoConfig = {
        ...mockConfig,
        enableAutoScheduling: true,
        schedulingInterval: 100 // 100ms for fast test
      };
      const autoCoordinator = new CompactionCoordinator(autoConfig);

      const checkSpy = jest.spyOn(autoCoordinator, 'triggerCompactionCheck').mockResolvedValue(null);

      await autoCoordinator.start();

      // Wait for at least 2 scheduled checks
      await new Promise(resolve => setTimeout(resolve, 250));

      expect(checkSpy).toHaveBeenCalledTimes(2);

      await autoCoordinator.stop();
      checkSpy.mockRestore();
    });

    test('should emit error event when scheduled check fails', async () => {
      const autoConfig = {
        ...mockConfig,
        enableAutoScheduling: true,
        schedulingInterval: 50
      };
      const autoCoordinator = new CompactionCoordinator(autoConfig);

      const errorEvents: any[] = [];
      autoCoordinator.on('error', (err) => errorEvents.push(err));

      jest.spyOn(autoCoordinator, 'triggerCompactionCheck').mockRejectedValue(new Error('Scheduler error'));

      await autoCoordinator.start();

      // Wait for error to be caught
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(errorEvents.length).toBeGreaterThan(0);
      expect(errorEvents[0]).toBeInstanceOf(Error);

      await autoCoordinator.stop();
    });
  });

  describe('concurrent compaction limits', () => {
    beforeEach(async () => {
      await coordinator.start();
    });

    test('should enforce max concurrent compactions', async () => {
      // Mock a long-running compaction
      jest.spyOn(coordinator['strategy'], 'shouldCompact').mockReturnValue(true);
      jest.spyOn(coordinator['strategy'], 'planCompaction').mockReturnValue({
        planId: 'concurrent-1',
        inputSegments: [],
        outputSegments: [],
        estimatedSpaceSaved: 100,
        estimatedDuration: 1000,
        priority: 'medium'
      });

      let resolveCompaction: () => void;
      const compactionPromise = new Promise<any>(resolve => { resolveCompaction = () => resolve({
        planId: 'concurrent-1',
        success: true,
        actualSpaceSaved: 100,
        actualDuration: 500,
        segmentsCreated: [],
        segmentsDeleted: [],
        metrics: { entriesProcessed: 10, entriesCompacted: 10, tombstonesRemoved: 0, duplicatesRemoved: 0 }
      }); });

      jest.spyOn(coordinator['strategy'], 'executeCompaction').mockReturnValue(compactionPromise);

      // Start first compaction (should succeed)
      const firstCheck = coordinator.triggerCompactionCheck();

      // Immediately try second (should return null due to max concurrent = 1)
      await new Promise(resolve => setImmediate(resolve)); // Let first one start
      const secondCheck = await coordinator.triggerCompactionCheck();

      expect(secondCheck).toBeNull();

      // Complete first compaction
      resolveCompaction!();
      await firstCheck;
    });

    test('should wait for running compactions before stopping', async () => {
      jest.spyOn(coordinator['strategy'], 'shouldCompact').mockReturnValue(true);
      jest.spyOn(coordinator['strategy'], 'planCompaction').mockReturnValue({
        planId: 'wait-stop',
        inputSegments: [],
        outputSegments: [],
        estimatedSpaceSaved: 100,
        estimatedDuration: 1000,
        priority: 'medium'
      });

      let resolveCompaction: () => void;
      const compactionPromise = new Promise<any>(resolve => {
        resolveCompaction = () => resolve({
          planId: 'wait-stop',
          success: true,
          actualSpaceSaved: 100,
          actualDuration: 200,
          segmentsCreated: [],
          segmentsDeleted: [],
          metrics: { entriesProcessed: 5, entriesCompacted: 5, tombstonesRemoved: 0, duplicatesRemoved: 0 }
        });
      });

      jest.spyOn(coordinator['strategy'], 'executeCompaction').mockReturnValue(compactionPromise);

      // Start compaction
      const compaction = coordinator.triggerCompactionCheck();
      await new Promise(resolve => setImmediate(resolve));

      // Start stop (should wait)
      const stopPromise = coordinator.stop();

      // Stop shouldn't complete yet
      const raceResult = await Promise.race([
        stopPromise.then(() => 'stopped'),
        new Promise(resolve => setTimeout(() => resolve('timeout'), 100))
      ]);
      expect(raceResult).toBe('timeout');

      // Complete compaction
      resolveCompaction!();
      await compaction;
      await stopPromise;

      expect(coordinator.getStatus().isStarted).toBe(false);
    });
  });

  describe('deriveWALMetrics', () => {
    test('should handle empty segments', () => {
      const metrics = coordinator['deriveWALMetrics']([]);
      expect(metrics.segmentCount).toBe(0);
      expect(metrics.totalSizeBytes).toBe(0);
      expect(metrics.oldestSegmentAge).toBe(0);
      expect(metrics.tombstoneRatio).toBe(0);
      expect(metrics.duplicateEntryRatio).toBe(0);
    });
  });

  describe('deriveCheckpointMetrics', () => {
    test('should handle null snapshot', () => {
      const metrics = coordinator['deriveCheckpointMetrics'](null, []);
      expect(metrics.lastCheckpointLSN).toBe(0);
      expect(metrics.lastCheckpointAge).toBeGreaterThan(0);
      expect(metrics.segmentsSinceCheckpoint).toBe(0);
    });
  });

  describe('loadWALSegments with mocked filesystem', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    test('should return empty array when WAL directory does not exist', async () => {
      (fs.readdir as jest.Mock).mockRejectedValue(new Error('ENOENT'));

      const segments = await coordinator['loadWALSegments']();
      expect(segments).toEqual([]);
    });

    test('should return empty array when WAL directory is empty', async () => {
      (fs.readdir as jest.Mock).mockResolvedValue([]);

      const segments = await coordinator['loadWALSegments']();
      expect(segments).toEqual([]);
    });

    test('should load and parse WAL segments', async () => {
      (fs.readdir as jest.Mock).mockResolvedValue(['segment-1.wal', 'segment-2.wal', 'other.txt']);
      (fs.stat as jest.Mock).mockResolvedValue({
        birthtimeMs: Date.now() - 10000,
        mtimeMs: Date.now() - 10000,
        size: 1024
      });

      const mockReader = {
        initialize: jest.fn().mockResolvedValue(undefined),
        readAll: jest.fn().mockResolvedValue([
          { logSequenceNumber: 100, data: { operation: 'SET' } },
          { logSequenceNumber: 101, data: { operation: 'DELETE' } },
          { logSequenceNumber: 102, data: { operation: 'SET' } }
        ]),
        close: jest.fn().mockResolvedValue(undefined)
      };

      jest.mocked(WALReaderImpl).mockImplementation(() => mockReader as any);

      const segments = await coordinator['loadWALSegments']();

      expect(segments).toHaveLength(2);
      expect(segments[0].segmentId).toBe('segment-1');
      expect(segments[0].startLSN).toBe(100);
      expect(segments[0].endLSN).toBe(102);
      expect(segments[0].entryCount).toBe(3);
      expect(segments[0].tombstoneCount).toBe(1);
      expect(segments[0].isImmutable).toBe(true);
    });

    test('should skip segments that fail to read', async () => {
      (fs.readdir as jest.Mock).mockResolvedValue(['good.wal', 'bad.wal']);
      (fs.stat as jest.Mock).mockResolvedValue({
        birthtimeMs: Date.now(),
        mtimeMs: Date.now(),
        size: 512
      });

      const mockReaderGood = {
        initialize: jest.fn().mockResolvedValue(undefined),
        readAll: jest.fn().mockResolvedValue([
          { logSequenceNumber: 50, data: { operation: 'SET' } }
        ]),
        close: jest.fn().mockResolvedValue(undefined)
      };

      const mockReaderBad = {
        initialize: jest.fn().mockRejectedValue(new Error('Corrupt file')),
        readAll: jest.fn(),
        close: jest.fn()
      };

      let callCount = 0;
      jest.mocked(WALReaderImpl).mockImplementation((() => {
        return callCount++ === 0 ? mockReaderGood : mockReaderBad;
      }) as any);

      const segments = await coordinator['loadWALSegments']();

      expect(segments).toHaveLength(1);
      expect(segments[0].segmentId).toBe('good');
    });

    test('should skip segments with no entries', async () => {
      (fs.readdir as jest.Mock).mockResolvedValue(['empty.wal']);
      (fs.stat as jest.Mock).mockResolvedValue({
        birthtimeMs: Date.now(),
        mtimeMs: Date.now(),
        size: 0
      });

      const mockReader = {
        initialize: jest.fn().mockResolvedValue(undefined),
        readAll: jest.fn().mockResolvedValue([]),
        close: jest.fn().mockResolvedValue(undefined)
      };

      jest.mocked(WALReaderImpl).mockImplementation(() => mockReader as any);

      const segments = await coordinator['loadWALSegments']();

      expect(segments).toEqual([]);
    });

    test('should sort segments by startLSN', async () => {
      (fs.readdir as jest.Mock).mockResolvedValue(['seg-3.wal', 'seg-1.wal', 'seg-2.wal']);
      (fs.stat as jest.Mock).mockResolvedValue({
        birthtimeMs: Date.now(),
        mtimeMs: Date.now(),
        size: 256
      });

      let callCount = 0;
      jest.mocked(WALReaderImpl).mockImplementation((() => ({
        initialize: jest.fn().mockResolvedValue(undefined),
        readAll: jest.fn().mockResolvedValue([
          { logSequenceNumber: callCount++ === 0 ? 300 : callCount === 2 ? 100 : 200, data: { operation: 'SET' } }
        ]),
        close: jest.fn().mockResolvedValue(undefined)
      })) as any);

      const segments = await coordinator['loadWALSegments']();

      expect(segments).toHaveLength(3);
      // Should be sorted by startLSN: 100, 200, 300
      expect(segments[0].startLSN).toBe(100);
      expect(segments[1].startLSN).toBe(200);
      expect(segments[2].startLSN).toBe(300);
    });
  });

  describe('triggerCompactionCheck with real metrics derivation', () => {
    beforeEach(async () => {
      jest.clearAllMocks();
      await coordinator.start();
    });

    test('should derive metrics from loaded segments', async () => {
      // Mock filesystem
      (fs.readdir as jest.Mock).mockResolvedValue(['test.wal']);
      (fs.stat as jest.Mock).mockResolvedValue({
        birthtimeMs: Date.now() - 5000,
        mtimeMs: Date.now() - 5000,
        size: 2048
      });

      const mockReader = {
        initialize: jest.fn().mockResolvedValue(undefined),
        readAll: jest.fn().mockResolvedValue([
          { logSequenceNumber: 1, data: { operation: 'SET' } },
          { logSequenceNumber: 2, data: { operation: 'SET' } },
          { logSequenceNumber: 3, data: { operation: 'DELETE' } }
        ]),
        close: jest.fn().mockResolvedValue(undefined)
      };

      jest.mocked(WALReaderImpl).mockImplementation(() => mockReader as any);

      // Mock checkpoint reader
      const mockCheckpoint = {
        readLatest: jest.fn().mockResolvedValue({ lsn: 0, timestamp: Date.now() - 10000 })
      };
      jest.mocked(CheckpointReaderImpl).mockImplementation(() => mockCheckpoint as any);

      const shouldCompactSpy = jest.spyOn(coordinator['strategy'], 'shouldCompact');
      shouldCompactSpy.mockReturnValue(false);

      await coordinator.triggerCompactionCheck();

      expect(shouldCompactSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          segmentCount: 1,
          totalSizeBytes: 2048,
          oldestSegmentAge: expect.any(Number),
          tombstoneRatio: expect.any(Number),
          duplicateEntryRatio: expect.any(Number)
        }),
        expect.objectContaining({
          lastCheckpointLSN: 0,
          lastCheckpointAge: expect.any(Number),
          segmentsSinceCheckpoint: 1
        })
      );

      shouldCompactSpy.mockRestore();
    });
  });
});
