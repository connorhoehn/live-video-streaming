/**
 * Singleton Manager (Phase 4: Leader Election)
 *
 * Manages leader-elected singleton tasks that should run on only one pod in
 * the cluster. Uses distributed-core's ClusterLeaderElection to fence work:
 * only the leader runs the singleton, and leadership changes trigger automatic
 * stop/start.
 *
 * Singletons managed:
 * - recording-gc: recording retention worker (TTL sweep)
 * - metrics-aggregator: CloudWatch metrics push
 * - chat-cleanup: expired chat message pruning (future)
 *
 * Replaces ad-hoc Redis SETNX gates (e.g., recording-gc.js SINGLE_POD_KEY)
 * with proper leader election + fencing.
 *
 * Refs hub#812 (Phase 4: LeaderElection for singletons)
 */

'use strict';

const { ClusterLeaderElection } = require('distributed-core');
const RedisSingletonLock = require('./redisSingletonLock');
const log = require('../log').child({ subsystem: 'singletons' });

class SingletonManager {
  /**
   * @param {object} deps
   * @param {object} deps.clusterAdapter - ClusterAdapter instance (provides cluster, lock, router)
   * @param {object} [deps.recordingGc] - RecordingGc worker instance
   * @param {object} [deps.cloudWatchExporter] - CloudWatchExporter instance
   * @param {object} [deps.channelReaper] - Channel reaper (ghost-channel sweep)
   * @param {object} [deps.chatCleanup] - Future: chat message cleanup worker
   */
  constructor(deps = {}) {
    this.deps = deps;
    this.elections = new Map();
    this._started = false;
  }

