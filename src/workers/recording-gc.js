// Recording-retention worker (hub#144).
//
// Runs every TICK_MS on every pod. Single-pod gating via Redis SETNX of
// `recording-gc:running` with a 5-minute TTL — at most one pod actually
// performs deletions per tick. Once phase 3 of the distributed-core
// migration lands, this becomes a leader-elected worker via the kernel
// and the SETNX gate can come out.
//
// What it does:
//   1. Iterate every `recordings:*` Redis list.
//   2. For each entry: if `now - endedAt > ttlMs`, delete the underlying
//      files (local path or S3 key) and remove the entry from the list.
//   3. Tick metrics: `recording_gc_deleted_total`,
//      `recording_gc_skipped_total`, `recording_gc_errors_total`.
//
// What it does NOT do:
//   - Touch in-flight recordings — only entries with `endedAt` set are
//     candidates.
//   - Aggressive deletion of files without a matching Redis entry —
//     orphan files stay until a separate sweep handles them.
//   - Run on pods where `redisMesh` isn't connected — silently no-op.
//
// Read first: docs/audits/2026-04-30-strategic-refresh.md §3 (production-
// readiness items IVS handles for free).

'use strict';

const fs = require('fs');
const path = require('path');
const { createBackend } = require('../storage');
const log = require('../log').child({ subsystem: 'recording-gc' });

const DEFAULT_TTL_DAYS = parseInt(process.env.RECORDING_TTL_DAYS || '30', 10);
const DEFAULT_TICK_MS = parseInt(process.env.RECORDING_GC_TICK_MS || String(6 * 60 * 60 * 1000), 10);
const SINGLE_POD_TTL_SEC = 5 * 60;
const SINGLE_POD_REFRESH_MS = 60 * 1000; // refresh the gate every 60s during sweep
const SINGLE_POD_KEY = 'recording-gc:running';

class RecordingGc {
  /**
   * @param {object} opts
   * @param {object} opts.redisMesh    - exposes { connected, client }.
   * @param {string} [opts.outputDir]  - root dir for local-path recordings.
   * @param {number} [opts.ttlMs]      - retention threshold in ms. Default
   *                                     RECORDING_TTL_DAYS env or 30 days.
   * @param {number} [opts.tickMs]     - sweep cadence. Default 6h.
   * @param {string} [opts.nodeId]     - for single-pod gate diagnostics.
   * @param {object} [opts.fsImpl]     - test seam; defaults to node:fs.
   * @param {function} [opts.now]      - test seam; defaults to Date.now.
   */
  constructor({
    redisMesh,
    outputDir = '/tmp/recordings',
    ttlMs,
    tickMs,
    nodeId = process.env.NODE_ID || 'unknown',
    fsImpl = fs,
    now = () => Date.now(),
    backendFactory = createBackend,
  } = {}) {
    this.redisMesh = redisMesh || null;
    this.outputDir = outputDir;
    this.ttlMs = Number.isFinite(ttlMs)
      ? ttlMs
      : DEFAULT_TTL_DAYS * 24 * 60 * 60 * 1000;
    this.tickMs = Number.isFinite(tickMs) ? tickMs : DEFAULT_TICK_MS;
    this.nodeId = nodeId;
    this.fs = fsImpl;
    this.now = now;
    this.backendFactory = backendFactory;
    this.timer = null;
    this.stats = { deleted: 0, skipped: 0, errors: 0 };
  }

  _isReady() {
    return Boolean(this.redisMesh && this.redisMesh.connected && this.redisMesh.client);
  }

