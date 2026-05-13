# v0.4.x Roadmap

**Status:** draft, post-RFCs
**Date:** 2026-04-28
**Source RFCs (all in `docs/specs/`):**
- `v0.4-api-cleanup.md` (827 lines)
- `v0.4-cluster-network-transport.md` (648 lines)
- `v0.4-wire-format-versioning.md` (359 lines)
- `v0.4-peer-addressed-delivery.md` (822 lines)

This roadmap synthesizes the four design specs into a sequenced execution plan. **Each minor stays focused** — the API cleanup RFC argued the case for "sed-safe upgrade" in v0.4.0 (a v0.3.6 → v0.4.0 jump should be mechanical, not capability-changing); the other three RFCs ship as additive minors.

---

## §1. Sequence

| Release | Theme | Engineer-days | Sources |
|---|---|---|---|
| **v0.4.0** | Cleanup + correctness | ~5–8 | `v0.4-api-cleanup.md` + adapter bug-fix appendix from `v0.4-cluster-network-transport.md` |
| **v0.4.1** | Real network transport for membership | ~5 | `v0.4-cluster-network-transport.md` (option a) |
| **v0.4.2** | Wire-format versioning | ~5–7 | `v0.4-wire-format-versioning.md` (option a) |
| **v0.4.3** | Peer-addressed delivery | ~17 + 9 | `v0.4-peer-addressed-delivery.md` |

**Total v0.4.x:** ~41–46 engineer-days. ~9–10 weeks at one engineer; ~3–4 weeks parallelized across two.

The order is intentional:
- v0.4.0 first because every later release should land on a clean, deprecated-symbols-removed surface.
- v0.4.1 unblocks any consumer that wants real `Cluster.create()` multi-node deployments — that's a long-standing C5 honest deferral.
- v0.4.2 lands wire-versioning *before* peer-addressed delivery so the new `MessageType.CUSTOM` envelope ships with versioning from day one.
- v0.4.3 lands the headline feature for `websocket-gateway` Wave 4c.

---

## §2. v0.4.0 — Cleanup + correctness

### Goals
1. Remove every `@deprecated` symbol that's been carrying a deprecation warning since v0.3.4 or v0.3.5.
2. Fix four concrete adapter bugs surfaced by the network-transport RFC (separate from the new transport feature itself).
3. Land the M4 deferral reversal: `MetricsRegistry` threading on `ConfigManager` + `ServiceRegistry`.
4. Land M11: `RebalanceManager.start({ seedOwnership })` with `cluster.snapshot()` as canonical seed source — closes the websocket-gateway `previousOwnerId` workaround.

### What gets removed (deprecated since v0.3.4 / v0.3.5)
Per `v0.4-api-cleanup.md` §3:
- `ClusterConfig.transport` (renamed to `pubsub` in v0.3.4)
- `TransportConfig` type alias (replaced by `PubSubConfig`)
- Routing `TimeoutError` (replaced by `ForwardingTimeoutError` in v0.3.5)
- `MessageBatcher.destroy()` (replaced by `stop()`)
- `KeyManager.decrypt` legacy `'salt'` literal fallback (v0.3.4 random-salt is now the only path)

### What stays deprecated through v0.4.x (added in v0.3.6)
- `*Options` aliases (`NodeOptions`, `ClusterOptions`, `AgentOptions`, `ClaimOptions`, `CrdtRegistryOptions`, `StoreSnapshotOptions`) → `*Config` is canonical but both names work
- `Node.isRunning()` → `isStarted()`
- `DistributedLock` positional constructor → config-object form

### Adapter bug-fix appendix (from `v0.4-cluster-network-transport.md` §5)
- **`TCPAdapter.start()`** emits a `DeprecationWarning` at `:82-85` but `Cluster.ts:575` calls it unconditionally. Either suppress or fix.
- **`WebSocketAdapter.send()`** at `:174` casts every `Message` to `GossipMessage` — breaks PING/PONG payloads. Fix the cast.
- **`TCPAdapter`** doesn't rebind `nodeId.port` after listening on ephemeral port 0 (the WebSocket adapter does this correctly at `WebSocketAdapter.ts:108-112`). Fix.
- **`GRPCAdapter.getConnectedNodes()`** at `:233-244` has a parsing/storage mismatch. Recommend deprecating in v0.4.0 (mark `@deprecated v0.4.0; removed in v0.5.0`) rather than fixing — gRPC adapter is a skeleton with limited consumer interest.

