# Checkpoint (Snapshot + WAL Recovery)

Use `CheckpointWriterImpl` and `CheckpointReaderImpl` to take periodic
snapshots of service state indexed by LSN (log sequence number). On restart,
load the latest snapshot and replay only the WAL entries that followed it —
avoiding a full replay from the beginning.

## Checkpoint + WAL interaction

```
   WAL: [0..999] [1000..1999] [2000..2999] ...
                    ↑                 ↑
            checkpoint-lsn-1000   checkpoint-lsn-2000 (latest)

On restart:
  1. readLatest() → snapshot at LSN 2000, entity state = { ... }
  2. Replay WAL entries from LSN 2001 onward only
  3. Resume normal operation
```

Without checkpoints, WAL replay starts at 0 every time. With checkpoints, you
skip the already-applied prefix — recovery time stays bounded as the WAL grows.

## Setup

```ts
import { CheckpointWriterImpl, CheckpointReaderImpl } from 'distributed-core';

const writer = new CheckpointWriterImpl({
  checkpointPath: './data/checkpoints', // directory for snapshot files
  keepHistory: 5,                       // retain last 5 snapshots; delete older
  lsnThreshold: 1000,                   // checkpoint every 1000 log entries
});

const reader = new CheckpointReaderImpl({
  checkpointPath: './data/checkpoints',
});
```

Snapshots are written atomically (`atomicWriteFile`) — a crash mid-write
leaves the previous snapshot intact. `latest.json` is updated only after the
snapshot file is fully flushed, so `readLatest()` always returns a complete
snapshot.

## Writing a snapshot

```ts
// entities: the full state you want to snapshot — e.g. InMemoryEntityRegistry
const snapshot = myEntityRegistry.exportState();    // → Record<string, EntityState>
const currentLSN = walWriter.currentLSN();

await writer.writeSnapshot(currentLSN, snapshot);
// → writes checkpoint-lsn-00002000.json + updates latest.json
```

Call after every `lsnThreshold` WAL entries, and always on SIGTERM (before
exit) to minimise replay on the next restart.

## Crash recovery sequence

```ts
async function startWithRecovery() {
  // 1. Try to load latest checkpoint
  const snapshot = await reader.readLatest();

  if (snapshot) {
    myEntityRegistry.importState(snapshot.entities);
    console.log(`Restored from checkpoint LSN ${snapshot.lsn}`);
  }

  // 2. Replay WAL from the checkpoint's LSN + 1 (or from 0 if no checkpoint)
  const replayFrom = snapshot ? snapshot.lsn + 1 : 0;

  for await (const entry of walReader.read({ fromLSN: replayFrom })) {
    myStateMachine.apply(entry.command);
  }

  console.log('Recovery complete');
}
```

## Finding a specific checkpoint

```ts
// List all saved checkpoints (sorted LSNs)
const lsns = await reader.listSnapshots();
// → [1000, 2000, 3000, 4000, 5000]

// Read a specific snapshot (exact LSN match)
const snap = await reader.readByLSN(3000);

// Read the nearest snapshot that covers up to a target LSN
// (useful for point-in-time recovery: find the last checkpoint ≤ targetLSN)
const nearSnap = await reader.findNearestSnapshot(2500);
// → returns checkpoint at LSN 2000
```

`readLatest()` / `readByLSN()` return `null` if the file is missing or
corrupted; always handle the null case by falling back to full WAL replay.

## Checkpoint trigger strategies

```ts
let entriesSinceCheckpoint = 0;
const LSN_THRESHOLD = 1000;
const INTERVAL_MS = 60_000;

// Strategy 1: LSN threshold (most common)
function onWALApply(lsn: number, entities: Record<string, EntityState>) {
  entriesSinceCheckpoint++;
  if (entriesSinceCheckpoint >= LSN_THRESHOLD) {
    entriesSinceCheckpoint = 0;
    writer.writeSnapshot(lsn, entities).catch(logger.error);
  }
}

// Strategy 2: Time interval
setInterval(async () => {
  await writer.writeSnapshot(wal.currentLSN(), entityRegistry.exportState());
}, INTERVAL_MS);

// Strategy 3: Explicit flush on shutdown (always do this)
process.on('SIGTERM', async () => {
  await writer.writeSnapshot(wal.currentLSN(), entityRegistry.exportState());
  process.exit(0);
});
```

Combine threshold + SIGTERM flush: the threshold keeps recovery time bounded
during normal operation; the SIGTERM flush minimises replay after a clean
shutdown.

## History retention

`keepHistory: 5` keeps the 5 newest snapshots and deletes older ones
automatically after each `writeSnapshot()`. Set it to at least 2 so a
corrupt "latest" can fall back to the previous one:

```ts
const snap = await reader.readLatest()
  ?? await reader.findNearestSnapshot(Infinity); // next-best if latest is corrupt
```

## Operational notes

- **Snapshot granularity.** Keep snapshot writes fast — avoid deep copies of
  large binary blobs. Store compact representations or references.
- **Atomic writes.** `CheckpointWriterImpl` uses `atomicWriteFile` (temp file
  + rename). A crash mid-write leaves the previous snapshot intact.
- **No compression yet.** `compressionEnabled: true` is a future hook. For
  large state, gzip at the application layer before calling `writeSnapshot`.
