// Timed-metadata queue for HLS streams (AWS IVS PutMetadata).
//
// Backs `POST /api/channels/:arn/timed-metadata`. Each call appends one
// payload to the per-channel queue. The playlist route
// (src/api/channels/hls.js) calls `active()` and `injectDateranges()` on
// every serve of the live media playlist, so each entry is rendered as one
// `#EXT-X-DATERANGE` tag for as long as its START-DATE lies inside the
// playlist's sliding window, and disappears with the segment it belongs to.
//
// Wire format of one entry:
//
//   #EXT-X-DATERANGE:ID="<id>",START-DATE="<ISO8601>",X-COM-LIVE-VIDEO-PAYLOAD="<percent-encoded UTF-8>"
//
//   - The payload is percent-encoded with encodeURIComponent: an HLS
//     quoted-string may not contain a double quote, CR or LF and has no
//     escape mechanism (RFC 8216 §4.2), and JSON payloads contain quotes.
//     Consumers read the attribute and call decodeURIComponent(). Plain
//     ASCII words are unchanged by the encoding.
//   - START-DATE is the wall-clock time of the POST (or `when`). ffmpeg's
//     `program_date_time` flag stamps every segment with
//     `#EXT-X-PROGRAM-DATE-TIME` from the same wall clock, which is how a
//     player maps START-DATE onto the media timeline. A playlist without
//     PROGRAM-DATE-TIME gets no DATERANGE (RFC 8216 §4.4.5.1 makes that
//     combination invalid, and players could not place the tag anyway).
//
// In-band ID3 (HLS_INBAND_METADATA_ENABLED, src/hls/Id3SegmentInjector.js)
// is the alternative delivery: it consumes entries with drainForSegment()
// and the playlist route then skips DATERANGE. It is off by default.
//
// Entries live in process memory on the pod that runs the channel's HLS
// muxer. They are short-lived broadcasts, not durable state.

'use strict';

const crypto = require('crypto');

const DEFAULT_RETENTION_MS = 60_000;
// AWS IVS PutMetadata quotas: 1 KB payload, 5 requests per second per channel.
const MAX_PAYLOAD_BYTES = 1024;
const DEFAULT_MAX_PER_SECOND = 5;
// 5/s for the whole retention window.
const DEFAULT_MAX_ENTRIES_PER_CHANNEL = 300;
// Rendered inside a quoted-string, so restricted to characters that need no
// escaping; also keeps two posts from colliding by accident.
const ENTRY_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

function inputError(message, status = 400, code = 'INVALID_INPUT') {
  const err = new TypeError(message);
  err.status = status;
  err.code = code;
  return err;
}

