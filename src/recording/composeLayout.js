'use strict';

// Pure helpers driving the v3 segment-and-concat compose pipeline. No I/O,
// no ffmpeg invocation — kept side-effect-free so they're trivially
// unit-testable and so RecordingManager.js can import them without
// pulling its own large module graph into test fixtures.

// Snap presence-window edges to this granularity (ms). Sub-frame jitter
// from `Date.now()` spawn ordering otherwise creates 5-15ms windows that
// produce zero-frame segments at 30fps.
const WINDOW_MIN_MS = 50;

/**
 * Pick grid layout for N tiles. Returns a stable layout object with the
 * xstack `layout=` token positions pre-computed. The 3-tile case uses the
 * industry-standard 2-top + 1-bottom-centered arrangement (Meet/Zoom/Daily
 * all do this — Agent 3 research). All other counts fall back to a
 * uniform cols×rows grid that puts the longest row on top.
 *
 *   layoutFor(3) → cols:2, rows:2, cells:[{c:0,r:0},{c:1,r:0},{c:0.5,r:1}]
 *
 * `cells[i]` gives the top-left of tile i as a fraction-of-canvas pair
 * (relative to cols/rows units), so the caller multiplies by tileW/tileH
 * to produce the xstack layout token. This indirection lets us encode
 * the half-cell offset for the centered 3rd tile without leaking pixel
 * math into a layout table.
 */
function layoutFor(n) {
  if (n <= 0) throw new Error('layoutFor: n must be >= 1');
  if (n === 1) {
    return { cols: 1, rows: 1, cells: [{ c: 0, r: 0 }] };
  }
  if (n === 2) {
    return { cols: 2, rows: 1, cells: [{ c: 0, r: 0 }, { c: 1, r: 0 }] };
  }
  if (n === 3) {
    return {
      cols: 2,
      rows: 2,
      cells: [
        { c: 0,   r: 0 },
        { c: 1,   r: 0 },
        { c: 0.5, r: 1 },
      ],
    };
  }
  if (n === 4) {
    return {
      cols: 2,
      rows: 2,
      cells: [
        { c: 0, r: 0 }, { c: 1, r: 0 },
        { c: 0, r: 1 }, { c: 1, r: 1 },
      ],
    };
  }
  if (n <= 6) {
    return _uniformGrid(n, 3, 2);
  }
  if (n <= 9) {
    return _uniformGrid(n, 3, 3);
  }
  // 10+: 4 cols, rows as needed.
  const rows = Math.ceil(n / 4);
  return _uniformGrid(n, 4, rows);
}

function _uniformGrid(n, cols, rows) {
  const cells = [];
  for (let i = 0; i < n; i++) {
    cells.push({ c: i % cols, r: Math.floor(i / cols) });
  }
  return { cols, rows, cells };
}

/**
 * Render a layout into an ffmpeg xstack `layout=` token string. Given
 * tile dimensions, returns the pipe-separated `Cx_Cy|...` payload xstack
 * expects.
 */
function xstackLayoutToken(layout, tileW, tileH) {
  return layout.cells.map((cell) => `${Math.round(cell.c * tileW)}_${Math.round(cell.r * tileH)}`).join('|');
}

/**
 * Pure: walk leg start/end edges → ordered non-overlapping presence
 * windows. Each window is `{ startMs, endMs, activeLegIds[] }`. Windows
 * shorter than WINDOW_MIN_MS are collapsed (caller's responsibility to
 * stitch — we just drop them). Windows where no leg is active are
 * dropped (dead air before first joiner or after last leaver).
 *
 * legs:  [{ legId, startedAtMs, endedAtMs }]  (offsets vs recording start)
 * recordingDurationMs:  total recording duration (clamps trailing endMs)
 */
function computePresenceWindows(legs, recordingDurationMs) {
  if (!Array.isArray(legs) || legs.length === 0) return [];
  const totalMs = Math.max(0, recordingDurationMs | 0);
  const clamp = (v) => Math.max(0, Math.min(totalMs, v | 0));
  const edges = new Set([0, totalMs]);
  for (const leg of legs) {
    edges.add(clamp(leg.startedAtMs ?? 0));
    edges.add(clamp(leg.endedAtMs ?? totalMs));
  }
  const sorted = [...edges].sort((a, b) => a - b);
  const windows = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const startMs = sorted[i];
    const endMs = sorted[i + 1];
    if (endMs - startMs < WINDOW_MIN_MS) continue;
    const mid = (startMs + endMs) / 2;
    const activeLegIds = legs
      .filter((leg) => (leg.startedAtMs ?? 0) <= mid
                    && (leg.endedAtMs ?? totalMs) > mid)
      .map((leg) => leg.legId);
    if (activeLegIds.length === 0) continue;
    windows.push({ startMs, endMs, activeLegIds });
  }
  return windows;
}

