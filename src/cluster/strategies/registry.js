// registry.js — placement strategy pipeline runner.
//
// One pod, one immutable pipeline. The pipeline is constructed at app
// boot from `LVS_PLACEMENT_PIPELINE` (comma-separated strategy ids) and
// the constructed deps (roomLeaseStore, affinityBonus). The pipeline is
// then read-only — no `register()` runtime mutation API per Phase-2
// review agent 1 anti-pattern #1.
//
// Pipeline semantics:
//   - Strategies are executed in declared order.
//   - First strategy returning `redirect !== null` wins; later strategies
//     are skipped (early exit). This is `for-of` with `if (r.redirect)
//     return r`.
//   - On exception or timeout in a strategy, log, increment
//     `sfu_placement_decision_total{outcome="strategy_error"}`, and
//     continue to the next strategy. NEVER halt the pipeline on a
//     strategy error — placement is an optimization, the lease race is
//     the correctness primitive.
//   - All strategies abstain → return `{ redirect: null, reason:
//     'pipeline-exhausted' }`. Caller (`ChannelRouter.claim`) proceeds
//     to the lease race as the legacy code did.
//
// Per-strategy timeout: 50 ms. The placement-decision SLI is p99 < 50ms
// total; 3 strategies × 50ms cap = 150ms worst case but the in-mem
// strategies (`load-aware`) take < 1ms in practice, leaving headroom
// for the one Redis-bound strategy (`room-affine`).

'use strict';

const buildLoadAware = require('./load-aware');
const buildRoomAffine = require('./room-affine');

const DEFAULT_PIPELINE = ['room-affine', 'load-aware'];
const PER_STRATEGY_TIMEOUT_MS = 50;

function parsePipelineEnv(envValue) {
  if (envValue == null) return null; // env unset → caller picks default
  const trimmed = String(envValue).trim();
  if (trimmed === '') return []; // empty string → explicitly DISABLED
  return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
}

function runWithTimeout(fn, ms) {
  return Promise.race([
    fn(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`strategy-timeout:${ms}ms`)), ms)
    ),
  ]);
}

/**
 * Construct the placement pipeline. Returns a runner closure.
 *
 * @param {object} deps
 * @param {string[]|null} deps.pipeline   - explicit strategy ids; null → read from env
 * @param {object|null}   deps.roomLeaseStore - required if 'room-affine' is in the pipeline
 * @param {number}        deps.affinityBonus  - score units to subtract per roommate (load-aware)
 * @param {number}        deps.redirectMargin - load-aware min-delta gate
 * @param {object}        deps.logger
 * @param {object}        deps.metricsHooks   - { onDecision({outcome, durationMs, arn}) }
 */
function buildRegistry({
  pipeline = null,
  roomLeaseStore = null,
  affinityBonus = 0,
  redirectMargin = 0.15,
  logger = null,
  metricsHooks = null,
} = {}) {
  const log = logger || { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const onDecision = metricsHooks && typeof metricsHooks.onDecision === 'function'
    ? metricsHooks.onDecision
    : () => {};

  // Resolve the pipeline. Explicit > env > built-in default.
  const envParsed = parsePipelineEnv(process.env.LVS_PLACEMENT_PIPELINE);
  const requested = pipeline != null ? pipeline : (envParsed != null ? envParsed : DEFAULT_PIPELINE);

  const builtStrategies = [];
  for (const id of requested) {
    if (id === 'load-aware') {
      builtStrategies.push(buildLoadAware({ redirectMargin, affinityBonus, logger: log }));
    } else if (id === 'room-affine') {
      if (!roomLeaseStore) {
        log.warn({ id }, 'placement-registry: room-affine requested but no roomLeaseStore provided; skipping');
        continue;
      }
      builtStrategies.push(buildRoomAffine({ roomLeaseStore, logger: log }));
    } else {
      log.warn({ id }, 'placement-registry: unknown strategy id; skipping');
    }
  }

  log.info({ pipeline: builtStrategies.map((s) => s.id) }, 'placement-registry: pipeline ready');

  /**
   * Run the pipeline. Returns { redirect, reason, strategyTrace } where
   * `redirect` is the chosen nodeId or null.
   */
  async function runPlacementPipeline(ctx) {
    const startedAt = Date.now();
    const strategyTrace = [];
    for (const strategy of builtStrategies) {
      const stratStart = Date.now();
      let result;
      try {
        result = await runWithTimeout(() => strategy.pick(ctx), PER_STRATEGY_TIMEOUT_MS);
      } catch (err) {
        const durationMs = Date.now() - stratStart;
        log.warn({ id: strategy.id, err: err && err.message, durationMs },
          'placement-registry: strategy errored; continuing');
        strategyTrace.push({ id: strategy.id, durationMs, redirect: null, reason: 'strategy-error', error: String(err && err.message || err) });
        onDecision({ outcome: 'strategy_error', durationMs, arn: ctx.arn });
        continue;
      }
      const durationMs = Date.now() - stratStart;
      strategyTrace.push({
        id: strategy.id, durationMs,
        redirect: result && result.redirect != null ? result.redirect : null,
        reason: result && result.reason ? result.reason : 'no-reason',
      });
      if (result && result.redirect != null && result.redirect !== ctx.selfNodeId) {
        const outcome = result.reason || strategy.id;
        const totalMs = Date.now() - startedAt;
        onDecision({ outcome, durationMs: totalMs, arn: ctx.arn });
        return { redirect: result.redirect, reason: outcome, strategyTrace };
      }
    }
    const totalMs = Date.now() - startedAt;
    onDecision({ outcome: 'default', durationMs: totalMs, arn: ctx.arn });
    return { redirect: null, reason: 'pipeline-exhausted', strategyTrace };
  }

  return {
    runPlacementPipeline,
    strategies: builtStrategies, // exposed for tests + introspection
    enabled: builtStrategies.length > 0,
  };
}

module.exports = buildRegistry;
module.exports.parsePipelineEnv = parsePipelineEnv;
module.exports.DEFAULT_PIPELINE = DEFAULT_PIPELINE;
module.exports.PER_STRATEGY_TIMEOUT_MS = PER_STRATEGY_TIMEOUT_MS;
