// Stream C / Wall 1a — WHIP simulcast parser.
//
// Parses `a=rid` + `a=simulcast` (RFC 8853) from an sdp-transform media
// object and produces a list of mediasoup encoding descriptors — one per
// declared simulcast layer.
//
// Two simulcast styles are observed in the wild:
//
//   1. RID-based simulcast (modern Chrome/Firefox/Safari unified-plan):
//      The offer carries `a=rid:<id> send <restrictions>` for each layer
//      and an `a=simulcast:send <rid1>;<rid2>;...` line declaring the
//      group + ordering. There are usually NO per-layer SSRCs in the
//      offer; the publisher signals layer membership at RTP time via
//      the `rtp-stream-id` header extension (RFC 8852). mediasoup routes
//      by `encoding.rid` in this case — `ssrc` is optional.
//
//   2. Legacy SIM-group simulcast (older Chrome plan-B remnants, some
//      Pion configurations): the offer enumerates a separate SSRC per
//      layer in an `a=ssrc-group:SIM ...` line, paired with per-layer
//      FID groups for RTX. No `a=rid` / `a=simulcast` lines. We do NOT
//      parse SIM groups here — that's a separate code path that would
//      ride the existing ssrcGroups parsing in sdpUtils.js. Wall 1a is
//      scoped to the rid path only; SIM parsing is a follow-up if any
//      live client actually uses it (none of our supported browsers do
//      as of 2026).
//
// Restrictions ([0..N] of the form `key=value;key=value`) are parsed
// best-effort into:
//   - maxBitrate     ← `max-br=<kbps>` (RFC 8853 §5.1, kbps → bps)
//   - scaleResolutionDownBy ← derived from `max-width`/`max-height`
//     if both are present (relative to the largest declared layer).
//
// On malformed input we return null and let the caller fall back to the
// single-encoding path — never throw.

'use strict';

// Parse "key=value;key=value" rid restriction params into an object.
// Empty / missing input → empty object. Non-numeric values stay as
// strings (e.g. codec=VP8 if a producer ever ships that).
function parseRidParams(raw) {
  const out = {};
  if (!raw || typeof raw !== 'string') return out;
  for (const kv of raw.split(';')) {
    const t = kv.trim();
    if (!t) continue;
    const idx = t.indexOf('=');
    if (idx < 0) { out[t] = true; continue; }
    const k = t.slice(0, idx).trim();
    const v = t.slice(idx + 1).trim();
    const n = Number(v);
    out[k] = Number.isFinite(n) && v !== '' ? n : v;
  }
  return out;
}

// Parse an `a=simulcast:send <rid1>;<rid2>;...` ordering list. The
// `;`-separated entries can each contain `,`-alternatives per RFC 8853
// (e.g. "q,low;h;f" means "q or low for layer 0"). We pick the first
// alternative — mediasoup needs a deterministic rid per layer.
function parseSimulcastList(list) {
  if (!list || typeof list !== 'string') return [];
  const out = [];
  for (const entry of list.split(';')) {
    const t = entry.trim();
    if (!t) continue;
    // Strip optional `~` paused-state marker (RFC 8853 §5.1).
    const head = t.split(',')[0].replace(/^~/, '').trim();
    if (head) out.push(head);
  }
  return out;
}

// Build a rid→{primary, rtx} ssrc map from explicit a=ssrc:<id> rid:<rid>
// attributes. Modern Chrome rarely emits these on rid-based simulcast
// (the rid is carried in the rtp-stream-id header extension at runtime
// instead), but some Pion / older clients do. When absent the encodings
// just omit ssrc — mediasoup uses the rid for routing.
function buildRidSsrcMap(media) {
  const map = new Map();
  for (const s of media.ssrcs || []) {
    // Some publishers (and sdp-transform) surface the rid value as a
    // number when the rid is purely numeric (`a=ssrc:1000 rid:0` becomes
    // `value: 0`). Normalize to string so lookups match the `a=rid:<id>`
    // / `a=simulcast` rid identifiers we keyed off above (those are
    // always strings in sdp-transform's output).
    if (s.attribute === 'rid' && s.value != null && s.value !== '') {
      const ridKey = String(s.value);
      const entry = map.get(ridKey) || {};
      entry.ssrc = s.id;
      map.set(ridKey, entry);
    }
  }
  // FID groups pair primary↔rtx ssrcs; reverse-lookup against the rid
  // map to attach rtx ssrcs to the right rid.
  for (const g of media.ssrcGroups || []) {
    if (g.semantics !== 'FID') continue;
    const [a, b] = String(g.ssrcs).split(' ').map(Number);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    for (const [rid, entry] of map.entries()) {
      if (entry.ssrc === a) {
        entry.rtxSsrc = b;
        map.set(rid, entry);
        break;
      }
    }
  }
  return map;
}