  async start() {
    if (this._started) return;
    if (!this.deps.clusterAdapter || !this.deps.clusterAdapter.started) {
      log.warn('clusterAdapter not started, singletons disabled');
      return;
    }

    const adapter = this.deps.clusterAdapter;
    if (!adapter.lock) {
      log.warn('cluster.lock unavailable, singletons disabled');
      return;
    }

    const nodeId = adapter.nodeId;

    // Choose the lock implementation for leader election.
    //
    // Dcore's built-in lock (`adapter.lock`) is local-only when the cluster
    // is in CRDT registry mode — `tryAcquire` succeeds independently on
    // every pod, which means N pods all win the same election (see
    // `.agent/SINGLETON-SPLIT-BRAIN-2026-05-13.md`). When a Redis client is
    // available we wrap with a `RedisSingletonLock` backstop that uses
    // SETNX/EX as the authoritative gate; cluster-wide exactly-one
    // semantics restored. Falls back to the dcore lock only when Redis is
    // genuinely unavailable (single-pod dev, no-cluster smoke tests).
    const redisMesh = this.deps.redisMesh || this.deps._channelRedis;
    let electionLock = adapter.lock;
    let lockImpl = 'crdt-local';
    if (redisMesh && redisMesh.connected) {
      electionLock = new RedisSingletonLock({ redisMesh, nodeId });
      lockImpl = 'redis-setnx';
    } else {
      log.warn('redisMesh unavailable — falling back to dcore local lock; '
        + 'singletons may split-brain under multi-pod CRDT-mode dcore.');
    }
    log.info({ lockImpl }, 'SingletonManager lock backend selected');

    // Singleton: recording-gc (recording retention worker)
    if (this.deps.recordingGc) {
      const election = new ClusterLeaderElection(
        'recording-gc',
        nodeId,
        electionLock,
        adapter.router,
        {
          leaseDurationMs: 15000,
          renewIntervalMs: 5000,
          ownsRouter: false, // shared router
          metrics: adapter.metrics
        }
      );

      election.on('elected', () => {
        log.info({ group: 'recording-gc' }, 'elected leader, starting worker');
        this.deps.recordingGc.start();
        this._updateGauge('recording-gc', 1);
      });

      election.on('deposed', () => {
        log.info({ group: 'recording-gc' }, 'deposed, stopping worker');
        this.deps.recordingGc.stop().catch((err) => {
          log.warn({ group: 'recording-gc', err: err.message }, 'stop failed');
        });
        this._updateGauge('recording-gc', 0);
      });

      await election.start();
      this.elections.set('recording-gc', election);
    }

    // Singleton: metrics-aggregator (CloudWatch push)
    if (this.deps.cloudWatchExporter) {
      const election = new ClusterLeaderElection(
        'metrics-aggregator',
        nodeId,
        electionLock,
        adapter.router,
        {
          leaseDurationMs: 15000,
          renewIntervalMs: 5000,
          ownsRouter: false,
          metrics: adapter.metrics
        }
      );

      election.on('elected', () => {
        log.info({ group: 'metrics-aggregator' }, 'elected leader, starting exporter');
        this.deps.cloudWatchExporter.start();
        this._updateGauge('metrics-aggregator', 1);
      });

      election.on('deposed', () => {
        log.info({ group: 'metrics-aggregator' }, 'deposed, stopping exporter');
        this.deps.cloudWatchExporter.stop();
        this._updateGauge('metrics-aggregator', 0);
      });

      await election.start();
      this.elections.set('metrics-aggregator', election);
    }

    // Singleton: channel-reaper (ghost-channel TTL sweep). Replaces the
    // curlimages/curl CronJob at k8s/cron-channel-reaper.yaml — in-process
    // leader-elected reaper has no external-auth concerns and auto-rebalances
    // when the leader pod dies.
    if (this.deps.channelReaper) {
      const election = new ClusterLeaderElection(
        'channel-reaper',
        nodeId,
        electionLock,
        adapter.router,
        {
          leaseDurationMs: 15000,
          renewIntervalMs: 5000,
          ownsRouter: false,
          metrics: adapter.metrics
        }
      );

      election.on('elected', () => {
        log.info({ group: 'channel-reaper' }, 'elected leader, starting reaper');
        this.deps.channelReaper.start();
        this._updateGauge('channel-reaper', 1);
      });

      election.on('deposed', () => {
        log.info({ group: 'channel-reaper' }, 'deposed, stopping reaper');
        this.deps.channelReaper.stop().catch((err) => {
          log.warn({ group: 'channel-reaper', err: err.message }, 'stop failed');
        });
        this._updateGauge('channel-reaper', 0);
      });

      await election.start();
      this.elections.set('channel-reaper', election);
    }

    // Singleton: chat-cleanup (future)
    // When implemented, follow the same pattern:
    //   election = new ClusterLeaderElection('chat-cleanup', ...);
    //   election.on('elected', () => { this.deps.chatCleanup.start(); });
    //   election.on('deposed', () => { this.deps.chatCleanup.stop(); });

    this._started = true;
    log.info({ groups: [...this.elections.keys()] }, 'singleton manager started');
  }

  async stop() {
    if (!this._started) return;

    for (const [groupId, election] of this.elections.entries()) {
      try {
        await election.stop();
        log.info({ group: groupId }, 'election stopped');
      } catch (err) {
        log.warn({ group: groupId, err: err.message }, 'election stop failed');
      }
    }

    this.elections.clear();
    this._started = false;
    log.info('singleton manager stopped');
  }

  /**
   * Check if this node is the leader for a given singleton group.
   * @param {string} groupId - 'recording-gc' | 'metrics-aggregator' | 'chat-cleanup'
   * @returns {boolean}
   */
  isLeader(groupId) {
    const election = this.elections.get(groupId);
    return election ? election.isLeader() : false;
  }

  _updateGauge(group, value) {
    // Drive the prom-client `dcore_election_leader{group=...}` gauge so the
    // metric is visible via /api/metrics + Grafana. Writing only to
    // clusterAdapter.metrics (dcore's MetricsRegistry) used to leave the
    // Prometheus scrape blind, surfaced live during Block 9 verification.
    try {
      const cm = require('../observability/cluster-metrics');
      cm.setElectionLeader(group, value > 0);
    } catch (_) { /* metrics module may be stubbed in tests */ }

    // Keep the dcore-side gauge wired too, so any cross-node aggregation
    // off `clusterAdapter.metrics` continues to work.
    const metrics = this.deps.clusterAdapter && this.deps.clusterAdapter.metrics;
    if (metrics && metrics.gauge) {
      metrics.gauge('lvs_singleton_leader', { group }).set(value);
    }
  }
}

module.exports = SingletonManager;