### What's new
- **M4 deferral reversal** (per `v0.4-api-cleanup.md` §4): `MetricsRegistry` accepted by `ConfigManager` and `ServiceRegistry`. Counters TBD per the RFC.
- **M11**: `RebalanceManager.start({ seedOwnership })` walks the registry on start to populate `ownerCache`, so `previousOwnerId` is non-null on the first observed migration. Optional flag, default `false`. websocket-gateway can pass it once `RebalanceManager` is wired with a real registry.

### Effort
- API cleanup: ~5 days (per the RFC)
- M4 reversal: ~0.5 day
- M11 cache seed: ~1 day
- Adapter bugs: ~1.5 days
- **Total: ~8 days**

### Migration impact for `websocket-gateway`
- Mechanical sed-replace of `transport` → `pubsub`, `TimeoutError` → `ForwardingTimeoutError`, etc. The cleanup RFC includes a `docs/migration/v0.4.0.md` template.
- `M11 seedOwnership: true` becomes available. Their per-resource-type cache workaround can be dropped if they want.

---

## §3. v0.4.1 — Real network transport for cluster membership

### Goals
Make `Cluster.create()` viable for real multi-node deployments using `tcp` / `websocket` transport. Closes the v0.3.4 honest deferral on C5.

### Scope (per `v0.4-cluster-network-transport.md` option (a))
Additive `ClusterConfig.transport` field that mirrors `createNode()`'s resolver. The two fabrics — `pubsub` (cross-node messaging) and `transport` (cluster gossip / membership / failure detection) — stay explicitly distinct. Most additive option; smallest blast radius.

```ts
const cluster = await Cluster.create({
  nodeId: 'node-A',
  topic: 'rooms',
  pubsub: { type: 'redis', url: 'redis://...' },
  transport: { type: 'tcp', address: '0.0.0.0', port: 7001, seedNodes: ['node-B:7001'] },
  registry: { type: 'crdt' },
});
```

### Deferred to v0.4.2+
- **Option (b) `RedisGossipAdapter`** — Redis pub/sub as the gossip transport itself, eliminating the need for a separate transport layer when consumers already run Redis. Strictly additive on top of v0.4.1; queue for v0.4.2 or later.
- **Option (c) unification of `createNode` / `Cluster.create()`** — defer to v0.5.x. Currently they have distinct trajectories and unifying is more refactor than feature.