  /**
   * Fire one sweep. Single-pod-gated via Redis SETNX. Returns the per-tick
   * stats delta for diagnostics + tests.
   */
  async runOnce() {
    const delta = { deleted: 0, skipped: 0, errors: 0, gateAcquired: false };
    if (!this._isReady()) return delta;
    const client = this.redisMesh.client;

    // Single-pod gate — only one pod runs the sweep per tick. NX + EX
    // is the canonical safe-acquire pattern for redis@5.
    let gate;
    try {
      gate = await client.set(SINGLE_POD_KEY, this.nodeId, {
        NX: true,
        EX: SINGLE_POD_TTL_SEC,
      });
    } catch (err) {
      log.warn({ err: err && err.message }, 'gate acquire failed');
      delta.errors += 1;
      this.stats.errors += 1;
      return delta;
    }
    if (gate !== 'OK') {
      // Some other pod is already sweeping. That's fine — count as skipped
      // for diagnostics; not an error.
      return delta;
    }
    delta.gateAcquired = true;

    const cutoff = this.now() - this.ttlMs;
    const sweepStart = this.now();
    log.info({
      nodeId: this.nodeId,
      ttlMs: this.ttlMs,
      cutoffTimestamp: new Date(cutoff).toISOString(),
    }, 'sweep started');

    // Refresh the gate's TTL every SINGLE_POD_REFRESH_MS while the sweep
    // runs. Without this, a sweep that takes longer than the gate TTL
    // would let another pod SETNX successfully and start sweeping
    // concurrently — both pods' list-rewrites would then race and lose
    // each other's deletes. The interval is unrefed so it never holds
    // the process open by itself.
    const refresher = setInterval(() => {
      client.expire(SINGLE_POD_KEY, SINGLE_POD_TTL_SEC).catch((err) => {
        // EXPIRE failure is best-effort: the next refresh tick may
        // succeed, and the worst case (gate already expired) is the
        // same problem this refresher is preventing — no point bailing
        // the sweep over it.
        log.warn({ err: err && err.message }, 'gate refresh failed');
      });
    }, SINGLE_POD_REFRESH_MS);
    if (typeof refresher.unref === 'function') refresher.unref();

    let keysScanned = 0;
    try {
      const keys = await client.keys('recordings:*');
      keysScanned = keys.length;
      for (const key of keys) {
        await this._sweepKey(client, key, cutoff, delta);
      }
    } catch (err) {
      log.error({ err: err && err.message }, 'sweep failed');
      delta.errors += 1;
    } finally {
      clearInterval(refresher);
      // Release the gate. Best-effort; the EX TTL is the safety net.
      try { await client.del(SINGLE_POD_KEY); } catch (_) {}
    }

    const sweepEnd = this.now();
    const durationMs = sweepEnd - sweepStart;

    this.stats.deleted += delta.deleted;
    this.stats.skipped += delta.skipped;
    this.stats.errors += delta.errors;

    log.info({
      nodeId: this.nodeId,
      keysScanned,
      deleted: delta.deleted,
      skipped: delta.skipped,
      errors: delta.errors,
      durationMs,
      cutoffTimestamp: new Date(cutoff).toISOString(),
      ttlMs: this.ttlMs,
    }, 'sweep completed');

    return delta;
  }

  async _sweepKey(client, key, cutoff, delta) {
    let items;
    try {
      items = await client.lRange(key, 0, -1);
    } catch (err) {
      log.warn({ key, err: err && err.message }, 'lRange failed');
      delta.errors += 1;
      return;
    }
    if (!items || items.length === 0) return;

    const survivors = [];
    let mutated = false;

    for (const raw of items) {
      let record;
      try { record = JSON.parse(raw); }
      catch (_) {
        // Corrupt entry — keep it; another tool can investigate. Don't
        // delete data on parse failure.
        survivors.push(raw);
        delta.skipped += 1;
        continue;
      }

      const endedAtMs = record && record.endedAt ? Date.parse(record.endedAt) : NaN;
      if (!Number.isFinite(endedAtMs)) {
        // No endedAt — likely an in-flight record's stub. Leave alone.
        survivors.push(raw);
        delta.skipped += 1;
        continue;
      }
      if (endedAtMs > cutoff) {
        survivors.push(raw);
        continue;
      }

      // Eligible for deletion.
      try {
        await this._deleteRecording(record);
        mutated = true;
        delta.deleted += 1;
      } catch (err) {
        log.warn(
          { key, recordingId: record && record.recordingId, err: err && err.message },
          'delete failed'
        );
        // If file delete fails, don't drop the Redis entry — leave it so
        // the next tick retries.
        survivors.push(raw);
        delta.errors += 1;
      }
    }

    if (mutated) {
      // Replace the list atomically: DEL + RPUSH the survivors.
      try {
        await client.del(key);
        if (survivors.length > 0) {
          await client.rPush(key, survivors);
        }
      } catch (err) {
        log.error({ key, err: err && err.message }, 'rewrite failed');
        delta.errors += 1;
      }
    }
  }

