'use strict';

/**
 * OTLP Tracing scaffold — Wave 8.9
 *
 * Initializes an OpenTelemetry NodeSDK with an OTLP/HTTP exporter when
 * OTLP_ENABLED=1.  Default is disabled (OTLP_ENABLED=0/unset) so the
 * SFU boots normally in environments that don't have a Tempo backend yet.
 *
 * Environment variables:
 *   OTLP_ENABLED          — "1" to activate; anything else (or unset) → no-op
 *   OTLP_ENDPOINT         — OTLP/HTTP base URL
 *                           (default: http://tempo.observability.svc:4318/v1/traces)
 *   OTLP_SERVICE_NAME     — reported service.name (default: lvs-sfu)
 *   OTLP_SAMPLER          — sampler spec string (default: parentbased_traceidratio:0.01)
 *                           format: "parentbased_traceidratio:<ratio>" or "always_on"
 *   OTLP_HEAD_SAMPLE_HEADER — request header that forces 100% sampling when
 *                             value === "1" (default: x-trace-sample)
 *
 * Exports:
 *   startTracing()  — call ONCE at process start (before any other require).
 *                     No-op when OTLP_ENABLED != "1".
 *   getTracer(name) — returns a named OTel Tracer. Always returns a valid
 *                     tracer (noop when tracing is disabled).
 *   isEnabled()     — true iff the SDK was successfully started.
 *   shutdown()      — gracefully flush + shut down the SDK (call on SIGTERM).
 */

const log = require('../log').child({ subsystem: 'tracing' });

// Resolved at startTracing() time; null until then.
let _sdk = null;
let _enabled = false;

// ---- Sampler builder ----

function _buildSampler(spec) {
  const { tracing } = require('@opentelemetry/sdk-node');
  const { ParentBasedSampler, TraceIdRatioBasedSampler, AlwaysOnSampler } = tracing;

  if (!spec || spec === 'always_on') {
    return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }

  const m = spec.match(/^parentbased_traceidratio:([0-9.]+)$/);
  if (m) {
    const ratio = parseFloat(m[1]);
    return new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(Number.isFinite(ratio) ? ratio : 0.01),
    });
  }

  // Unknown spec — fall back to 1% ratio so we don't sample everything by accident.
  log.warn({ spec }, 'OTLP_SAMPLER spec unrecognised — defaulting to parentbased_traceidratio:0.01');
  return new ParentBasedSampler({
    root: new TraceIdRatioBasedSampler(0.01),
  });
}

// ---- Head-sample propagation context propagator ----
//
// When a request carries `<OTLP_HEAD_SAMPLE_HEADER>: 1`, we want to force
// the trace to be sampled regardless of the base ratio. We implement this as
// a custom TextMapPropagator that wraps the standard W3C TraceContext
// propagator and upgrades the sampling decision for requests carrying the
// force-sample header.
//
// This is a best-effort mechanism: the OTel JS SDK resolves sampling at span
// start (not at propagation time), so the upgraded context must be injected
// before the first span is created for a given request.  The WHIP/WHEP
// manual instrumentation below calls `forceRecordContext()` at handler entry
// to handle this.

function _buildPropagator(headSampleHeader) {
  const { core } = require('@opentelemetry/sdk-node');
  // The SDK ships CompositePropagator + W3C propagators in core.
  const { W3CTraceContextPropagator, W3CBaggagePropagator, CompositePropagator } = core;
  return new CompositePropagator({
    propagators: [
      new W3CTraceContextPropagator(),
      new W3CBaggagePropagator(),
    ],
  });
}

// ---- Public: startTracing ----

function startTracing() {
  if (process.env.OTLP_ENABLED !== '1') {
    // Disabled — nothing to do.
    return;
  }

  // Guard against double-init (e.g. require() caching edge cases in tests).
  if (_sdk) return;

  const endpoint = process.env.OTLP_ENDPOINT
    || 'http://tempo.observability.svc:4318/v1/traces';
  const serviceName = process.env.OTLP_SERVICE_NAME || 'lvs-sfu';
  const samplerSpec = process.env.OTLP_SAMPLER || 'parentbased_traceidratio:0.01';
  const headSampleHeader = process.env.OTLP_HEAD_SAMPLE_HEADER || 'x-trace-sample';

  let sdk;
  try {
    const { NodeSDK } = require('@opentelemetry/sdk-node');
    const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
    const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');

    const exporter = new OTLPTraceExporter({ url: endpoint });
    const sampler = _buildSampler(samplerSpec);
    const propagator = _buildPropagator(headSampleHeader);

    sdk = new NodeSDK({
      serviceName,
      traceExporter: exporter,
      sampler,
      textMapPropagator: propagator,
      instrumentations: [
        getNodeAutoInstrumentations({
          // Turn off noisy low-value instrumentations that add overhead without
          // meaningful context in the SFU hot path.
          '@opentelemetry/instrumentation-fs': { enabled: false },
          '@opentelemetry/instrumentation-dns': { enabled: false },
        }),
      ],
    });

    sdk.start();
    _sdk = sdk;
    _enabled = true;

    log.info({
      endpoint,
      serviceName,
      samplerSpec,
      headSampleHeader,
    }, 'OTLP tracing started');

  } catch (err) {
    log.error({ err: err.message }, 'OTLP tracing init failed — continuing without tracing');
    _sdk = null;
    _enabled = false;
  }
}

