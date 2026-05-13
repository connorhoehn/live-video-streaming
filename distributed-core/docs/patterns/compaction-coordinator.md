# Compaction Coordinator

`CompactionCoordinator` manages WAL segment compaction: it reads `.wal` files
from disk, asks the active `CompactionStrategy` whether compaction is needed,
plans the merge, executes it, and emits lifecycle events. `CompactionStrategyFactory`
provides four built-in strategies with sensible defaults and a `recommendStrategy`
helper for picking one based on workload profile.

## When to use

| Scenario | Guidance |
|---|---|
| WAL growing without bound (write-heavy) | `CompactionCoordinator` with `size-tiered` strategy |
| Read latency climbing (many segments to scan) | `leveled` strategy — bounds read amplification |
| Storage efficiency priority | `time-based` — age + tombstone ratio triggers |
| Mixed read/write (default) | `leveled` or `time-based` |
| Vacuum after large bulk deletes | `vacuum-based` — triggers on dead-tuple ratio |
| Manual trigger after a bulk import | `triggerCompactionCheck()` — runs immediately |

## Construction

```ts
import { CompactionCoordinator, CompactionStrategyFactory } from 'distributed-core';

// Option A: strategy type string (uses factory defaults)
const coordinator = new CompactionCoordinator({
  strategy: 'time-based',
  walPath: '/data/wal',
  checkpointPath: '/data/checkpoints',
  schedulingInterval: 60_000,      // check every 60s (default)
  maxConcurrentCompactions: 1,     // default
  enableAutoScheduling: true,      // default
});

// Option B: strategy type + config overrides
const coordinator = new CompactionCoordinator({
  strategy: { type: 'size-tiered', config: { maxSegmentsPerTier: 8 } },
  walPath: '/data/wal',
  checkpointPath: '/data/checkpoints',
});

// Option C: pre-built strategy instance (custom impl or fully configured)
const strategy = CompactionStrategyFactory.create('leveled', { maxLevels: 5 });
const coordinator = new CompactionCoordinator({
  strategy,
  walPath: '/data/wal',
  checkpointPath: '/data/checkpoints',
  enableAutoScheduling: false,  // manual trigger only
});
```

## Lifecycle

```ts
await coordinator.start();
// → auto-scheduling begins if enableAutoScheduling is true

await coordinator.stop();
// → cancels the scheduling timer; waits for any in-flight compaction to finish
```

`start()` / `stop()` are idempotent.

## Manual trigger

```ts
// Runs a compaction check right now, regardless of scheduling interval
const result = await coordinator.triggerCompactionCheck();
// result is null  → strategy decided no compaction needed (or max concurrent reached)
// result is non-null → { success, actualSpaceSaved, actualDuration, ... }
```

Use after a bulk import or large DELETE wave to reclaim space without waiting
for the next scheduled tick.

## Status

```ts
const status = coordinator.getStatus();
// {
//   isStarted: true,
//   strategy: 'TimeBasedCompactionStrategy',
//   runningCompactions: [],          // planIds currently executing
//   strategyMetrics: { ... },        // strategy-specific counters
// }
```

## Switching strategy at runtime

```ts
// Waits for any in-flight compaction, then swaps the strategy
await coordinator.switchStrategy('leveled', { maxLevels: 7 });
// emits 'strategy:changed' { oldStrategy, newStrategy, config }
```

## Events

```ts
coordinator.on('compaction:started', ({ planId, strategy, inputSegments, estimatedSpaceSaved }) => {
  logger.info('compaction started', { planId, inputSegments });
});

coordinator.on('compaction:completed', ({ planId, success, actualSpaceSaved, duration }) => {
  metrics.gauge('wal.space.saved', actualSpaceSaved);
});

coordinator.on('compaction:failed', ({ planId, error }) => {
  alerting.fire('compaction-failed', { planId, error });
});

coordinator.on('strategy:changed', ({ oldStrategy, newStrategy }) => {
  logger.info('compaction strategy changed', { oldStrategy, newStrategy });
});

coordinator.on('coordinator:started', ({ strategy }) => { });
coordinator.on('coordinator:stopped', () => { });

coordinator.on('error', (err) => {
  // Thrown by the auto-scheduling tick; does not stop the coordinator
  logger.error('compaction tick error', err);
});
```

---

## CompactionStrategyFactory

```ts
import { CompactionStrategyFactory } from 'distributed-core';
import type { CompactionStrategyType } from 'distributed-core';
```

