# Write-Ahead Log (WAL)

Use `WALWriterImpl` + `WALReaderImpl` when you need crash-safe durable state
with a clear recovery path. The WAL is also used internally by `EventBus` and
entity-tracking primitives — prefer those if you're already using them.

## When to use WAL directly

| Scenario | Tool |
|---|---|
| Custom state machine with crash recovery | `WALWriterImpl` + `WALReaderImpl` |
| Topic fan-out with replay | `EventBus` (uses WAL internally) |
| Entity ownership with lease tracking | Entity-tracking primitives (use WAL internally) |
| Simple in-memory log for testing | `WriteAheadLog` (simpler, non-persistent) |

Use the low-level WAL directly when you have domain-specific `EntityUpdate`
operations that don't map cleanly to EventBus topics or entity semantics.

## WALConfig

```ts
import { WALConfig } from 'distributed-core';

const config: WALConfig = {
  filePath: './data/my-service.wal',     // default: './data/entity.wal'
  maxFileSize: 50 * 1024 * 1024,         // 50 MB per segment; default: 100 MB
  syncInterval: 1_000,                   // ms between periodic fsync; default: 1000
  compressionEnabled: false,             // default: false
  checksumEnabled: true,                 // default: true (SHA256 per entry)
};
```

Segment rotation triggers automatically when the active file exceeds
`maxFileSize`. `WALSegmentManager` handles naming and retention; you never
touch segment files directly.

## Write path — WALWriterImpl

```ts
import { WALWriterImpl, EntityUpdate } from 'distributed-core';

const writer = new WALWriterImpl({
  filePath: './data/my-service.wal',
  checksumEnabled: true,
});
await writer.initialize(); // opens/creates the WAL file; call once at startup

// Append an operation — returns the assigned LSN (log sequence number)
const lsn: number = await writer.append({
  entityId: 'order-42',
  ownerNodeId: 'node-us-east-1a-01',
  version: 1,
  timestamp: Date.now(),
  operation: 'CREATE',
  metadata: { customerId: 'cust-7' },
  // expiresAt: Date.now() + 86_400_000, // optional TTL in ms
} satisfies EntityUpdate);

// Explicit fsync (bypasses the syncInterval timer)
await writer.flush();
await writer.sync();

// Graceful shutdown
await writer.close();
```

### EntityUpdate operations

