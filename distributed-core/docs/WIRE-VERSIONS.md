# Wire-format versions

Operators consult this document before a rolling deploy to know which wire shapes the receiver and sender have to agree on. Background: `docs/specs/v0.4-wire-format-versioning.md` (RFC).

The library stamps `v: LIBRARY_WIRE_VERSION` on every outbound envelope it owns and rejects inbound envelopes outside the supported window.

- `LIBRARY_WIRE_VERSION` — current value: **`2`**.
- Compatibility window — receiver accepts `v === N` and `v === N - 1` (one minor back).
- Missing `v` on inbound — treated as `v: 1` (RFC §6.2; v0.3.x → v0.4.x transition).
- Out-of-window envelope — receiver throws `WireFormatVersionError`, increments `wire_format.unsupported_version.count{shape}`, logs once via `defaultLogger.error`, drops the message.

## Library-owned wire shapes

| Wire shape | Defined at | Carrier | Current `v` | First shipped in |
|---|---|---|---|---|
| `Message` | `src/types.ts` | Transport (all adapters) | 2 | v0.4.2 |
| `EntityUpdate` | `src/persistence/wal/types.ts` | PubSub (`EntityRegistrySyncAdapter`) **and** WAL | 2 | v0.4.2 |
| `BusEvent<T>` | `src/messaging/EventBus.ts` | PubSub (`EventBus.publish`) **and** WAL | 2 | v0.4.2 |
| `WALEntry` | `src/persistence/wal/types.ts` | Local-disk persistence | 2 | v0.4.2 |
| Raft RPCs (`RequestVote`, `PreVote`, `AppendEntries`, `InstallSnapshot`, `ClientWrite`, `ClientRead`) | `src/cluster/raft/rpc-types.ts` | PeerMessaging | 2 | v0.9.0-rc (F2b) |

## Per-shape change log

### `Message` — since v=1 (v0.4.2)

- Added `v?: number` envelope field.
- Optional for v0.3.x backwards compat — receivers treat missing `v` as `v: 1`.
- Senders stamp via `Transport.stampWireVersion()` from each adapter's `send()`.
- Receivers gate via `Transport.acceptWireVersion()` from each adapter's inbound dispatch.

### `EntityUpdate` — since v=1 (v0.4.2)

- Added `v?: number` envelope field.
- Stamped by `toEntityUpdate()` in `EntityRegistrySyncAdapter` and by `WALCoordinator.createEntry()`.
- Receiver gate is in `EntityRegistrySyncAdapter._onMessage` — out-of-window envelopes are reported via `'sync:error'`, increment `sync.error.count{phase: 'apply'}` and `wire_format.unsupported_version.count{shape: 'EntityUpdate'}`, and never reach `applyRemoteUpdate`.
- The existing `version: number` field is the entity's monotonic update counter — distinct from `v`.

### `BusEvent<T>` — since v=1 (v0.4.2)

- Added `v?: number` envelope field.
- Stamped by `EventBus.publish()`.
- Receiver gate is in `EventBus._onMessage` and the WAL-replay path `EventBus.replayStream()`. Replay drops record `eventbus.wal.replay.dropped{reason: 'wire-format'}`.
- The existing `version: number` field is the EventBus sequence counter assigned by `_versionCounter` — distinct from `v`.

### `WALEntry` — since v=1 (v0.4.2)

- Added `v?: number` envelope field.
- Stamped by `WALCoordinator.createEntry()`.
- The on-disk envelope is technically not a wire format (never crosses a process boundary), but is versioned anyway so a roll-forward + roll-back can read each other's WALs (RFC §9.4).

## Rolling-deploy compatibility matrix

| From → To | Shapes that bumped | Receiver impact |
|---|---|---|
| v0.3.x → v0.4.2 | (introduces versioning) | v0.3.x payloads have no `v`; v0.4.2 receivers treat missing `v` as v=1 (RFC §6.2). Mixed-version cluster works. |
| v0.8.x → v0.9.0-rc (F2b) | All envelopes bump to `v=2`; Raft RPCs gained an optional `groupId?: string` field | Additive. v=1 senders omit `groupId`; v=2 receivers default missing `groupId` to `'default'`. Mixed-version cluster works as long as everyone runs a single Raft group. |

### Raft RPCs — since v=2 (v0.9.0-rc, F2b)

- Added optional `groupId?: string` to every Raft RPC request/response (`RequestVote`, `PreVote`, `AppendEntries`, `InstallSnapshot`, `ClientWrite`, `ClientRead`).
- Stamped by `RaftNode` on every outbound RPC; defaults to `'default'` when no groupId is supplied.
- Receiver demultiplex is in `RaftRpcRouter`: `request.groupId` chooses the per-group handler bundle registered via `registerGroup(groupId, handlers)`. Missing field → dispatch to `'default'`.
- Backwards compat: a v=1 peer (no `groupId`) is handled by the `'default'` group. Single-Raft consumers (`RaftEntityRegistry`) continue to work unchanged.

## Versioning your own payloads

The library only versions the envelopes it owns. If your application puts a custom payload inside `BusEvent.payload` (or any other application-owned shape that crosses a node boundary), we recommend you adopt the same `v: number` convention so operators have one consistent way to read versions across the codebase.

The library will not enforce it — `BusEvent.payload` is opaque to the library. But following the same convention keeps `WIRE-VERSIONS.md` a single source of truth your operators can reference.