// Public: parse simulcast layers from a single sdp-transform media
// object. Returns Array<{rid, ssrc?, rtxSsrc?, maxBitrate?,
// scaleResolutionDownBy?}> or null.
//
// null signals "not simulcast" — caller should fall through to the
// single-encoding path. We also return null on any malformed-but-
// non-empty input (logged via console.warn) so a bad offer never
// 4xx's the WHIP — the publisher just loses simulcast for that call.
function parseSimulcast(media) {
  if (!media || typeof media !== 'object') return null;
  const sim = media.simulcast;
  const rids = Array.isArray(media.rids) ? media.rids : [];
  // No simulcast attribute at all → not simulcast, take the back-compat
  // single-encoding path. This is the dominant case (every non-simulcast
  // WHIP today) so it must be cheap.
  if (!sim && rids.length === 0) return null;

  // Simulcast declared but no rid list parsed by sdp-transform → almost
  // certainly malformed. Fall back silently.
  if (!sim || typeof sim !== 'object') {
    console.warn('[simulcastParser] a=rid present without a=simulcast — falling back');
    return null;
  }

  // sdp-transform exposes the send list as `list1` when `dir1=send`,
  // and as `list2` when the offer has a recv list first. We only care
  // about the send direction for WHIP (the publisher's outbound layers).
  let sendList = null;
  if (sim.dir1 === 'send') sendList = sim.list1;
  else if (sim.dir2 === 'send') sendList = sim.list2;
  if (!sendList) {
    console.warn('[simulcastParser] a=simulcast has no send list — falling back');
    return null;
  }

  const order = parseSimulcastList(sendList);
  if (order.length === 0) {
    console.warn('[simulcastParser] a=simulcast send list is empty — falling back');
    return null;
  }

  // Index rids by id so we can look up restriction params per layer.
  const ridById = new Map();
  for (const r of rids) {
    if (r && r.id) ridById.set(String(r.id), r);
  }

  const ssrcMap = buildRidSsrcMap(media);

  // First pass: collect raw params per layer so we can compute
  // scaleResolutionDownBy relative to the largest declared resolution.
  const layers = [];
  let maxWidth = 0;
  let maxHeight = 0;
  for (const rid of order) {
    const r = ridById.get(rid);
    const params = r ? parseRidParams(r.params) : {};
    if (typeof params['max-width'] === 'number') {
      maxWidth = Math.max(maxWidth, params['max-width']);
    }
    if (typeof params['max-height'] === 'number') {
      maxHeight = Math.max(maxHeight, params['max-height']);
    }
    layers.push({ rid, params });
  }

  // Second pass: emit one encoding per layer.
  const encodings = [];
  for (const { rid, params } of layers) {
    const enc = { rid };
    const ssrcEntry = ssrcMap.get(rid);
    if (ssrcEntry && ssrcEntry.ssrc) {
      enc.ssrc = ssrcEntry.ssrc;
      if (ssrcEntry.rtxSsrc) enc.rtx = { ssrc: ssrcEntry.rtxSsrc };
    }
    // RFC 8853 carries max bitrate as `max-br` in kbps. mediasoup
    // expects bps in `maxBitrate`.
    if (typeof params['max-br'] === 'number') {
      enc.maxBitrate = params['max-br'] * 1000;
    }
    // scaleResolutionDownBy is derived from declared layer resolution
    // vs the largest layer's resolution. Only emit when both axes are
    // present on at least one layer AND the current layer (avoids
    // divide-by-zero + nonsense values for partial restrictions).
    if (maxWidth > 0 && maxHeight > 0
        && typeof params['max-width'] === 'number'
        && typeof params['max-height'] === 'number'
        && params['max-width'] > 0) {
      const factor = maxWidth / params['max-width'];
      // Clamp to [1, 16]; values outside that range almost always mean
      // a malformed restriction string and we'd rather emit no scale
      // hint than feed mediasoup garbage.
      if (factor >= 1 && factor <= 16) {
        enc.scaleResolutionDownBy = factor;
      }
    }
    encodings.push(enc);
  }

  if (encodings.length === 0) return null;
  return encodings;
}

module.exports = { parseSimulcast, parseRidParams, parseSimulcastList };
