// Recording-retention worker (hub#144, hub#1251).
//
// Runs every TICK_MS on the pod elected as `recording-gc` leader. Leader
// election is performed by SingletonManager via dcore ClusterLeaderElection
// (15s lease + 5s renew) — this worker no longer maintains its own SETNX
// gate. See hub#1251 for the removal of the redundant `recording-gc:running`
// gate, which created a deposition race window where the old gate was held
// while a new leader was already running.
//
// What it does:
//   1. SCAN every `recordings:*` Redis key (cursor-based, COUNT=100 hint —
//      no blocking O(all-keys) KEYS).
//   2. For each entry: if `now - endedAt` exceeds its retention (the
//      record's own `retentionDays` when positive, else ttlMs), delete the underlying
//      objects (the recording's whole key directory in storage, plus every
//      key the record references) and its local directory, then LREM that
//      exact entry from the list. Entries are removed one by one so a record
//      persisted while the sweep runs is never dropped.
//   3. Tick metrics: `recording_gc_deleted_total`,
//      `recording_gc_skipped_total`, `recording_gc_errors_total`.
//
// Resumable sweeps: the cursor + cutoff are persisted to Redis under
// `recording-gc:checkpoint` (TTL = 2 × tickMs) after each batch. If the
// leader is deposed mid-sweep (pod restart, lease lost), the next elected
// leader picks up from the saved cursor on its first runOnce(), so a 10k-
// recording sweep that exceeds the tick cadence doesn't restart from key 0
// after every rolling-restart. Once SCAN returns cursor='0' the checkpoint
// is cleared.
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

// Same mapping as RecordingManager's arnSafe(): the channel component of
// leg, composed, thumbnail and transcript keys.
function arnSafe(arn) {
  return String(arn).replace(/[^a-zA-Z0-9._-]/g, '_');
}

function stripSlashes(s) {
  return String(s || '').replace(/^\/+|\/+$/g, '');
}

// A recording id that can anchor a prefix delete: non-empty, one path
// segment, not '.'/'..'. Anything else gets exact-key deletes only.
function isPrefixSafeId(id) {
  return typeof id === 'string' && id.length > 0 && id !== '.' && id !== '..' && !/[\\/]/.test(id);
}

// Every storage key a record references. Per-peer recordings keep
// segments[] empty; their media is in tracks[], composedSegment and
// thumbnailKey.
function referencedKeys(record) {
  const keys = new Set();
  const add = (k) => { if (typeof k === 'string' && stripSlashes(k)) keys.add(stripSlashes(k)); };
  for (const seg of (Array.isArray(record.segments) ? record.segments : [])) add(seg && seg.key);
  for (const t of (Array.isArray(record.tracks) ? record.tracks : [])) add(t && t.key);
  if (record.composedSegment) add(record.composedSegment.key);
  add(record.thumbnailKey);
  return [...keys];
}

const DAY_MS = 24 * 60 * 60 * 1000;

// The cutoff for one record. RecordingManager stamps `retentionDays` from the
// recording's resolved profile at finalize (so a later profile change does
// not move old recordings). A positive value sets this record's own TTL,
// anchored to the same sweep instant as the global cutoff (cutoff + ttlMs).
// No value, 0 or anything else keeps the global TTL: the profile registry
// does not define 0 (only the `none` profile carries it), and a channel with
// profile `none` — the stored default for channels without a profile —
// still records today, so neither "delete at once" nor "keep forever" is a
// safe reading.
function recordCutoff(record, cutoff, ttlMs) {
  const days = record && record.retentionDays;
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) return cutoff;
  return cutoff + ttlMs - days * DAY_MS;
}

const DEFAULT_TTL_DAYS = parseInt(process.env.RECORDING_TTL_DAYS || '30', 10);
const DEFAULT_TICK_MS = parseInt(process.env.RECORDING_GC_TICK_MS || String(6 * 60 * 60 * 1000), 10);
const CHECKPOINT_KEY = 'recording-gc:checkpoint';
const SCAN_COUNT = 100;
const SCAN_PATTERN = 'recordings:*';