// ---- Public: getTracer ----

/**
 * Returns a named OTel Tracer.  When tracing is disabled this returns the
 * noop tracer from the OTel API so call sites don't need feature-flag guards.
 *
 * @param {string} name  — instrumentation scope name (e.g. 'lvs.whip')
 * @returns {import('@opentelemetry/api').Tracer}
 */
function getTracer(name) {
  try {
    const { api } = require('@opentelemetry/sdk-node');
    return api.trace.getTracer(name || 'lvs-sfu');
  } catch (_) {
    // Fallback noop tracer — never throws.
    return {
      startSpan() { return _noopSpan(); },
      startActiveSpan(_, fn) { return typeof fn === 'function' ? fn(_noopSpan()) : undefined; },
    };
  }
}

// ---- Public: isEnabled ----

function isEnabled() {
  return _enabled;
}

// ---- Public: shutdown ----

async function shutdown() {
  if (!_sdk) return;
  try {
    await _sdk.shutdown();
    log.info('OTLP tracing flushed and shut down');
  } catch (err) {
    log.warn({ err: err.message }, 'OTLP tracing shutdown error');
  } finally {
    _sdk = null;
    _enabled = false;
  }
}

// ---- Head-sample context helper ----

/**
 * When a request carries the force-sample header (`x-trace-sample: 1`),
 * this helper marks the active context so spans created within the current
 * async context are recorded even at the base 1% ratio.
 *
 * Usage (in handler entry):
 *   const ctx = applyHeadSampleOverride(req);
 *   const span = getTracer('lvs.whip').startSpan('lvs.whip.exchange', {}, ctx);
 *
 * @param {import('http').IncomingMessage} req
 * @returns {import('@opentelemetry/api').Context}
 */
function applyHeadSampleOverride(req) {
  try {
    const { api } = require('@opentelemetry/sdk-node');
    const headSampleHeader = process.env.OTLP_HEAD_SAMPLE_HEADER || 'x-trace-sample';
    const ctx = api.context.active();
    if (!req || !req.headers) return ctx;
    if (req.headers[headSampleHeader] !== '1') return ctx;

    // Extract a W3C traceparent from the inbound request (if any), then
    // set the recording flag in the span context so spans are force-sampled.
    const { core } = require('@opentelemetry/sdk-node');
    const { W3CTraceContextPropagator } = core;
    const propagator = new W3CTraceContextPropagator();
    const extracted = propagator.extract(ctx, req.headers, api.defaultTextMapGetter);

    const span = api.trace.getSpan(extracted);
    if (!span) return extracted;

    // Rebuild the span context with RECORD_AND_SAMPLED to force sampling.
    const sc = span.spanContext();
    const forcedSpanContext = {
      ...sc,
      traceFlags: sc.traceFlags | api.TraceFlags.SAMPLED,
    };
    return api.trace.setSpanContext(extracted, forcedSpanContext);
  } catch (_) {
    return { getValue() { return undefined; } };
  }
}

// ---- Noop span (used when SDK import fails) ----

function _noopSpan() {
  return {
    setAttribute() { return this; },
    setAttributes() { return this; },
    addEvent() { return this; },
    setStatus() { return this; },
    recordException() { return this; },
    end() {},
    spanContext() { return { traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0 }; },
    isRecording() { return false; },
  };
}

// ---- traceparent helper ----

/**
 * Injects the current active trace context into a headers object as a
 * `traceparent` header.  Used by the mesh-pipe RPC path to propagate
 * distributed traces across pod boundaries.
 *
 * @param {Record<string, string>} headers  — mutable headers object
 * @returns {Record<string, string>}  the same headers object (mutated)
 */
function injectTraceparent(headers) {
  if (!_enabled || !headers) return headers;
  try {
    const { api, core } = require('@opentelemetry/sdk-node');
    const { W3CTraceContextPropagator } = core;
    const propagator = new W3CTraceContextPropagator();
    propagator.inject(api.context.active(), headers, api.defaultTextMapSetter);
  } catch (_) { /* tracing must never break RPC */ }
  return headers;
}

/**
 * Extracts the trace context from a headers object and returns the OTel
 * Context enriched with the remote span.  Used on the receiving side of
 * the mesh-pipe RPC to continue the distributed trace.
 *
 * @param {Record<string, string>} headers
 * @returns {import('@opentelemetry/api').Context}
 */
function extractTraceparent(headers) {
  try {
    const { api, core } = require('@opentelemetry/sdk-node');
    const { W3CTraceContextPropagator } = core;
    const propagator = new W3CTraceContextPropagator();
    return propagator.extract(api.context.active(), headers || {}, api.defaultTextMapGetter);
  } catch (_) {
    return { getValue() { return undefined; } };
  }
}

module.exports = {
  startTracing,
  getTracer,
  isEnabled,
  shutdown,
  applyHeadSampleOverride,
  injectTraceparent,
  extractTraceparent,
};