### Picking a strategy

```ts
// Recommendation based on workload profile
const strategyType = CompactionStrategyFactory.recommendStrategy({
  writeHeavy: true,
  highThroughputWrites: true,
});
// → 'size-tiered'

CompactionStrategyFactory.recommendStrategy({ readHeavy: true, lowLatencyReads: true });
// → 'vacuum-based'

CompactionStrategyFactory.recommendStrategy({ mixedWorkload: true });
// → 'leveled'

CompactionStrategyFactory.recommendStrategy({ storageEfficiencyPriority: true });
// → 'time-based'
```

### Strategy reference

| Strategy | Best for | Key trigger |
|---|---|---|
| `'time-based'` | Balanced / default | Segment age, tombstone ratio, checkpoint lag |
| `'size-tiered'` | Write-heavy, high throughput | Segments accumulate per size tier |
| `'vacuum-based'` | Bulk deletes, read-heavy | Dead-tuple ratio, fragmentation |
| `'leveled'` | Mixed read/write, low read amplification | Level size exceeds multiplied limit |

### Default configurations

```ts
// Inspect defaults without constructing a coordinator
const defaults = CompactionStrategyFactory.getDefaultConfig('time-based');
// {
//   maxSegmentAge: 86_400_000,   // 24h
//   maxSegmentSize: 104_857_600, // 100MB
//   tombstoneThreshold: 0.3,     // 30% tombstones
//   checkpointLagThreshold: 2,   // 2 unprocessed checkpoints
// }

CompactionStrategyFactory.getDefaultConfig('size-tiered');
// { sizeTiers: [1MB, 10MB, 100MB], maxSegmentsPerTier: 4, minSegmentSize: 1MB }

CompactionStrategyFactory.getDefaultConfig('vacuum-based');
// { deadTupleThreshold: 0.2, fragmentationThreshold: 0.3, vacuumIntervalMs: 3_600_000 }

CompactionStrategyFactory.getDefaultConfig('leveled');
// { maxLevels: 7, levelSizeMultiplier: 10, level0SegmentLimit: 4, baseLevelSize: 10MB }

// All available strategy names
const all = CompactionStrategyFactory.getAvailableStrategies();
// ['time-based', 'size-tiered', 'vacuum-based', 'leveled']
```

### Custom strategy

```ts
import type { CompactionStrategy, CompactionPlan, CompactionResult, WALMetrics, CheckpointMetrics, WALSegment } from 'distributed-core';

class MyCompactionStrategy implements CompactionStrategy {
  shouldCompact(wal: WALMetrics, checkpoint: CheckpointMetrics): boolean {
    return wal.tombstoneRatio > 0.5;
  }

  planCompaction(segments: WALSegment[], checkpoint: CheckpointMetrics): CompactionPlan | null {
    // Return null to skip this cycle
    return { planId: randomUUID(), inputSegments: segments, estimatedSpaceSaved: 0 };
  }

  async executeCompaction(plan: CompactionPlan): Promise<CompactionResult> {
    // Merge plan.inputSegments, return result
    return { success: true, actualSpaceSaved: 0, actualDuration: 0 };
  }

  getMetrics(): Record<string, number> {
    return {};
  }
}

const coordinator = new CompactionCoordinator({
  strategy: new MyCompactionStrategy(),
  walPath: '/data/wal',
  checkpointPath: '/data/checkpoints',
});
```

## Operational notes

- **WAL files must end in `.wal`.** The coordinator scans `walPath` for files
  matching `*.wal` and skips anything else.
- **`maxConcurrentCompactions: 1` is the default.** `triggerCompactionCheck()`
  returns `null` (no-op) when the limit is already reached. Raise it only for
  multi-volume setups where I/O can be parallelized without contention.
- **`stop()` waits for in-flight compactions.** It polls every 1 second. For
  deterministic shutdown in tests, set `enableAutoScheduling: false` and avoid
  calling `triggerCompactionCheck()` after `stop()` is called.
- **Auto-scheduling timer is NOT `.unref()`d.** The coordinator keeps the
  process alive while started. Call `stop()` before process exit.
- **Compaction is isolated to the local node.** Each node compacts its own WAL
  independently. There is no cluster-wide compaction coordination — nodes do
  not lock or signal each other during compaction.
- **`switchStrategy()` is safe during auto-scheduling.** It waits for the
  current in-flight compaction, then atomically replaces the strategy pointer.
  The next scheduled tick uses the new strategy.