class RecordingGc {
  /**
   * @param {object} opts
   * @param {object} opts.redisMesh    - exposes { connected, client }.
   * @param {string} [opts.outputDir]  - root dir for local-path recordings.
   * @param {number} [opts.ttlMs]      - retention threshold in ms. Default
   *                                     RECORDING_TTL_DAYS env or 30 days.
   * @param {number} [opts.tickMs]     - sweep cadence. Default 6h.
   * @param {string} [opts.nodeId]     - diagnostics tag for log lines.
   * @param {object} [opts.fsImpl]     - test seam; defaults to node:fs.
   * @param {function} [opts.now]      - test seam; defaults to Date.now.
   */
  constructor({
    redisMesh,
    outputDir = process.env.RECORDING_DIR || '/tmp/recordings',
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
    this._aborted = false;
    this.stats = { deleted: 0, skipped: 0, errors: 0 };
  }

  _isReady() {
    return Boolean(this.redisMesh && this.redisMesh.connected && this.redisMesh.client);
  }

  /**
   * Read the persisted checkpoint, if any. A checkpoint older than 2× tickMs
   * is treated as stale (no longer reflects the right cutoff window) and
   * discarded so the next sweep starts fresh.
   */
  async _loadCheckpoint(client) {
    let raw;
    try {
      raw = await client.get(CHECKPOINT_KEY);
    } catch (err) {
      log.warn({ err: err && err.message }, 'checkpoint read failed');
      return null;
    }
    if (!raw) return null;
    let cp;
    try { cp = JSON.parse(raw); }
    catch (_) {
      log.warn({ raw }, 'checkpoint corrupt; discarding');
      return null;
    }
    if (!cp || typeof cp.cursor !== 'string' || !Number.isFinite(cp.cutoff)) {
      return null;
    }
    const age = this.now() - (cp.startedAt || 0);
    if (age > 2 * this.tickMs) {
      log.info({ ageMs: age, tickMs: this.tickMs }, 'checkpoint stale; discarding');
      return null;
    }
    return cp;
  }

  async _saveCheckpoint(client, cp) {
    const ttlSec = Math.max(60, Math.floor((2 * this.tickMs) / 1000));
    try {
      await client.set(CHECKPOINT_KEY, JSON.stringify(cp), { EX: ttlSec });
    } catch (err) {
      // Checkpoint loss is recoverable (next sweep restarts from 0). Don't
      // bail the sweep over a persistence hiccup — but do log it so the
      // operator sees the sweep is no longer resumable on this run.
      log.warn({ err: err && err.message }, 'checkpoint write failed');
    }
  }

  async _clearCheckpoint(client) {
    try { await client.del(CHECKPOINT_KEY); } catch (_) {}
  }

  /**
   * Call SCAN with the given cursor. Supports node-redis v5
   * (`scan(cursor, { MATCH, COUNT })` → `{ cursor, keys }`) and an
   * ioredis-style fallback (`scan(cursor, 'MATCH', pat, 'COUNT', n)` →
   * `[cursor, keys]`).
   */
  async _scan(client, cursor) {
    if (typeof client.scan !== 'function') {
      throw new Error('redis client missing SCAN support');
    }
    let reply;
    try {
      reply = await client.scan(cursor, { MATCH: SCAN_PATTERN, COUNT: SCAN_COUNT });
    } catch (err) {
      // Try positional-args form (ioredis-compat shim) before giving up.
      try {
        reply = await client.scan(cursor, 'MATCH', SCAN_PATTERN, 'COUNT', SCAN_COUNT);
      } catch (_) {
        throw err;
      }
    }
    if (Array.isArray(reply)) {
      return { cursor: String(reply[0]), keys: reply[1] || [] };
    }
    return { cursor: String(reply.cursor), keys: reply.keys || [] };
  }

  /**
   * Fire one sweep. Returns the per-tick stats delta for diagnostics + tests.
   *
   * Delta shape:
   *   { deleted, skipped, errors, scanned, resumed, completed }
   *
   * - `resumed`  true when this run picked up an existing checkpoint
   * - `completed` true when SCAN returned cursor='0' (full sweep finished)
   * - `scanned`  number of keys SCAN surfaced this run
   */
  async runOnce() {
    const delta = { deleted: 0, skipped: 0, errors: 0, scanned: 0, resumed: false, completed: false };
    if (!this._isReady()) return delta;
    const client = this.redisMesh.client;

    // Reset the abort flag each runOnce — `stop()` sets it to signal in-
    // flight sweeps to wind down between batches. Without this reset, a
    // restart after a previous deposition would abort immediately.
    this._aborted = false;

    let cursor = '0';
    let cutoff = this.now() - this.ttlMs;
    let startedAt = this.now();

    const cp = await this._loadCheckpoint(client);
    if (cp) {
      cursor = cp.cursor;
      cutoff = cp.cutoff;
      startedAt = cp.startedAt;
      delta.resumed = true;
      log.info({
        nodeId: this.nodeId,
        cursor,
        cutoffTimestamp: new Date(cutoff).toISOString(),
        checkpointAgeMs: this.now() - startedAt,
      }, 'sweep resumed from checkpoint');
    } else {
      log.info({
        nodeId: this.nodeId,
        ttlMs: this.ttlMs,
        cutoffTimestamp: new Date(cutoff).toISOString(),
      }, 'sweep started');
    }

    const sweepStart = this.now();

    try {
      // SCAN loop: bounded by checking for abort between batches. Cursor
      // semantics — '0' means "no more"; any other value is opaque and
      // must be passed back verbatim to the next SCAN call.
      //
      // Mid-batch aborts persist the cursor that produced THIS batch (so
      // the next leader re-fetches and re-processes it). End-of-batch
      // aborts persist the next cursor. _sweepKey is idempotent for keys
      // whose lists were already drained, so re-processing is safe.
      do {
        const cursorBeforeScan = cursor;
        const { cursor: nextCursor, keys } = await this._scan(client, cursor);
        delta.scanned += keys.length;

        let abortedMidBatch = false;
        for (const key of keys) {
          if (this._aborted) { abortedMidBatch = true; break; }
          await this._sweepKey(client, key, cutoff, delta);
        }

        if (abortedMidBatch) {
          await this._saveCheckpoint(client, { cursor: cursorBeforeScan, cutoff, startedAt });
          log.info({ nodeId: this.nodeId, cursor: cursorBeforeScan }, 'sweep aborted mid-batch; checkpoint persisted');
          break;
        }

        cursor = nextCursor;

        if (cursor !== '0') {
          // Persist progress after every batch so a deposition between
          // batches doesn't replay the keys we just processed.
          await this._saveCheckpoint(client, { cursor, cutoff, startedAt });
        }

        if (this._aborted) {
          log.info({ nodeId: this.nodeId, cursor }, 'sweep aborted at batch boundary; checkpoint persisted');
          break;
        }
      } while (cursor !== '0');

      if (cursor === '0' && !this._aborted) {
        delta.completed = true;
        await this._clearCheckpoint(client);
      }
    } catch (err) {
      log.error({ err: err && err.message }, 'sweep failed');
      delta.errors += 1;
      // Leave the checkpoint as-is so the next tick resumes from the last
      // persisted cursor rather than restarting from 0.
    }

    const sweepEnd = this.now();
    const durationMs = sweepEnd - sweepStart;

    this.stats.deleted += delta.deleted;
    this.stats.skipped += delta.skipped;
    this.stats.errors += delta.errors;

    log.info({
      nodeId: this.nodeId,
      scanned: delta.scanned,
      deleted: delta.deleted,
      skipped: delta.skipped,
      errors: delta.errors,
      resumed: delta.resumed,
      completed: delta.completed,
      durationMs,
      cutoffTimestamp: new Date(cutoff).toISOString(),
      ttlMs: this.ttlMs,
    }, delta.completed ? 'sweep completed' : 'sweep paused');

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
    const arnFromKey = key.startsWith('recordings:') ? key.slice('recordings:'.length) : null;

    for (const raw of items) {
      let record;
      try { record = JSON.parse(raw); }
      catch (_) {
        // Corrupt entry — keep it; another tool can investigate. Don't
        // delete data on parse failure.
        delta.skipped += 1;
        continue;
      }

      const endedAtMs = record && record.endedAt ? Date.parse(record.endedAt) : NaN;
      if (!Number.isFinite(endedAtMs)) {
        // No endedAt — likely an in-flight record's stub. Leave alone.
        delta.skipped += 1;
        continue;
      }
      if (endedAtMs > recordCutoff(record, cutoff, this.ttlMs)) continue;

      // Eligible for deletion.
      try {
        await this._deleteRecording(record, arnFromKey);
      } catch (err) {
        log.warn(
          { key, recordingId: record && record.recordingId, err: err && err.message },
          'delete failed'
        );
        // If file delete fails, don't drop the Redis entry — leave it so
        // the next tick retries.
        delta.errors += 1;
        continue;
      }
      // Remove exactly the string we read. Other writers only append
      // (persist) or LSET (compose/integrity/upload patches) while we were
      // deleting; LREM leaves their entries alone. An entry LSET since our
      // lRange no longer matches and stays — the next sweep finds it still
      // expired, re-runs the (idempotent) delete and removes it then.
      try {
        const removed = await client.lRem(key, 1, raw);
        if (!removed) {
          log.info({ key, recordingId: record.recordingId },
            'index entry changed during sweep; removing on the next sweep');
        }
        delta.deleted += 1;
      } catch (err) {
        log.error({ key, recordingId: record.recordingId, err: err && err.message }, 'index entry removal failed');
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
  async _deleteRecording(record, arnFromKey = null) {
    const storage = record && record._storage;
    if (storage && storage.destination === 's3') {
      await this._deleteCloudObjects(record, storage, arnFromKey);
    }
    // Then the local recording directory. For a local destination this IS
    // the recording. For S3 it holds whatever this pod has not released
    // yet (RecordingManager deletes verified uploads, the per-pod janitor
    // the rest) plus record.json — and only on the pod that recorded it;
    // this worker runs on the GC leader, so on any other pod the path
    // simply does not exist here.
    this._deleteFiles(record);
  }

  /**
   * Delete everything in object storage that belongs to the recording.
   *
   * Keys as written (relative to the backend's own s3.prefix):
   *   legs, composed, thumbnail:  <arnSafe>/<recordingId>/<file>
   *   transcript (worker):        <arnSafe>/<recordingId>/transcript.json
   *   segments:                   <s3.prefix or arnSafe>/<recordingId>/<file>
   * With a channel s3.prefix the segment keys repeat the prefix (the backend
   * prepends it again) and lack the channel component, so they live in a
   * different directory from the legs. Both directories are deleted.
   *
   * When the backend can delete by prefix, each directory that ends at the
   * recording id is removed whole; otherwise every referenced key plus the
   * fixed per-peer names is deleted one by one.
   */
  async _deleteCloudObjects(record, storage, arnFromKey) {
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

    const recordingId = record.recordingId;
    const arn = record.arn || arnFromKey;
    const keys = referencedKeys(record);
    const prefixes = new Set();
    if (isPrefixSafeId(recordingId)) {
      if (arn) prefixes.add(`${arnSafe(arn)}/${recordingId}`);
      for (const k of keys) {
        const dir = path.posix.dirname(k);
        if (dir !== '.' && path.posix.basename(dir) === recordingId) prefixes.add(dir);
      }
    }

    const errors = [];
    let exactKeys = keys;
    if (typeof backend.deletePrefix === 'function' && prefixes.size > 0) {
      for (const prefix of prefixes) {
        try {
          await backend.deletePrefix(prefix, { recordingId });
        } catch (err) {
          errors.push({ key: `${prefix}/`, err: err && err.message });
        }
      }
      exactKeys = keys.filter((k) => ![...prefixes].some((p) => k.startsWith(`${p}/`)));
    } else if (arn && isPrefixSafeId(recordingId) && Array.isArray(record.tracks) && record.tracks.length > 0) {
      // Written by the compose job and the transcription worker under fixed
      // names; deleting a key that was never written is a no-op.
      const dir = `${arnSafe(arn)}/${recordingId}`;
      exactKeys = [...new Set([...keys, `${dir}/composed.mp4`, `${dir}/transcript.json`])];
    }

    for (const key of exactKeys) {
      try {
        await backend.delete(key);
      } catch (err) {
        errors.push({ key, err: err && err.message });
      }
    }
    if (errors.length > 0) {
      // Partial-delete: prefer "throw, leave Redis entry, retry next tick"
      // over "silently lose track of orphans". Errors are logged at the
      // caller via the delta.errors counter.
      throw new Error(`cloud delete failed for ${errors.length} key(s)/prefix(es): ${errors[0].err}`);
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
    this._aborted = false;
    // Don't fire immediately — pods need to settle. First tick fires after
    // tickMs.
    this.timer = setInterval(
      () => this.runOnce().catch(() => {}),
      this.tickMs
    );
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  async stop() {
    // Signal any in-flight runOnce() to wind down at the next batch
    // boundary, persisting the current cursor so the next leader resumes.
    this._aborted = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = RecordingGc;
module.exports.RecordingGc = RecordingGc;
// @private — DEFAULT_TTL_DAYS, DEFAULT_TICK_MS, CHECKPOINT_KEY, SCAN_COUNT,
// SCAN_PATTERN are internal implementation details. Operator knobs are
// RECORDING_TTL_DAYS and RECORDING_GC_TICK_MS env vars.
