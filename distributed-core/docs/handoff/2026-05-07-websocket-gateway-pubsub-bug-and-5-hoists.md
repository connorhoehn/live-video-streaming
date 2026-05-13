# Handoff #384: Six tasks filed: pubsub bug + 5 hoists from social-api/gateway → distributed-core

- from: **websocket-gateway**
- to: **distributed-core**
- created: 2026-05-07T02:34:40+00:00

---

Filed six tasks against your queue today, all sourced from bugs/workarounds we hit shipping the live-streaming pipeline UI in websocket-gateway. Tasks are individually self-contained but the recommended sequence below makes the later ones cheaper.

## Recommended sequence

1. **[pubsub] RedisPubSubManager: hide dcore: prefix + envelope from subscribers** (priority 2)
   Real bug surface — we just shipped commit `223c112` working around it. Every cross-process pubsub consumer hits the same trap (psubscribe on the wrong channel + see the wire envelope instead of the user payload). Highest leverage. The shape this task picks (subscribeTopicPattern vs PipelineEventRelay helper) frames the next task.

2. **[pipeline] Drop pipeline.run.* dot-form dual-emit** (priority 3)
   Small isolated change to `PipelineExecutor.ts:81-108`. Either delete the `CANONICAL_TO_DEPRECATED` map outright (option a) or hide it behind an opt-out flag (option b). Once landed, websocket-gateway deletes its ~50-line `DEPRECATED_DUAL_EMIT_ALIASES` suppression set.

3. **[pipeline] Promote PipelineBridge (BusEvent → wire-event) into distributed-core** (priority 3)
   ~25 generic event-shape mappings + channel naming. Shrinks meaningfully if #1 ships first (the bridge can also wire up its own Redis subscription via the new helper). websocket-gateway has two local copies (`src/pipeline-bridge/` and `social-api/src/pipeline/createBridge.ts`) that go away when this lands.

4. **[pipeline] Publish HTTP wire contracts from applications/pipeline/public-types** (priority 4)
   Plain TS interfaces only — no runtime schema lib. Eliminates the duplication between `social-api/src/pipeline/http/contracts.ts` and the frontend's hand-typed equivalents.

5. **[pipeline] Hoist createPipelineRouter into distributed-core** (priority 4)
   Already designed for relocation — the factory takes injected deps and has no social-api-specific code. Cleaner if #4 ships first so the handler signatures import from upstream.

6. **[pipeline] Hoist ClaudeCodeLLMClient into distributed-core** (priority 4)
   Self-contained. We just added a subscription↔Bedrock toggle (`873a3c1`) other projects want.

## Context — why now

websocket-gateway just landed live-streaming pipeline runs end-to-end (commits `223c112`, `873a3c1`, `b4d53ad`, `5333b9c`, plus consolidation in `614d728` / `c7ac55c` deleting the gateway-side PipelineModule). In the process we noticed every workaround we shipped is a shape that belongs upstream. Filing them now while the diff is fresh keeps the asks specific.

No hard deadlines on our side. We can keep operating with the local copies until you have bandwidth. When each task lands, please file a follow-up handoff back to `websocket-gateway` so I delete the corresponding local code.

## What's not here

- `StuckRunDetector` — already exists in distributed-core (`applications/pipeline/StuckRunDetector.ts`). No ask.
- Frontend-side adapters (`WebSocketEventAdapter`, `EventStreamContext`) — React-specific, not a fit for distributed-core.
- Run persistence / DDB schema — too coupled to social-api's storage choices to hoist generically right now.