function stateError(message, status, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * Per-channel-arn queue of timed-metadata entries.
 */
class TimedMetadataQueue {
  constructor({
    retentionMs = DEFAULT_RETENTION_MS,
    maxPayloadBytes = MAX_PAYLOAD_BYTES,
    maxPerSecond = DEFAULT_MAX_PER_SECOND,
    maxEntriesPerChannel = DEFAULT_MAX_ENTRIES_PER_CHANNEL,
  } = {}) {
    this.retentionMs = retentionMs;
    this.maxPayloadBytes = maxPayloadBytes;
    this.maxPerSecond = maxPerSecond;
    this.maxEntriesPerChannel = maxEntriesPerChannel;
    this._byArn = new Map(); // arn -> Array<entry>
    this._recent = new Map(); // arn -> enqueue timestamps within the last second
    this._lastSweep = 0;
  }

  /**
   * Queue a metadata payload for the given channel arn.
   *
   * @param {string} arn
   * @param {object} input
   * @param {string} input.payload   - what the viewer receives; at most
   *                                   `maxPayloadBytes` UTF-8 bytes. Numbers
   *                                   and booleans are stringified, objects
   *                                   JSON-encoded.
   * @param {string|number} [input.when='now']  - 'now', ISO8601 string,
   *                                              or epoch-ms number.
   * @param {string} [input.id]      - explicit id ([A-Za-z0-9._:-], ≤64);
   *                                   auto-generated otherwise.
   * @param {number} [now=Date.now()]
   * @returns {object}  the stored entry { id, payload, startMs }.
   * @throws  TypeError (status 400, or 413 for an oversized payload) for bad
   *          input; Error with status 409 (duplicate id) or 429 (rate or
   *          queue limit) otherwise. `err.status` and `err.code` are set.
   */
  enqueue(arn, input, now = Date.now()) {
    if (!arn) throw new TypeError('TimedMetadataQueue.enqueue: arn required');
    const entry = normalizeEntry(input, this.maxPayloadBytes, now);
    this._sweep(now);
    const list = this._prune(arn, now);

    if (list.some((e) => e.id === entry.id)) {
      throw stateError(`timed-metadata: id ${entry.id} is already queued for this channel`, 409, 'DUPLICATE_ID');
    }
    const recent = (this._recent.get(arn) || []).filter((t) => now - t < 1000);
    if (recent.length >= this.maxPerSecond) {
      this._recent.set(arn, recent);
      throw stateError(`timed-metadata: at most ${this.maxPerSecond} requests per second per channel`, 429, 'RATE_LIMITED');
    }
    if (list.length >= this.maxEntriesPerChannel) {
      throw stateError(`timed-metadata: ${this.maxEntriesPerChannel} entries already pending for this channel`, 429, 'QUEUE_FULL');
    }
    recent.push(now);
    this._recent.set(arn, recent);
    list.push(entry);
    this._byArn.set(arn, list);
    return entry;
  }

  /**
   * Every entry for `arn` whose `startMs` falls in
   * `[now - retentionMs, now + retentionMs]`, i.e. candidates for the
   * playlist served right now. Entries older than the retention window are
   * pruned. `injectDateranges()` narrows the result to the playlist's own
   * window.
   */
  active(arn, now = Date.now()) {
    const list = this._prune(arn, now);
    return list.filter((e) => Math.abs(e.startMs - now) <= this.retentionMs);
  }

  /**
   * Drain entries that should be attached to a segment that has just been
   * written (in-band ID3). Removes the returned entries from the queue so
   * the segment injector and the playlist DATERANGE path never both serve
   * the same payload, and only returns entries due by `now`.
   */
  drainForSegment(arn, now = Date.now()) {
    const list = this._prune(arn, now);
    const out = list.filter((e) => e.startMs <= now);
    const survivors = list.filter((e) => e.startMs > now);
    if (survivors.length) this._byArn.set(arn, survivors);
    else this._byArn.delete(arn);
    return out;
  }

  clear(arn) {
    if (arn) {
      this._byArn.delete(arn);
      this._recent.delete(arn);
    } else {
      this._byArn.clear();
      this._recent.clear();
    }
  }

  // Drop entries past retention; returns the (possibly new) live list.
  _prune(arn, now) {
    const list = this._byArn.get(arn);
    if (!list || list.length === 0) {
      this._byArn.delete(arn);
      return [];
    }
    const fresh = list.filter((e) => now - e.startMs <= this.retentionMs);
    if (fresh.length === 0) this._byArn.delete(arn);
    else if (fresh.length !== list.length) this._byArn.set(arn, fresh);
    return fresh;
  }

  // Channels nobody fetches a playlist for any more are only pruned on
  // access; sweep every channel at most once per retention period so their
  // entries do not stay in memory for the life of the process.
  _sweep(now) {
    if (now - this._lastSweep < this.retentionMs) return;
    this._lastSweep = now;
    for (const arn of [...this._byArn.keys()]) this._prune(arn, now);
    for (const [arn, ts] of [...this._recent]) {
      if (!ts.some((t) => now - t < 1000)) this._recent.delete(arn);
    }
  }
}

function normalizeEntry(input, maxPayloadBytes = MAX_PAYLOAD_BYTES, now = Date.now()) {
  if (!input || typeof input !== 'object') {
    throw inputError('timed-metadata: input object required');
  }
  let payload = input.payload;
  if (payload == null) payload = '';
  else if (typeof payload === 'object') payload = JSON.stringify(payload);
  else payload = String(payload);
  if (!payload) throw inputError('timed-metadata: payload required');
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes > maxPayloadBytes) {
    throw inputError(`timed-metadata: payload is ${bytes} bytes; the limit is ${maxPayloadBytes}`, 413, 'PAYLOAD_TOO_LARGE');
  }
  const startMs = parseWhen(input.when, now);
  let id;
  if (input.id != null && input.id !== '') {
    id = String(input.id);
    if (!ENTRY_ID_RE.test(id)) {
      throw inputError('timed-metadata: id must be 1-64 characters from [A-Za-z0-9._:-]');
    }
  } else {
    id = crypto.randomBytes(8).toString('hex');
  }
  return { id, payload, startMs };
}

