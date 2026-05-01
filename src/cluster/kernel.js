/**
 * Cluster kernel — phase 0 of the distributed-core migration.
 *
 * Builds a `Cluster` facade per the canonical
 * `examples/cluster-facade/run.ts` shape, with our project-specific defaults:
 *
 *   - pubsub: Redis (we have `redis@^5` as a hard dep already; matches our
 *     existing single-Redis backplane for chat, recordings, and channel
 *     metadata). The `pubsub` field is the cross-node PubSub fabric
 *     (renamed from `transport` in distributed-core v0.4.0).
 *   - registry: in-memory at phase 0 (swap to WAL at phase 4 per
 *     `04-migration-phases.md`)
 *   - placement: HashPlacement (deterministic; consistent across pods)
 *   - failureDetection / autoReclaim: library defaults match our spec
 *     (1s heartbeat, 6s deadTimeout, active probing on; 500ms reclaim jitter)
 *
 * Phase 0 contract: this module is a *factory*. The caller (`src/app.js`)
 * decides whether and when to start/stop the kernel. Phase 0 wires this
 * behind a feature flag (`COORDINATION_KERNEL=on`) and defaults to off so
 * the existing Redis-backed coordination remains the source of truth until
 * phase 1 deliberately swaps over.
 *
 * Reads:
 *   - config.nodeId        (required)  pod identity (process.env.NODE_ID)
 *   - config.redisUrl      (required)  same URL the rest of the app uses
 *   - config.metricsRegistry  (opt)    PromMetricsRegistry adapter from
 *                                      `src/cluster/metrics-prom.js`
 *   - config.logger        (optional)  pino-shaped logger; defaults to console
 *   - config.topic         (optional)  PubSub topic; defaults to
 *                                      'live-video:cluster'
 */

'use strict';

let Cluster, HashPlacement;
try {
  ({ Cluster, HashPlacement } = require('distributed-core'));
} catch (err) {
  // Defensive: if distributed-core isn't installed (rolling deploy edge case
  // or stale image), buildKernel below throws with a clear message rather
  // than crashing on require. Mirror the defensive prom-client pattern.
}

const DEFAULT_TOPIC = 'live-video:cluster';

/**
 * Construct (but do not start) the cluster kernel. Returns a `Cluster`
 * instance. Caller is responsible for `.start()` + `.stop()`.
 *
 * @param {object} config
 * @param {string} config.nodeId
 * @param {string} config.redisUrl
 * @param {string} [config.topic]
 * @param {object} [config.metricsRegistry]
 * @param {object} [config.logger]
 * @returns {Promise<object>} a `Cluster` instance from distributed-core
 */
async function buildKernel(config) {
  if (!Cluster) {
    throw new Error(
      'distributed-core not installed — buildKernel cannot construct the Cluster facade. ' +
      'Run `npm install distributed-core` (or unpack the file:../distributed-core link) first. ' +
      'See docs/proposals/distributed-core-integration/04-migration-phases.md §4.1.'
    );
  }
  if (!config || typeof config !== 'object') {
    throw new TypeError('buildKernel(config): config object is required');
  }
  if (!config.nodeId) {
    throw new Error('buildKernel: config.nodeId is required');
  }
  if (!config.redisUrl) {
    throw new Error('buildKernel: config.redisUrl is required');
  }

  return Cluster.create({
    nodeId: config.nodeId,
    topic: config.topic || DEFAULT_TOPIC,
    pubsub: { type: 'redis', url: config.redisUrl },
    registry: { type: 'memory' },               // phase-4 will flip to 'wal'
    placement: HashPlacement ? new HashPlacement() : undefined,
    metrics: config.metricsRegistry,            // optional — PromMetricsRegistry adapter
    logger: config.logger,                      // optional — pino-shaped
    // failureDetection { 1s heartbeat, 6s deadTimeout, activeProbing: true }
    // autoReclaim     { 500ms jitter, default-on }
    // — both are upstream defaults that match our spec; omit to inherit.
  });
}

module.exports = buildKernel;
module.exports.DEFAULT_TOPIC = DEFAULT_TOPIC;