/**
 * Backwards-compat: synthesize a degraded timeline for a record that
 * predates the v3 schema. All legs treated as present for the full
 * recording duration — same behavior as today's static N×N grid.
 *
 * Returns: { epochMs, participantEvents:[], tracks:[{...,startedAtMs,endedAtMs,endReason}] }
 */
function deriveTimeline(record) {
  if (!record) return null;
  if (record.timeline && record.timeline.version === 1) return record.timeline;
  const startedAt = record.startedAt ? Date.parse(record.startedAt) : Date.now();
  const endedAt = record.endedAt ? Date.parse(record.endedAt) : startedAt;
  const durationMs = Math.max(0, endedAt - startedAt);
  const tracks = Array.isArray(record.tracks) ? record.tracks : [];
  const participantEvents = [];
  for (const t of tracks) {
    participantEvents.push({
      tsMs: typeof t.startedAtMs === 'number' ? t.startedAtMs : 0,
      type: 'joined',
      legId: t.legId || null,
      participantId: t.participantId || null,
    });
    participantEvents.push({
      tsMs: typeof t.endedAtMs === 'number' ? t.endedAtMs : durationMs,
      type: 'left',
      legId: t.legId || null,
      participantId: t.participantId || null,
    });
  }
  participantEvents.sort((a, b) => a.tsMs - b.tsMs);
  return {
    version: 1,
    epochMs: startedAt,
    durationMs,
    participantEvents,
    stateEvents: [],
    audioActivity: null,
    synthesized: true,
  };
}

/**
 * Project tracks[] into leg specs the compose pipeline can consume:
 * { legId, file, startedAtMs, endedAtMs }. `startedAtMs`/`endedAtMs`
 * fall back to 0..durationMs when the track predates v3.
 */
function projectLegs(tracks, durationMs) {
  if (!Array.isArray(tracks)) return [];
  return tracks.map((t) => ({
    legId: t.legId,
    file: t.file,
    participantId: t.participantId || null,
    startedAtMs: typeof t.startedAtMs === 'number' ? t.startedAtMs : 0,
    endedAtMs: typeof t.endedAtMs === 'number' ? t.endedAtMs : durationMs,
  }));
}

/**
 * One tile per participant at any instant. A participant who reconnects
 * (republishes under the same participantId) gets a new leg in the same
 * recording; the new leg can start before the old one's end was stamped (the
 * new producer is registered before the old publisher is retired). Where two
 * legs of the same participant overlap, the earlier leg is cut at the later
 * one's start, so computePresenceWindows never shows that participant twice.
 * A gap between legs (publisher away) stays a gap.
 *
 * Legs without a participantId are left alone (nothing says they are the
 * same person). Returns new objects; a clipped leg carries
 * `clippedFromMs` (its original end). Order is preserved.
 */
function separateParticipantLegs(legs) {
  if (!Array.isArray(legs)) return [];
  const out = legs.map((l) => ({ ...l }));
  const byParticipant = new Map();
  for (const l of out) {
    if (!l.participantId) continue;
    if (!byParticipant.has(l.participantId)) byParticipant.set(l.participantId, []);
    byParticipant.get(l.participantId).push(l);
  }
  for (const group of byParticipant.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => (a.startedAtMs - b.startedAtMs) || String(a.legId).localeCompare(String(b.legId)));
    for (let i = 0; i < group.length - 1; i++) {
      const cur = group[i];
      const next = group[i + 1];
      if (cur.endedAtMs > next.startedAtMs) {
        cur.clippedFromMs = cur.endedAtMs;
        cur.endedAtMs = Math.max(cur.startedAtMs, next.startedAtMs);
      }
    }
  }
  return out;
}

module.exports = {
  WINDOW_MIN_MS,
  layoutFor,
  xstackLayoutToken,
  computePresenceWindows,
  deriveTimeline,
  projectLegs,
  separateParticipantLegs,
};