function parseWhen(when, now = Date.now()) {
  if (when == null || when === 'now') return now;
  if (typeof when === 'number' && Number.isFinite(when)) return when;
  if (typeof when === 'string') {
    const t = Date.parse(when);
    if (!Number.isNaN(t)) return t;
  }
  throw inputError(`timed-metadata: invalid 'when' value: ${when}`);
}

/**
 * Render entries as `#EXT-X-DATERANGE` lines (see the wire format at the top
 * of this file).
 *
 * @param {Array<{id, payload, startMs}>} entries
 * @returns {string}  newline-terminated block, or '' for empty input.
 */
function renderDaterange(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const lines = [];
  for (const e of entries) {
    const date = new Date(e.startMs).toISOString();
    lines.push(
      `#EXT-X-DATERANGE:ID="${e.id}",START-DATE="${date}",X-COM-LIVE-VIDEO-PAYLOAD="${encodeURIComponent(String(e.payload))}"`
    );
  }
  return lines.join('\n') + '\n';
}

/**
 * The wall-clock span a media playlist covers, from its
 * `#EXT-X-PROGRAM-DATE-TIME` tags and `#EXTINF` durations: `startMs` is the
 * start of the oldest segment still listed, `endMs` the end of the newest.
 * Null when the playlist has no PROGRAM-DATE-TIME or no dated segment.
 */
function playlistWindow(playlistText) {
  if (typeof playlistText !== 'string') return null;
  let cursor = null;
  let startMs = null;
  let endMs = null;
  for (const raw of playlistText.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const t = Date.parse(line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length));
      if (Number.isFinite(t)) cursor = t;
    } else if (line.startsWith('#EXTINF:')) {
      const dur = parseFloat(line.slice('#EXTINF:'.length));
      if (cursor == null || !Number.isFinite(dur)) continue;
      if (startMs == null) startMs = cursor;
      cursor += dur * 1000;
      endMs = cursor;
    }
  }
  return startMs == null ? null : { startMs, endMs };
}

// The first line that belongs to a media segment; DATERANGE tags go just
// above it, after the playlist header.
const SEGMENT_TAG_RE = /^#(EXTINF:|EXT-X-PROGRAM-DATE-TIME:|EXT-X-PART:|EXT-X-MAP:|EXT-X-DISCONTINUITY|EXT-X-BYTERANGE:|EXT-X-KEY:|EXT-X-GAP)/;

/**
 * Add DATERANGE tags for `entries` to a live media playlist at serve time
 * (the file ffmpeg writes is never modified).
 *
 * - An entry is rendered only while its START-DATE is at or after the start
 *   of the oldest segment in the playlist, so it ages out together with the
 *   segment it belongs to. Entries scheduled ahead of the live edge are
 *   kept; the player fires them when playback reaches that time.
 * - Each id is rendered once per playlist.
 * - A playlist without PROGRAM-DATE-TIME is returned unchanged.
 */
function injectDateranges(playlistText, entries) {
  if (!Array.isArray(entries) || entries.length === 0 || typeof playlistText !== 'string') {
    return playlistText;
  }
  const win = playlistWindow(playlistText);
  if (!win) return playlistText;
  const seen = new Set();
  const keep = [];
  for (const e of entries) {
    if (!e || !Number.isFinite(e.startMs) || e.startMs < win.startMs || seen.has(e.id)) continue;
    seen.add(e.id);
    keep.push(e);
  }
  if (keep.length === 0) return playlistText;
  keep.sort((a, b) => a.startMs - b.startMs);
  const block = renderDaterange(keep).replace(/\n$/, '');

  const lines = playlistText.split('\n');
  const at = lines.findIndex((l) => SEGMENT_TAG_RE.test(l.trim()));
  // playlistWindow() found a dated #EXTINF, so `at` is never -1 here.
  lines.splice(at, 0, block);
  return lines.join('\n');
}

module.exports = {
  TimedMetadataQueue,
  renderDaterange,
  injectDateranges,
  playlistWindow,
  parseWhen,
  DEFAULT_RETENTION_MS,
  MAX_PAYLOAD_BYTES,
  DEFAULT_MAX_PER_SECOND,
};
