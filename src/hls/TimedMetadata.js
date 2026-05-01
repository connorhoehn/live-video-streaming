// Timed-metadata queue for HLS streams.
//
// Backs `POST /api/channels/:arn/timed-metadata`. Each call appends one
// payload to the per-channel queue; the playlist handler drains the queue
// and renders pending entries as `#EXT-X-DATERANGE` lines on the next
// playlist serve.
//
// Why DATERANGE (not in-band ID3) as the v1 implementation:
//   - DATERANGE is part of the HLS spec (RFC 8216 §4.4.5.1) and is
//     player-supported broadly; no ffmpeg pipeline surgery required.
//   - Real-time in-band ID3 injection means manipulating the TS stream
//     between ffmpeg and the on-disk segment write — that's another
//     bounded task on its own.
//
// Consumer-side note: AWS IVS Player fires `TEXT_METADATA_CUE` only on
// in-band ID3 frames, NOT on DATERANGE tags. Apps that bind to it (e.g.
// videonowandlater's AdOverlay.tsx) will need a client-side path that
// reads DATERANGE — either via hls.js' frag-changed events or via the
// `@local-ivs/player` shim once that lands. Tracked separately.
//
// Reads first: docs/audits/2026-04-30-strategic-refresh.md §5.

'use strict';

const crypto = require('crypto');

const DEFAULT_RETENTION_MS = 60_000;

/**
 * Per-channel-arn queue of timed-metadata entries. Entries live in memory
 * (not Redis) — they are short-lived broadcasts, not durable state. Pod
 * restart loses any unsent entries; that's acceptable for a "fire when
 * ad slot opens" use case.
 */
class TimedMetadataQueue {
  constructor({ retentionMs = DEFAULT_RETENTION_MS } = {}) {
    this.retentionMs = retentionMs;
    this._byArn = new Map(); // arn -> Array<entry>
  }

  /**
   * Queue a metadata payload for the given channel arn.
   *
   * @param {string} arn
   * @param {object} input
   * @param {string} input.payload   - free-form string the consumer will see.
   * @param {string|number} [input.when='now']  - 'now', ISO8601 string,
   *                                              or epoch-ms number.
   * @param {string} [input.id]      - explicit id; auto-generated otherwise.
   * @returns {object}  the stored entry.
   */
  enqueue(arn, input) {
    if (!arn) throw new TypeError('TimedMetadataQueue.enqueue: arn required');
    const entry = normalizeEntry(input);
    const list = this._byArn.get(arn) || [];
    list.push(entry);
    this._byArn.set(arn, list);
    return entry;
  }

  /**
   * Return every entry for `arn` whose `startMs` falls in
   * `(now - retentionMs, now + retentionMs)` — i.e., what should appear
   * in the playlist served *right now*.
   *
   * The queue is drained lazily — entries that fall out of the retention
   * window on subsequent calls are pruned. This matches HLS player
   * behavior: clients only act on DATERANGE tags they see at fetch time.
   */
  active(arn, now = Date.now()) {
    const list = this._byArn.get(arn);
    if (!list || list.length === 0) return [];
    const fresh = [];
    const out = [];
    for (const e of list) {
      if (now - e.startMs > this.retentionMs) continue; // prune stale
      fresh.push(e);
      // Window: include entries scheduled within ±retentionMs of now.
      // Future entries (when=ISO in the future) are kept; the playlist
      // can reference them in advance via DATERANGE so HLS players
      // armed with #EXT-X-DATERANGE handlers see them ahead of time.
      if (Math.abs(e.startMs - now) <= this.retentionMs) {
        out.push(e);
      }
    }
    if (fresh.length !== list.length) this._byArn.set(arn, fresh);
    return out;
  }

  /**
   * Drain entries that should be ATTACHED to a segment that's just been
   * written. Different from `active()` in two ways: (a) it removes the
   * returned entries from the queue so the segment-injector and the
   * playlist-DATERANGE-injector don't both serve the same payload, and
   * (b) it only returns entries within the [now-retentionMs, now] window
   * (no future-scheduling — segments are written for "now").
   */
  drainForSegment(arn, now = Date.now()) {
    const list = this._byArn.get(arn);
    if (!list || list.length === 0) return [];
    const survivors = [];
    const out = [];
    for (const e of list) {
      if (now - e.startMs > this.retentionMs) continue; // prune stale
      if (e.startMs <= now) {
        out.push(e);
      } else {
        survivors.push(e);
      }
    }
    this._byArn.set(arn, survivors);
    return out;
  }

  clear(arn) {
    if (arn) this._byArn.delete(arn);
    else this._byArn.clear();
  }
}

function normalizeEntry(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('timed-metadata: input object required');
  }
  const payload = String(input.payload != null ? input.payload : '');
  if (!payload) throw new TypeError('timed-metadata: payload required');
  const startMs = parseWhen(input.when);
  const id = input.id ? String(input.id) : crypto.randomBytes(6).toString('hex');
  return { id, payload, startMs };
}

function parseWhen(when) {
  if (when == null || when === 'now') return Date.now();
  if (typeof when === 'number' && Number.isFinite(when)) return when;
  if (typeof when === 'string') {
    const t = Date.parse(when);
    if (!Number.isNaN(t)) return t;
  }
  throw new TypeError(`timed-metadata: invalid 'when' value: ${when}`);
}

/**
 * Render an array of entries as one or more `#EXT-X-DATERANGE` lines.
 * IVS-style payload goes into the X-COM-LIVE-VIDEO-PAYLOAD attribute —
 * keeps a single recognizable namespace consumers can parse.
 *
 * @param {Array<{id, payload, startMs}>} entries
 * @returns {string}  newline-terminated block, or '' for empty input.
 */
function renderDaterange(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const lines = [];
  for (const e of entries) {
    const date = new Date(e.startMs).toISOString();
    // Quote-escape payload — DATERANGE values must be quoted strings.
    const safe = String(e.payload).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    lines.push(
      `#EXT-X-DATERANGE:ID="${e.id}",START-DATE="${date}",X-COM-LIVE-VIDEO-PAYLOAD="${safe}"`
    );
  }
  return lines.join('\n') + '\n';
}

/**
 * Inject a DATERANGE block into a playlist text just before the first
 * #EXTINF segment line. Mutating the playlist in-place would conflict
 * with the ffmpeg writer; we apply the injection at *serve time* in the
 * playlist handler instead.
 */
function injectDateranges(playlistText, entries) {
  if (!entries || entries.length === 0) return playlistText;
  const block = renderDaterange(entries);
  // Insert before the first #EXTINF (HLS spec allows DATERANGE anywhere
  // in a Media Playlist; placing it adjacent to segments keeps the
  // tag visible to players that scan top-down for segment boundaries).
  const idx = playlistText.indexOf('\n#EXTINF');
  if (idx === -1) return playlistText.trimEnd() + '\n' + block;
  return playlistText.slice(0, idx + 1) + block + playlistText.slice(idx + 1);
}

module.exports = {
  TimedMetadataQueue,
  renderDaterange,
  injectDateranges,
  DEFAULT_RETENTION_MS,
};