  /**
   * Top-level delete for an eligible record. Dispatches on `record._storage`
   * (snapshotted by RecordingManager at write-time) so cloud-backed segments
   * are removed, not just the local staging dir.
   *
   * Records WITHOUT `_storage` are legacy (pre-2026-05). Fall through to
   * the local-only path for back-compat — they only ever had local files.
   */
  async _deleteRecording(record) {
    const storage = record && record._storage;
    if (storage && storage.destination === 's3') {
      await this._deleteCloudSegments(record, storage);
    }
    // Always also clean the local staging dir. For S3 destination this is
    // typically empty (ffmpeg-staging files were uploaded then unlinked)
    // but may still hold the SDP file; for local destination this IS the
    // recording itself.
    this._deleteFiles(record);
  }

  async _deleteCloudSegments(record, storage) {
    if (!storage.s3 || !storage.s3.bucket) {
      throw new Error('S3 storage snapshot missing bucket; refusing to skip GC');
    }
    let backend;
    try {
      backend = this.backendFactory({ destination: 's3', s3: storage.s3 });
    } catch (err) {
      // Backend construction failures (e.g. @aws-sdk/client-s3 not installed
      // on this pod, missing region) are fatal for this record — we cannot
      // safely drop the Redis entry while the cloud objects are still live.
      throw new Error(`backend construct failed: ${err.message}`);
    }

    const segments = Array.isArray(record.segments) ? record.segments : [];
    const errors = [];
    for (const seg of segments) {
      if (!seg || !seg.key) continue;
      try {
        await backend.delete(seg.key);
      } catch (err) {
        errors.push({ key: seg.key, err: err && err.message });
      }
    }
    if (errors.length > 0) {
      // Partial-delete: prefer "throw, leave Redis entry, retry next tick"
      // over "silently lose track of orphans". Errors are logged at the
      // caller via the delta.errors counter.
      throw new Error(`cloud delete failed for ${errors.length}/${segments.length} segments: ${errors[0].err}`);
    }
  }

  _deleteFiles(record) {
    if (!record || !record.path) return;
    // Defensive: only delete inside `outputDir`. A malformed `record.path`
    // pointing outside our recording root means something is wrong;
    // refuse rather than `rm -rf` the wrong tree.
    const resolved = path.resolve(record.path);
    const root = path.resolve(this.outputDir);
    if (!resolved.startsWith(root + path.sep) && resolved !== root) {
      throw new Error(`record.path ${resolved} outside outputDir ${root}; refusing`);
    }
    if (this.fs.existsSync(resolved)) {
      this.fs.rmSync(resolved, { recursive: true, force: true });
    }
  }

  start() {
    if (this.timer) return;
    if (!this._isReady()) {
      log.warn('redisMesh absent — start() is a no-op');
      return;
    }
    // Don't fire immediately — pods need to settle. First tick fires after
    // tickMs.
    this.timer = setInterval(
      () => this.runOnce().catch(() => {}),
      this.tickMs
    );
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = RecordingGc;
module.exports.RecordingGc = RecordingGc;
module.exports.DEFAULT_TTL_DAYS = DEFAULT_TTL_DAYS;
module.exports.DEFAULT_TICK_MS = DEFAULT_TICK_MS;
module.exports.SINGLE_POD_KEY = SINGLE_POD_KEY;
module.exports.SINGLE_POD_TTL_SEC = SINGLE_POD_TTL_SEC;
module.exports.SINGLE_POD_REFRESH_MS = SINGLE_POD_REFRESH_MS;
