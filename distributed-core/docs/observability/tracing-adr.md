# ADR: Defer OpenTelemetry adoption until first consumer asks

**Status**: Accepted (2026-05-06)
**Deciders**: distributed-core operator

## Context

OpenTelemetry (OTel) adds distributed tracing across service boundaries. The
question is whether to wire the OTel SDK now or wait until a concrete consumer
(live-video-streaming, websocket-gateway, etc.) requests it.

## Decision

**Defer OTel adoption.** Do not add `@opentelemetry/api` or any exporter to
`distributed-core` until at least one consumer explicitly asks for it.

## Rationale

1. **No current consumer** — no downstream project has filed a request for
   distributed tracing in distributed-core. Adding it now is speculative.

2. **Zero-cost placeholder already exists** — the `Envelope.attributes` bag
   can carry `traceparent` today, as W3C Trace Context requires no SDK.
   Consumers can propagate trace IDs without any library dependency.
   See `hub#1519` and `test/unit/messaging/envelope/Envelope.unit.test.ts`.

3. **SDK adds weight** — `@opentelemetry/api` + `@opentelemetry/sdk-node` +
   an exporter add ~800 KiB to the package. Worthwhile only with an active use
   case.

4. **Constitution alignment** — the distributed-core Constitution mandates
   that work is pull-driven: "do not pre-build — wait for pull."

## Trigger criteria (when to reverse)

Revisit this decision when **any one** of the following is true:

- A consumer (live-video-streaming, websocket-gateway, vnl-ads) files a hub
  task requesting OTel span propagation.
- A production incident requires cross-service trace correlation that cannot
  be achieved by logging `traceparent` from `Envelope.attributes`.
- The team adopts a service mesh (Linkerd/Istio) that injects trace context
  automatically — in that case, OTel SDK in the library would complement rather
  than duplicate mesh tracing.

## Current state

- `Envelope.attributes` carries `traceparent`/`tenant.id` with full round-trip
  fidelity (no SDK required). See `hub#1519`.
- `PeerMessaging` stamps a `traceId` field on outbound envelopes via
  `opts?.traceId ?? this._newId()`.
- No OTLP exporter, no span creation, no OTel SDK dependency.

## Implementation path (when trigger fires)

1. `npm install @opentelemetry/api @opentelemetry/sdk-node @opentelemetry/exporter-otlp-grpc`
2. Create `src/observability/tracing.ts` — `initTracing(config)` function;
   no-op when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset.
3. Wire into operator entry point and node bootstrap.
4. Propagate via `Envelope.attributes['traceparent']` on send;
   extract and start child span on receive.
5. See `docs/k8s-obs/jaeger-tempo.md` for the Helm install recipe.