| `operation` | Meaning |
|---|---|
| `'CREATE'` | Entity first seen |
| `'UPDATE'` | State change; bump `version` |
| `'DELETE'` | Soft delete (entity may be GC'd by a compactor) |
| `'TRANSFER'` | Ownership hand-off; update `ownerNodeId` |

`version` is a monotonic counter per entity — bump it on every write so
readers can detect reordering or missed updates.

## Read / recovery path — WALReaderImpl

`WALReaderImpl` extends `EventEmitter`, so wire a `'corruption'` listener
before calling any read methods.

```ts
import { WALReaderImpl, WALEntry, WALCorruptionEvent } from 'distributed-core';

const reader = new WALReaderImpl('./data/my-service.wal');
await reader.initialize();

// Always wire corruption listener before reading
reader.on('corruption', (evt: WALCorruptionEvent) => {
  console.error('WAL segment corruption', evt.segmentPath, evt.lsn, evt.error);
  // Log-and-skip: readAll() / readFrom() silently drop malformed lines
  // but emit this event so you can alert/audit.
});
```

### Read all entries (small WALs, test scenarios)

```ts
const entries: WALEntry[] = await reader.readAll();
for (const e of entries) {
  console.log(e.logSequenceNumber, e.data.operation, e.data.entityId);
}
```

### Stream from a known LSN (crash recovery)

```ts
// Last checkpointed LSN, persisted by your service (e.g. in a KV store)
const lastCheckpointLsn = await myCheckpointStore.get('wal-lsn') ?? 0;

for await (const entry of reader.readFrom(lastCheckpointLsn)) {
  await applyToStateMachine(entry.data);
  await myCheckpointStore.set('wal-lsn', entry.logSequenceNumber);
}
```

`readFrom(lsn)` returns an `AsyncIterableIterator<WALEntry>` — all entries
with `logSequenceNumber >= lsn`, across all segments (rotated + active), in
LSN order.

### Replay with a handler

```ts
// replay() reads all entries and calls your handler; errors are counted
// and logged but do not abort the replay.
await reader.replay(async (entry: WALEntry) => {
  await applyToStateMachine(entry.data);
});
```

### Inspect the WAL tail

```ts
const lastLsn = await reader.getLastSequenceNumber();
// 0 if the WAL is empty
```

```ts
await reader.close();
```

## Crash recovery pattern — startup sequence

```ts
async function startMyService(walPath: string): Promise<MyStateMachine> {
  // 1. Open reader and replay to rebuild in-memory state
  const reader = new WALReaderImpl(walPath);
  await reader.initialize();

  reader.on('corruption', evt => metrics.increment('wal.corruption', { path: evt.segmentPath }));

  const state = new MyStateMachine();
  await reader.replay(async entry => {
    state.apply(entry.data);
  });

  const lastLsn = await reader.getLastSequenceNumber();
  await reader.close();

  // 2. Open writer to continue appending
  const writer = new WALWriterImpl({ filePath: walPath });
  await writer.initialize();

  // writer's internal LSN counter is initialized from existing segments,
  // so new appends continue from lastLsn + 1 automatically.

  return new MyService(state, writer);
}
```

## WALEntry shape

```ts
interface WALEntry {
  logSequenceNumber: number;  // monotonically increasing across all segments
  timestamp: number;          // ms since epoch
  data: EntityUpdate;
  checksum?: string;          // SHA256 of the serialized entry (when enabled)
  v?: number;                 // wire-format version; absent = v1
}
```

## Pairing with WALSnapshotVersionStore

For long-running services, pair the WAL with a snapshot store to avoid
replaying the full history on every restart:

```ts
import { WALSnapshotVersionStore, InMemorySnapshotVersionStore } from 'distributed-core';

// WALSnapshotVersionStore persists snapshot metadata alongside the WAL
const snapshots = new WALSnapshotVersionStore('./data/snapshots');

// Write a snapshot after N entries
if (lsn % 1000 === 0) {
  await snapshots.store({ lsn, state: state.serialize() });
}

// On startup: load latest snapshot, then replay only the delta
const latest = await snapshots.getLatest();
if (latest) {
  state.restore(latest.state);
  for await (const entry of reader.readFrom(latest.lsn + 1)) {
    state.apply(entry.data);
  }
}
```

## Operational notes

- **Concurrent appends are serialized** — `WALWriterImpl` internally queues
  appends through a promise chain, so `Promise.all([...writes])` is safe but
  sequential on disk. This is intentional: LSN ordering requires it.
- **`syncInterval: 0`** disables the periodic fsync timer; you're responsible
  for calling `sync()` explicitly at safe points.
- **Segment files** live alongside the primary WAL file as `*.wal.1`,
  `*.wal.2`, etc. Don't delete them while the WAL is open.
- **Wire versions** — `WALEntry.v` and `EntityUpdate.v` track the
  on-disk envelope version. Absent fields default to `v: 1`. See
  `docs/WIRE-VERSIONS.md` for the full compatibility matrix.

---

## UnifiedPersistenceFactory

`UnifiedPersistenceFactory` is a static convenience factory that assembles
`WALWriterImpl`, `WALReaderImpl`, `CheckpointWriterImpl`, and
`CheckpointReaderImpl` instances from a single call. Use it instead of
constructing each component manually.

```ts
import { UnifiedPersistenceFactory } from 'distributed-core';

// Construct all four components with explicit paths
const { walWriter, walReader, checkpointWriter, checkpointReader } =
  UnifiedPersistenceFactory.createWALPersistence(
    { filePath: './data/orders.wal', checksumEnabled: true },
    { checkpointPath: './data/checkpoints' },
  );

// Or use the opinionated defaults (./data/wal/default.wal + ./data/checkpoints)
const persistence = UnifiedPersistenceFactory.createDefault();
// Override only what you need:
const persistence2 = UnifiedPersistenceFactory.createDefault(
  { maxFileSize: 50 * 1024 * 1024 },  // override WAL segment size
);
```

Individual factory methods are available if you need only one component:

```ts
const writer = UnifiedPersistenceFactory.createWALWriter({ filePath: './data/x.wal' });
const reader = UnifiedPersistenceFactory.createWALReader('./data/x.wal');
const cpWriter = UnifiedPersistenceFactory.createCheckpointWriter({ checkpointPath: './data/cp' });
const cpReader = UnifiedPersistenceFactory.createCheckpointReader({ checkpointPath: './data/cp' });
```

All returned instances are uninitialized — call `await writer.initialize()` and
`await reader.initialize()` before use (same as constructing directly).

### createPersistenceLayer — legacy in-memory bundle

`createPersistenceLayer` is the backward-compatible predecessor to
`UnifiedPersistenceFactory`. It bundles `StateStore`, `WriteAheadLog`, and
`BroadcastBuffer` in-memory implementations for testing only:

```ts
import { createPersistenceLayer } from 'distributed-core';

const { stateStore, wal, buffer } = createPersistenceLayer('inMemory');
// Only 'inMemory' is supported; any other type throws.
```

Prefer `UnifiedPersistenceFactory` for new code; `createPersistenceLayer` is
retained only for callers that pre-date the factory.
