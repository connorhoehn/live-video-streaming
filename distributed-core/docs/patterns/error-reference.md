# Error Reference

All library errors extend `CoreError`, which extends the standard `Error` with
a stable `code` string property. Catch by class to handle specific conditions;
catch `CoreError` for any library error.

```ts
import { CoreError, EntityNotFoundError, PeerNotFoundError } from 'distributed-core';

try {
  await router.claim('room-42');
} catch (e) {
  if (e instanceof EntityAlreadyExistsError) {
    // room already claimed by another node
  } else if (e instanceof CoreError) {
    console.error(e.code, e.message);  // stable code string
  }
}
```

---

## Lifecycle errors

| Class | `code` | Thrown when |
|---|---|---|
| `NotStartedError` | `not-started` | Method called before `start()` |
| `AlreadyStartedError` | `already-started` | `start()` called on an already-running instance |
| `ConflictError` | `conflict` | Duplicate registration (registry types, resource names) |

---

## Entity and resource ownership errors

| Class | `code` | Thrown when |
|---|---|---|
| `EntityNotFoundError` | `entity-not-found` | Entity lookup for an unknown ID |
| `EntityAlreadyExistsError` | `entity-already-exists` | Claim for an entity already owned |
| `NotOwnedByNodeError` | `not-owned-by-node` | Mutation of an entity owned by a different node |
| `UnroutableResourceError` | `unroutable-resource` | `ForwardingRouter.call()` when no owner is found |
| `LocalResourceError` | `local-resource` | Resource targeted at this node but not locally owned |
| `RemoteOwnerError` | `remote-owner` | Connection operation on a connection owned by another node |
| `InvalidTransferTargetError` | `invalid-transfer-target` | `transferEntity` to a non-existent or self node |
| `SessionNotLocalError` | `session-not-local` | Session operation on a session owned by a different node |

---

## Distributed lock errors

| Class | `code` | Thrown when |
|---|---|---|
| `NotOwnedError` | `not-owned` | Renewing or releasing a lock not held by this node |
| `StaleLeaderError` | `stale-leader` | Leadership operation after the epoch has advanced |

---

## Peer messaging errors

| Class | `code` | Thrown when |
|---|---|---|
| `PeerNotFoundError` | `peer-not-found` | `sendToPeer`/`requestPeer` to a node not in the membership table |
| `PeerNotAliveError` | `peer-not-alive` | Target peer exists but is not ALIVE |
| `PeerSendTimeoutError` | `peer-send-timeout` | Send did not complete within `timeoutMs` |
| `PeerRequestTimeoutError` | `peer-request-timeout` | Request/response round-trip exceeded `timeoutMs` |
| `PeerBackpressureError` | `peer-backpressure` | Outbound queue full and overflow mode is `fail-fast` |
| `PeerHandlerError` | `peer-handler-error` | Remote handler returned an error envelope |
| `PeerDisconnectedError` | `peer-disconnected` | `PeerMessaging.stop()` called with pending requests |

---

## Raft errors

| Class | `code` | Thrown when |
|---|---|---|
| `NotLeaderError` | `raft-not-leader` | `propose()` called on a non-leader Raft node |
| `RaftTimeoutError` | `raft-timeout` | Proposal did not commit within the deadline |
| `LeadershipLostError` | `raft-leadership-lost` | Leader lost its term mid-proposal |
| `RaftSnapshotError` | `raft-snapshot` | Snapshot creation or installation fails |
| `DuplicateRequestError` | `raft-duplicate` | Duplicate client write (exactly-once session tracking) |
| `NoHealthyNodeInZoneError` | `raft-no-healthy-node-in-zone` | `transferToZone` finds no healthy node in the target zone |
| `ZoneTopologyMissingError` | `raft-zone-topology-missing` | Multi-AZ API called without a `ZoneTopology` wired |
| `NotFreshEnoughError` | `raft-not-fresh-enough` | Bounded-staleness read refused because follower is too stale |
| `QuorumNotReachedError` | `quorum-not-reached` | Quorum fan-out did not receive enough acks |

---

## Routing and coordination errors

| Class | `code` | Thrown when |
|---|---|---|
| `ForwardingTimeoutError` | `forwarding-timeout` | `HttpForwardingTransport` call exceeded its timeout |
| `MisdirectedError` | `misdirected` | Target node returned 421 — it no longer owns the resource |
| `CoordinatorTimeoutError` | `coordinator-timeout` | `RequestCoordinator.coordinate()` exceeded `timeoutMs` |
| `PartitionNotFoundError` | `partition-not-found` | `RequestCoordinator` couldn't resolve a partition for the request |
| `UnsupportedConsistencyError` | `unsupported-consistency` | Consistency level not supported by the replication policy |

---

## Cryptography errors

| Class | `code` | Thrown when |
|---|---|---|
| `InvalidKeyError` | `invalid-key` | `KeyManager` constructed with invalid PEM |
| `MalformedEncryptedPayloadError` | `malformed-encrypted-payload` | Decryption of a corrupt or tampered payload |

---

## Pipeline errors

| Class | `code` | Thrown when |
|---|---|---|
| `UnauthorizedApprovalError` | `unauthorized-approval` | Approval submitted by a non-authorised approver |

---

## Raft RPC errors

| Class | `code` | Thrown when |
|---|---|---|
| `RaftRpcUnregisteredGroupError` | `raft-rpc-unregistered-group` | Inbound RPC arrives for a `groupId` with no registered handlers |
| `RaftRpcSignatureError` | `raft-rpc-signature` | Inbound RPC fails signature verification |

---

## CRDT and change-feed errors

| Class | `code` | Thrown when |
|---|---|---|
| `HLCDriftError` | `hlc-drift` | Incoming HLC timestamp is too far ahead of local clock |
| `CursorEvictedError` | `cursor-evicted` | A paginated change-feed cursor has been evicted due to age/capacity |

---

## Queue and offset errors

| Class | `code` | Thrown when |
|---|---|---|
| `StaleGenerationError` | `stale-generation` | Offset commit rejected because the generation counter has advanced |

---

## Config and discovery errors

| Class | `code` | Thrown when |
|---|---|---|
| `ConfigValidationError` | `config-validation` | `ConfigManager.set()` receives a value that fails validation |
| `UnknownConfigKeyError` | `config-unknown-key` | `ConfigManager.get/set()` references a key that was never registered |
| `UnknownServiceError` | `service-unknown` | `ServiceRegistry` lookup for a service with no registered endpoints |

---

## Misc errors

| Class | `code` | Thrown when |
|---|---|---|
| `TimeoutError` | `timeout` | Generic operation timeout (not peer/Raft-specific) |
| `WalNotConfiguredError` | `wal-not-configured` | WAL method called when WAL is not configured |
| `WireFormatVersionError` | `wire-format-version` | Incoming envelope has an unsupported wire format version |
| `MetricConflictError` | `metric-conflict` | Two metrics registered with the same key but different types |

---

## See also

- `src/common/errors.ts` — all error class definitions with docstrings
- `docs/patterns/peer-messaging.md` — PeerNotFoundError, PeerBackpressureError
- `docs/patterns/resource-routing.md` — UnroutableResourceError
- `docs/patterns/multi-raft.md` — NotLeaderError, RaftTimeoutError