### Effort
~5 days per the RFC. Mostly composition (existing adapters work; we're adding the resolution path) plus integration tests for 3-node TCP / WebSocket convergence.

---

## §4. v0.4.2 — Wire-format versioning

### Goals
Close the DC-6.2 honest limitation. Every wire shape carries an envelope version; nodes refuse messages they can't parse rather than silently dropping fields.

### Scope (per `v0.4-wire-format-versioning.md` option (a))
Add `v: number` to every library-owned wire shape:
- `EntityUpdate` (over PubSub via `EntityRegistrySyncAdapter`)
- `BusEvent` (EventBus persist + replay)
- `Message` (Transport — gossip, ping/pong, etc.)
- WAL entry format (already structured; gets a version too)

**Convention:** `{ v: 1, ... }`. Missing `v` is treated as `v: 1` for v0.3.x → v0.4.0 backwards compat. Increment on incompatible change. Optional fields don't bump the version.

**Compatibility window:** a node running version N accepts envelopes with `v` = N or N-1. Beyond that, reject with `WireFormatVersionError`, log + metric.

### What's not included
- **Pipeline event payloads** stay application-owned. Library can only version what it owns.
- **`OwnershipChangePayload`** is local-only (verified: emitted as `EventEmitter` events at `RebalanceManager.ts:504,508`, never published over PubSub) — doesn't need a wire version.
- **Schema registry / format negotiation** (option (b) / (c) in the RFC) — out of scope for v0.4.x. Library promises *honest failure* on incompatibility, not *automatic compatibility*.

### Sequencing note
Land **before** v0.4.3 (peer-addressed delivery) so the new `MessageType.CUSTOM` envelope ships with versioning from day one rather than retrofitting it.

### Effort
~5–7 days per the RFC. Phase 1 (envelope + reject path): 3–5 days. Phase 2 (snapshot.versions for cross-version observability): 2 days.

---

## §5. v0.4.3 — Peer-addressed delivery

### Goals
Close DC-PIPELINE-7. websocket-gateway's Wave 4c needs `node.sendToPeer(peerId, topic, payload)` instead of PubSub-by-convention. The architectural win for them is replacing Redis fan-out (every node sees every event) with owner-routed delivery (one message, one peer).

### Scope (per `v0.4-peer-addressed-delivery.md`)
Headline API:
```ts
await node.sendToPeer(peerId, 'app.room.broadcast', { roomId, message });
const reply = await node.requestPeer(peerId, 'app.room.snapshot', { roomId }, { timeoutMs: 5000 });

node.onPeerMessage('app.room.broadcast', (msg, ctx) => { ... });
node.onPeerRequest('app.room.snapshot', async (req) => { ... });
```

Plus routing helper: `router.sendToOwner(resourceId, topic, payload)` and `router.handleOrForward(...)`.

### Headline decisions (verbatim from the RFC)
1. Envelope rides inside `MessageType.CUSTOM` — piggybacks on existing gossip framing + signing + clusterId checks.
2. At-most-once default; at-least-once opt-in with dedup helper (consumer idempotency required).
3. SUSPECTED peers proceed; LEAVING refuses by default (overridable for `ClusterLifecycle`'s drain path); DEAD fails fast.
4. Bounded per-peer outbound queue (1000), fail-fast default + drop-oldest opt-in. **No block mode** (deadlock footgun).
5. Reuse `/gossip/message` HTTP endpoint — don't fork inbound surface.
6. No FIFO ordering. Per-peer-per-topic FIFO deferred to v0.5.
7. clusterId mismatch silently drops (info-leak prevention).

### Effort
- v0.4.3 (delivery primitive): ~17 days
- v0.4.4 (backpressure extension via optional `Transport.supportsPeerBackpressure()`): ~9 days
- websocket-gateway Wave 4c migration: ~4 days on their side

---

## §6. What v0.4.x does NOT commit to

- **Multi-region** — explicitly out of scope per the original integration spec §3.
- **Replacing the websocket-gateway DynamoDB outbox** — out of scope.
- **Custom `SocialApplicationModule`** — Track 6 from the original spec, deferred indefinitely.
- **Schema registry / Avro-style format negotiation** — wire-format-versioning RFC option (b) is explicitly NOT what we're shipping.
- **Per-peer-per-topic FIFO ordering** — peer-addressed-delivery RFC defers this to v0.5.
- **`createNode` / `Cluster.create()` unification** — cluster-network-transport RFC defers to v0.5.x.

---

## §7. Risks

| Risk | Mitigation |
|---|---|
| `*Options` aliases removed too early break a consumer | v0.4.0 only drops v0.3.4 / v0.3.5 deprecations; v0.3.6 deprecations stay through v0.4.x |
| `ClusterConfig.transport` is now a NEW field with different semantics from the v0.3.4 deprecated alias | Per RFC: the v0.3.4 alias is removed in v0.4.0 (one breaking change called out explicitly in the changelog). Migration guide spells out before/after. |
| Wire-format versioning regresses cross-version compat | One-step compatibility window (N accepts N or N-1), `WireFormatVersionError` is logged + metric'd, never silent |
| Peer-addressed delivery introduces deadlocks under backpressure | No `block` mode at all; fail-fast or drop-oldest only |
| Adapter bug fixes regress existing transport users | Each fix gets its own integration test; `TCPAdapter` and `WebSocketAdapter` get explicit 3-node convergence tests in v0.4.0 |

---

## §8. Sign-off

This roadmap is **draft**. Sign-offs needed before v0.4.0 starts:

- [ ] distributed-core maintainer — confirms the staged sequence (one feature per minor) over the alternative of bundling everything into v0.4.0.
- [ ] websocket-gateway lead — confirms the v0.4.0 "sed-safe upgrade" property is preserved (no behaviour change for them other than the deprecation removals they've already migrated past).
- [ ] websocket-gateway lead — confirms v0.4.3 timing for peer-addressed delivery (no earlier than v0.4.3 = ~5–7 weeks out at one engineer; can pull forward if they staff a parallel engineer to help).

If any of these sign-offs are blocked, the affected RFC defers to v0.5.x rather than rushing into v0.4.x.
