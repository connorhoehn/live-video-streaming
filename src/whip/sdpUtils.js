// Minimal SDP <-> mediasoup translation for WHIP/WHEP.
// Supports single audio + single video m-lines; the producer codec is the
// first offered codec the router supports (negotiateProducerRtpParameters).
// Not a generic implementation — assumes one ssrc per m-line (+ optional rtx),
// rtcp-mux, BUNDLE, and DTLS-SRTP.
const crypto = require('crypto');

const sdpTransform = require('sdp-transform');
const ortc = require('mediasoup/ortc');
const { parseSimulcast } = require('./simulcastParser');

// Hoisted to module scope (Wave 6 hot-path alloc audit): these were
// previously allocated per m-line per WHIP/WHEP call (~200-300K Set/Array
// allocs/sec at 100K req/sec). Module-scoped constants are interned once
// at boot — net zero allocs on the hot path.
//
// mediasoup only accepts a known allowlist of RTP header extension URIs
// (mediasoup/worker/include/RTC/RtpDictionaries.hpp). Chrome/Pion offer
// extras like video-content-type, video-timing, color-space that
// mediasoup rejects with "invalid RtpHeaderExtensionUri".
const SUPPORTED_HDR_EXTS = new Set([
  'urn:ietf:params:rtp-hdrext:sdes:mid',
  'urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id',
  'urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id',
  'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time',
  'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
  'http://www.ietf.org/id/draft-ietf-avtext-framemarking-07',
  'urn:ietf:params:rtp-hdrext:framemarking',
  'urn:3gpp:video-orientation',
  'urn:ietf:params:rtp-hdrext:toffset',
  'http://www.webrtc.org/experiments/rtp-hdrext/abs-capture-time',
  'urn:ietf:params:rtp-hdrext:ssrc-audio-level'
]);

// DTLS fingerprint algorithm preference order — strongest first.
const FP_PRIORITY = Object.freeze(['sha-512', 'sha-384', 'sha-256', 'sha-224', 'sha-1']);

function pickFingerprint(parsed) {
  if (parsed.fingerprint) return parsed.fingerprint;
  for (const m of parsed.media || []) {
    if (m.fingerprint) return m.fingerprint;
  }
  return null;
}

function pickIce(media) {
  // ufrag/pwd may be at session or media level.
  return {
    ufrag: media.iceUfrag,
    pwd: media.icePwd
  };
}

// Map SDP a=setup to the value passed as mediasoup `transport.connect({dtlsParameters: {role}})`.
//
// IMPORTANT: when passed to `transport.connect()`, `dtlsParameters.role` is the
// REMOTE peer's role (mediasoup picks the opposite for itself). Previous code
// here inverted this — passing role='server' for setup:actpass made mediasoup
// believe the remote wanted to be SERVER, so mediasoup acted as CLIENT and
// sent the first ClientHello. With both Pion and mediasoup sending ClientHello,
// the handshake collided and OpenSSL emitted a Fatal UnexpectedMessage Alert
// ~218ms after ICE connected, killing every 1-peer cluster smoke.
//
// Diagnosis: .agent/DTLS-FAILURE-DIAGNOSIS-2026-06-13.md (pcap evidence).
//
//   offer: active   → remote (Pion) will send ClientHello first → role='client', mediasoup is server (passive, waits)
//   offer: passive  → remote (Pion) waits                       → role='server', mediasoup is client (active, sends ClientHello)
//   offer: actpass  → flexible; pick remote=client so mediasoup is server (matches WebRTC convention)
function dtlsRoleFromOffer(setup) {
  if (setup === 'active') return 'client';
  if (setup === 'passive') return 'server';
  return 'client';
}

// Extract DTLS parameters from offer for transport.connect()
function extractDtlsParameters(parsed) {
  const fp = pickFingerprint(parsed);
  if (!fp) throw new Error('no DTLS fingerprint in offer');
  let setup = parsed.setup;
  if (!setup && parsed.media && parsed.media[0]) setup = parsed.media[0].setup;
  return {
    role: dtlsRoleFromOffer(setup),
    fingerprints: [{ algorithm: fp.type, value: fp.hash }]
  };
}

// Build mediasoup rtpParameters for one m-line (one producer per kind)
function buildRtpParameters(media, mid) {
  const codecs = [];
  const fmtpByPt = new Map();
  for (const f of media.fmtp || []) fmtpByPt.set(f.payload, f.config);
  const fbByPt = new Map();
  for (const f of media.rtcpFb || []) {
    if (!fbByPt.has(f.payload)) fbByPt.set(f.payload, []);
    fbByPt.get(f.payload).push({ type: f.type, parameter: f.subtype || '' });
  }

  // Every offered media codec, in the offer's preference order, each
  // followed by its rtx (if offered). The router-side choice of ONE codec
  // happens at produce time (negotiateProducerRtpParameters, called from
  // TransportManager.createProducer) because only the transport's router
  // knows its capabilities. Taking just the first codec here made any
  // offer that leads with a codec the router lacks (Safari and OBS lead
  // with H264 profiles) fail with 406 even when a later codec matched.
  const rtxPtByApt = new Map();
  for (const r of media.rtp || []) {
    if (!/^rtx$/i.test(r.codec)) continue;
    const apt = parseFmtp(fmtpByPt.get(r.payload) || '').apt;
    if (apt != null && !rtxPtByApt.has(Number(apt))) rtxPtByApt.set(Number(apt), r.payload);
  }
  for (const r of media.rtp || []) {
    if (/^rtx$/i.test(r.codec)) continue;
    const main = {
      mimeType: `${media.type}/${r.codec}`,
      payloadType: r.payload,
      clockRate: r.rate,
      parameters: parseFmtp(fmtpByPt.get(r.payload) || ''),
      rtcpFeedback: fbByPt.get(r.payload) || []
    };
    if (media.type === 'audio' && r.encoding) main.channels = Number(r.encoding);
    codecs.push(main);
    const rtxPt = rtxPtByApt.get(r.payload);
    if (rtxPt != null) {
      codecs.push({
        mimeType: `${media.type}/rtx`,
        payloadType: rtxPt,
        clockRate: r.rate,
        parameters: { apt: r.payload },
        rtcpFeedback: []
      });
    }
  }
  if (codecs.length === 0) throw new Error('no usable codec in m-line');

  // Validate an SSRC fits the RFC-3550 32-bit unsigned range. Adversarial
  // SDPs can carry numeric overflow into bigint territory which silently
  // corrupts downstream rtpParameters (Wave 6 fuzz findings `bad-ssrc-*`).
  const _isValidSsrc = (n) =>
    Number.isFinite(n) && Number.isInteger(n) && n >= 0 && n <= 0xFFFFFFFF;

  // SSRCs — drop entries with out-of-range IDs at population time rather
  // than letting them flow into mediasoup as encodings (causes a downstream
  // consume-time error). Task #90 follow-up to the WHIP fuzz harness.
  const ssrcMap = new Map();
  for (const s of media.ssrcs || []) {
    if (!_isValidSsrc(s.id)) continue;
    if (!ssrcMap.has(s.id)) ssrcMap.set(s.id, {});
    if (s.attribute === 'cname') ssrcMap.get(s.id).cname = s.value;
  }

  let primarySsrc = null;
  let rtxSsrc = null;
  for (const g of media.ssrcGroups || []) {
    if (g.semantics !== 'FID') continue;
    // Defensive parse — Wave 6 fuzz finding `crash-98/202/...` showed
    // adversarial offers produce non-string `g.ssrcs` (number, undefined,
    // array). String.split throws uncaught on those and crashes the
    // WHIP handler. Skip the FID group gracefully when malformed.
    if (typeof g.ssrcs !== 'string') continue;
    const parts = g.ssrcs.split(/\s+/).map(Number);
    const [a, b] = parts;
    if (!_isValidSsrc(a) || !_isValidSsrc(b)) continue;
    primarySsrc = a; rtxSsrc = b; break;
  }
  if (!primarySsrc) {
    for (const k of ssrcMap.keys()) {
      if (_isValidSsrc(k)) { primarySsrc = k; break; }
    }
  }
  // Wave 6 fuzz finding `bad-ssrc-*`: adversarial offers can carry SSRCs
  // outside the RFC-3550 uint32 range (e.g. `99999999999999999`) which
  // silently corrupt downstream rtpParameters. Reject explicitly on
  // invalid-non-null; allow null through (legacy offers + tests that
  // have no SSRC at all still work — mediasoup tolerates that case).
  if (primarySsrc != null && !_isValidSsrc(primarySsrc)) {
    throw new Error(`invalid ssrc (out of uint32 range): ${primarySsrc}`);
  }
  const cname = (ssrcMap.get(primarySsrc) || {}).cname || `cname-${primarySsrc}`;

  // Stream C / Wall 1a — parse a=rid + a=simulcast into a multi-encoding
  // list when present. Modern Chrome/Firefox publishers signal simulcast
  // by enumerating rids ('q'/'h'/'f' or 'l'/'m'/'h') and a send-direction
  // simulcast group; mediasoup routes by rid. When parseSimulcast returns
  // null we fall back to the legacy single-encoding path so non-simulcast
  // WHIP traffic (the dominant case) is byte-for-byte unchanged.
  let encodings;
  const simulcastEncodings = parseSimulcast(media);
  if (simulcastEncodings && simulcastEncodings.length > 0) {
    encodings = simulcastEncodings;
    // If the offer didn't enumerate per-rid ssrcs (modern Chrome's rid
    // path) but DID carry a primary ssrc on the m-line, leave the rid
    // encodings without ssrc — mediasoup will discover the ssrc per rid
    // at first-RTP time via the rtp-stream-id header extension.
  } else {
    // Wave 6 fuzz follow-up (task #90): emit `ssrc` only when valid.
    // mediasoup expects either an explicit uint32 ssrc OR no ssrc
    // property at all — never `null`/`undefined`. Adversarial offers
    // that produce null SSRCs no longer flow that field downstream.
    const encoding = {};
    if (_isValidSsrc(primarySsrc)) encoding.ssrc = primarySsrc;
    if (_isValidSsrc(rtxSsrc)) encoding.rtx = { ssrc: rtxSsrc };
    encodings = [encoding];
  }

  // Header extensions — filter offered extensions to the mediasoup-supported
  // set. SUPPORTED_HDR_EXTS is module-hoisted; see top of file.
  const headerExtensions = (media.ext || [])
    .filter(e => SUPPORTED_HDR_EXTS.has(e.uri))
    .map(e => ({ uri: e.uri, id: e.value, encrypt: false, parameters: {} }));

  return {
    mid: String(mid),
    codecs,
    headerExtensions,
    encodings,
    rtcp: { cname, reducedSize: true }
  };
}

function parseFmtp(line) {
  const out = {};
  if (!line) return out;
  for (const kv of line.split(';')) {
    const t = kv.trim();
    if (!t) continue;
    const idx = t.indexOf('=');
    if (idx < 0) { out[t] = true; continue; }
    const k = t.slice(0, idx).trim();
    const v = t.slice(idx + 1).trim();
    // profile-level-id is a 6-hex-digit string. Ids made only of decimal
    // digits (640032 = High 5.0, 420029, ...) used to become numbers, and
    // mediasoup's H264 matcher rejects a non-string id as "unsupported".
    out[k] = (k === 'profile-level-id' || isNaN(Number(v))) ? v : Number(v);
  }
  return out;
}

function isRtxCodec(codec) {
  return /\/rtx$/i.test(codec.mimeType);
}

function describeCodec(codec) {
  const p = codec.parameters || {};
  const bits = [codec.mimeType];
  for (const k of ['profile-level-id', 'packetization-mode', 'profile-id']) {
    if (p[k] != null) bits.push(`${k}=${p[k]}`);
  }
  return bits.join(' ');
}

// Probe one producer codec (plus its rtx) against router capabilities with
// mediasoup's own matcher (ortc.getProducerRtpParametersMapping: strict
// H264 profile + packetization-mode, VP9 profile-id, opus channels). Works
// on clones because the matcher rewrites H264 profile-level-id in place.
// Returns the router's matched codec payload type, or null.
function routerPayloadTypeFor(codec, routerRtpCapabilities) {
  try {
    const probe = JSON.parse(JSON.stringify(codec));
    if (!probe.parameters) probe.parameters = {};
    const mapping = ortc.getProducerRtpParametersMapping(
      { codecs: [probe], encodings: [] },
      routerRtpCapabilities,
    );
    return mapping.codecs[0].mappedPayloadType;
  } catch (_) {
    return null;
  }
}

/**
 * Reduce producer rtpParameters that list several candidate codecs (the
 * offer's order, see buildRtpParameters) to the first one the router
 * supports, plus that codec's rtx when both the offer and the router have
 * one. Throws an Error named `UnsupportedError` whose message starts with
 * "unsupported codec" when nothing matches — the WHIP handler maps that to
 * 406 with the message as the body.
 *
 * @param {object} rtpParameters  producer rtpParameters ({ codecs, ... })
 * @param {object} routerRtpCapabilities  router.rtpCapabilities
 * @returns {object} a copy of rtpParameters with the chosen codecs only
 */
function negotiateProducerRtpParameters(rtpParameters, routerRtpCapabilities) {
  const offered = (rtpParameters && rtpParameters.codecs) || [];
  const capCodecs = (routerRtpCapabilities && routerRtpCapabilities.codecs) || [];
  for (const codec of offered) {
    if (isRtxCodec(codec)) continue;
    const routerPt = routerPayloadTypeFor(codec, routerRtpCapabilities);
    if (routerPt == null) continue;
    const chosen = [codec];
    const routerHasRtx = capCodecs.some(c => isRtxCodec(c) && c.parameters && c.parameters.apt === routerPt);
    const rtx = offered.find(c => isRtxCodec(c) && c.parameters && c.parameters.apt === codec.payloadType);
    if (rtx && routerHasRtx) chosen.push(rtx);
    return { ...rtpParameters, codecs: chosen };
  }
  const kind = offered.length ? String(offered[0].mimeType).split('/')[0] : null;
  const supported = capCodecs
    .filter(c => !isRtxCodec(c) && (!kind || c.kind === kind))
    .map(describeCodec);
  const err = new Error(
    `unsupported codec: none of the offered codecs is supported by the router `
    + `(offered: ${offered.filter(c => !isRtxCodec(c)).map(describeCodec).join(', ') || 'none'}; `
    + `supported: ${supported.join(', ') || 'none'})`
  );
  err.name = 'UnsupportedError';
  throw err;
}

// True when the offer's rtpmap entry `r` (+ its fmtp) is the same codec as
// `codec` under mediasoup's strict matching. Used by buildAnswer to keep the
// exact payload type the offerer used for that codec.
function offerEntryMatchesCodec(r, fmtpConfig, kind, codec) {
  if (`${kind}/${r.codec}`.toLowerCase() !== String(codec.mimeType).toLowerCase()) return false;
  if (r.rate !== codec.clockRate) return false;
  const capCodec = {
    kind,
    mimeType: `${kind}/${r.codec}`,
    preferredPayloadType: r.payload,
    clockRate: r.rate,
    parameters: parseFmtp(fmtpConfig || ''),
    rtcpFeedback: [],
  };
  if (kind === 'audio' && r.encoding) capCodec.channels = Number(r.encoding);
  return routerPayloadTypeFor(codec, { codecs: [capCodec], headerExtensions: [] }) != null;
}

function fmtpString(params) {
  return Object.entries(params || {})
    .map(([k, v]) => v === true ? k : `${k}=${v}`)
    .join(';');
}

// Parse a WHIP offer. Returns { dtlsParameters, mediaPlans: [{ kind, mid, rtpParameters }] }
function parseOffer(sdp) {
  const parsed = sdpTransform.parse(sdp);
  const dtlsParameters = extractDtlsParameters(parsed);
  const iceParameters = pickIce(parsed.media[0] || {});
  const mediaPlans = [];
  let midCounter = 0;
  for (const m of parsed.media || []) {
    if (m.type !== 'audio' && m.type !== 'video') continue;
    const mid = m.mid != null ? String(m.mid) : String(midCounter);
    midCounter += 1;
    // RFC 3264: port 0 (or a=inactive) marks the m-line REJECTED — the
    // client is not sending this kind (camera-off republish offers an
    // audio-only WHIP with the video section zeroed). Producing for it
    // anyway made buildAnswer emit an ACTIVE m-line where Chrome
    // requires a rejected one → setRemoteDescription throws ("The m=
    // section with mid='N' should be rejected") → the WHOLE publish
    // dies and the session's fatal-error path ends the call for
    // everyone. Keep the slot (answer m-count must match) but flag it.
    if (m.port === 0 || m.direction === 'inactive') {
      mediaPlans.push({ kind: m.type, mid, rejected: true, rtpParameters: null, payloads: (m.payloads || '').toString() });
      continue;
    }
    mediaPlans.push({
      kind: m.type,
      mid,
      rtpParameters: buildRtpParameters(m, mid),
      payloads: (m.payloads || '').toString()
    });
  }
  return { parsed, dtlsParameters, iceParameters, mediaPlans };
}

// Build a WHIP answer SDP given the transport's local params and the producers we created.
function buildAnswer({ transport, producers, parsedOffer }) {
  const {
    iceParameters,
    iceCandidates,
    dtlsParameters
  } = transport;

  const mediaSections = [];
  // mid → "<streamId> <trackId>" payload for the a=msid line we inject
  // post-write (see msid comment below — sdp-transform can't emit `:` in
  // the streamId).
  const msidByMid = new Map();
  // Track SSRCs we've assigned across this answer so a same-producer-twice
  // race (rare; would otherwise emit duplicate a=ssrc lines that Chrome
  // rejects with INVALID_PARAMETER) is detected and remapped.
  const usedSsrcs = new Set();

  for (let i = 0; i < parsedOffer.media.length; i++) {
    const offerM = parsedOffer.media[i];
    const producer = producers[i];
    if (!producer) {
      // RFC 8829 §5.3.1 — answer m= count + order must match the offer.
      // When the SFU has no producer for this slot (e.g. subscriber's
      // offer contains both video+audio recvonly transceivers but the
      // target publisher only has a video producer, or audio is still
      // racing WHIP completion), emit a minimal inactive m-section so
      // the count stays aligned. Without this, Chrome rejects the answer
      // with "order of m-lines in answer doesn't match order in offer."
      mediaSections.push({
        type: offerM.type,
        // Match the OFFER's rejection state. A port-0 answer section is
        // REMOVED from the BUNDLE group per RFC 8843 — and when it's the
        // bundle TAG (audio, mid 0, first in the group), Chrome then
        // requires every later bundled m-line to be rejected too and
        // throws "The m= section with mid='1' should be rejected" on an
        // otherwise-valid answer (screen-only WHEP: no audio producer,
        // live video). So: offer rejected → answer rejected (port 0);
        // offer active but nothing to send → ACTIVE section (port 9)
        // with a=inactive direction, which keeps the BUNDLE intact.
        port: offerM.port === 0 ? 0 : 9,
        protocol: offerM.protocol || 'UDP/TLS/RTP/SAVPF',
        // Preserve the offer's payload-types so the line is well-formed;
        // sdp-transform requires this attribute.
        payloads: offerM.payloads || '0',
        // 2026-08-24 — echo the offer's codec definitions (rtpmap/fmtp/
        // rtcp-fb) for those payload types. Without them the m-line lists
        // DYNAMIC payload types with no a=rtpmap to resolve them. Audio
        // sneaks through because Chrome's offers include static PTs
        // (0/8/9 — PCMU/PCMA/G722) that are self-describing; VIDEO
        // payloads are ALL dynamic, so an inactive video placeholder
        // had zero resolvable codecs and Chrome rejected the whole
        // answer with "Failed to set remote video description send
        // parameters for m-section with mid='1'". Observed live: a
        // subscriber re-WHEPs against a publisher who is mid camera-
        // toggle (audio-only republish) → answer rejected → lvs-client
        // fatal error → the SUBSCRIBER'S app ends its own call.
        rtp: offerM.rtp || [],
        fmtp: offerM.fmtp || [],
        rtcpFb: offerM.rtcpFb || [],
        connection: { version: 4, ip: '0.0.0.0' },
        // BUNDLE the inactive mid with the rest so a single ICE/DTLS
        // transport carries the (zero) RTP for this section. Chrome
        // tolerates inactive mids in BUNDLE; dropping the mid would
        // poison `a=group:BUNDLE` (mid count vs section count mismatch).
        mid: offerM.mid,
        direction: 'inactive',
        iceUfrag: iceParameters.usernameFragment,
        icePwd: iceParameters.password,
        // ICE candidates MUST ride the inactive section too: with BUNDLE,
        // the browser gathers/connects on the FIRST m-line only — when a
        // no-producer section leads (screen-only WHEP: inactive audio,
        // then video), omitting candidates here left the whole transport
        // stuck at ice/dtls 'new' — zero bytes ever flowed while every
        // server-side object looked healthy.
        candidates: iceCandidates.map((c, idx) => {
          const cand = {
            foundation: String(idx + 1),
            component: c.component || 1,
            transport: c.protocol,
            priority: c.priority,
            ip: c.ip,
            port: c.port,
            type: c.type,
          };
          if (c.protocol === 'tcp') cand.tcptype = c.tcpType || 'passive';
          return cand;
        }),
        endOfCandidates: 'end-of-candidates',
        fingerprint: (() => {
          const fps = dtlsParameters.fingerprints || [];
          const chosen = FP_PRIORITY.map(p => fps.find(f => f.algorithm === p)).find(Boolean) || fps[0];
          return { type: chosen.algorithm, hash: chosen.value };
        })(),
        setup: dtlsParameters.role === 'client' ? 'active' : 'passive',
        rtcpMux: 'rtcp-mux',
      });
      continue;
    }
    const mainCodec = producer.rtpParameters.codecs.find(c => !/rtx/i.test(c.mimeType));
    const rtxCodec = producer.rtpParameters.codecs.find(c => /rtx/i.test(c.mimeType));

    // The answer MUST use the offer's payload types. Chrome's depacketizer is
    // bound to the PT from the offer; if we use mediasoup's consumer PT, Chrome
    // routes the packets to the wrong codec (e.g. interprets VP8 as RTX).
    // Find the offer's PT for the same codec: first the offer entry at the
    // producer's own PT when it is the SAME codec (strict mediasoup match —
    // H264 profile + packetization-mode, VP9 profile-id). For WHIP that is
    // always the codec negotiation picked (the producer was built from the
    // offer's PTs), which matters when the offer lists several H264
    // profiles: the first H264 by name is often not the chosen one. For
    // WHEP the producer PT is the router's; it only hits here when the
    // viewer offered that exact codec at that exact PT, so existing WHEP
    // answers fall through to the legacy first-by-name lookup unchanged.
    const codecName = mainCodec.mimeType.split('/')[1].toLowerCase();
    const offerFmtpByPt = new Map((offerM.fmtp || []).map(f => [f.payload, f.config]));
    const offerMainRtp =
      (offerM.rtp || []).find(r => r.payload === mainCodec.payloadType
        && offerEntryMatchesCodec(r, offerFmtpByPt.get(r.payload), offerM.type, mainCodec))
      || (offerM.rtp || []).find(r => r.codec.toLowerCase() === codecName);
    const mainPt = offerMainRtp ? offerMainRtp.payload : mainCodec.payloadType;
    let rtxPt = rtxCodec ? rtxCodec.payloadType : null;
    if (offerMainRtp) {
      // Find the rtx PT in the offer that has apt=mainPt
      for (const r of offerM.rtp || []) {
        if (/rtx/i.test(r.codec)) {
          const cfg = (offerM.fmtp || []).find(f => f.payload === r.payload);
          if (cfg && cfg.config && cfg.config.includes(`apt=${mainPt}`)) {
            rtxPt = r.payload;
            break;
          }
        }
      }
    }

    const rtp = [{
      payload: mainPt,
      codec: mainCodec.mimeType.split('/')[1],
      rate: mainCodec.clockRate,
      encoding: mainCodec.channels || undefined
    }];
    if (rtxCodec && rtxPt) rtp.push({
      payload: rtxPt,
      codec: 'rtx',
      rate: mainCodec.clockRate
    });

    const fmtp = [];
    if (mainCodec.parameters && Object.keys(mainCodec.parameters).length) {
      fmtp.push({ payload: mainPt, config: fmtpString(mainCodec.parameters) });
    }
    if (rtxCodec && rtxPt) {
      fmtp.push({ payload: rtxPt, config: `apt=${mainPt}` });
    }

    const rtcpFb = (mainCodec.rtcpFeedback || []).map(f => ({
      payload: mainPt,
      type: f.type,
      subtype: f.parameter || undefined
    }));

    // Remap consumer extension IDs to match the viewer's offer IDs.
    // Chrome rejects answers where extension IDs differ from the offer
    // ("RTP extension ID reassignment"). Build a URI→ID map from the offer
    // and reassign consumer extension IDs accordingly.
    const offerExtMap = new Map();
    for (const e of offerM.ext || []) {
      offerExtMap.set(e.uri, e.value);
    }
    const ext = (producer.rtpParameters.headerExtensions || [])
      .filter(e => offerExtMap.has(e.uri))
      .map(e => ({
        value: offerExtMap.get(e.uri),
        uri: e.uri
      }));

    const payloads = rtp.map(r => r.payload).join(' ');

    // SSRCs — required for WHEP (sendonly) so Chrome can demux incoming RTP.
    // Without these, Chrome receives bytes at the transport level but can't
    // route packets to the correct inbound-rtp stream/transceiver.
    const enc0 = (producer.rtpParameters.encodings || [])[0] || {};
    const cname = (producer.rtpParameters.rtcp || {}).cname || `cname-${Date.now()}`;
    const ssrcs = [];
    const ssrcGroups = [];
    // Allocate a unique 32-bit SSRC that doesn't collide with any
    // previously-stamped SSRC in this answer. Chrome rejects answers with
    // duplicate a=ssrc IDs across m-lines (INVALID_PARAMETER), so if a
    // producer-list race surfaces the same encoding twice we remap to a
    // fresh random ID rather than emit a malformed SDP.
    const allocSsrc = (preferred) => {
      let s = preferred;
      while (s == null || usedSsrcs.has(s)) {
        s = (crypto.randomBytes(4).readUInt32BE(0) >>> 0) || 1;
      }
      usedSsrcs.add(s);
      return s;
    };
    if (enc0.ssrc) {
      const primarySsrc = allocSsrc(enc0.ssrc);
      ssrcs.push({ id: primarySsrc, attribute: 'cname', value: cname });
      if (enc0.rtx && enc0.rtx.ssrc) {
        const rtxSsrcVal = allocSsrc(enc0.rtx.ssrc);
        ssrcs.push({ id: rtxSsrcVal, attribute: 'cname', value: cname });
        ssrcGroups.push({ semantics: 'FID', ssrcs: `${primarySsrc} ${rtxSsrcVal}` });
      }
    }

    // Simulcast (RFC 8853): a publisher that offers `a=rid:<id> send` layers
    // and `a=simulcast:send <ids>` only sends them all when the answer
    // accepts them with the matching `recv` lines. Without these Chrome
    // falls back to a single encoding and every subscriber gets full
    // resolution whatever their tile (the chat call shelf audit, B5).
    // Echo exactly the rids the producer was built with, lowest first.
    const encodingRids = (producer.rtpParameters.encodings || [])
      .map((e) => e && e.rid)
      .filter((r) => typeof r === 'string' && r.length > 0);
    const simulcastAnswer = encodingRids.length > 1
      ? {
        rids: encodingRids.map((id) => ({ id, direction: 'recv' })),
        simulcast: { dir1: 'recv', list1: encodingRids.join(';') },
      }
      : null;

    const mediaSection = {
      type: offerM.type,
      port: 9,
      protocol: offerM.protocol || 'UDP/TLS/RTP/SAVPF',
      payloads,
      connection: { version: 4, ip: '0.0.0.0' },
      rtcp: { port: 9, netType: 'IN', ipVer: 4, address: '0.0.0.0' },
      iceUfrag: iceParameters.usernameFragment,
      icePwd: iceParameters.password,
      candidates: iceCandidates.map((c, idx) => {
        const cand = {
          foundation: String(idx + 1),
          component: c.component || 1,
          transport: c.protocol,
          priority: c.priority,
          ip: c.ip,
          port: c.port,
          type: c.type,
        };
        if (c.protocol === 'tcp') cand.tcptype = c.tcpType || 'passive';
        return cand;
      }),
      endOfCandidates: 'end-of-candidates',
      fingerprint: (() => {
        const fps = dtlsParameters.fingerprints || [];
        const priority = ['sha-512', 'sha-384', 'sha-256', 'sha-224', 'sha-1'];
        const chosen = priority.map(p => fps.find(f => f.algorithm === p)).find(Boolean) || fps[0];
        return { type: chosen.algorithm, hash: chosen.value };
      })(),
      setup: dtlsParameters.role === 'client' ? 'active' : 'passive',
      mid: producer.rtpParameters.mid,
      direction: 'recvonly',
      rtcpMux: 'rtcp-mux',
      rtcpRsize: 'rtcp-rsize',
      // msid is INTENTIONALLY OMITTED here — we inject it via post-process
      // below. Reason: participantIds for the screen-share publisher are
      // formatted as `${basePid}:screen`, but sdp-transform's grammar
      // declares msid as /^msid:([\w-]+)(?: ([\w-]+))?/ — `\w-` excludes
      // `:`, so a colon in the id either crashes the writer or causes
      // downstream parsers to truncate the id at the first `:` (subscriber
      // sees `msid="hank"` instead of `hank:screen`, screen-share tracks
      // bucket under the camera tile, and spotlight switching breaks).
      // The hangout client's onTrack RELIES on `msid.includes(':')` to
      // route screen producers to the parallel-WHEP path, so we MUST
      // preserve the `:` literally. Bypassing sdp-transform for this
      // single attribute is the surgical fix; the rest of the SDP
      // structure benefits from grammar enforcement.
      rtp,
      fmtp,
      rtcpFb,
      ext,
      ssrcs: ssrcs.length ? ssrcs : undefined,
      ssrcGroups: ssrcGroups.length ? ssrcGroups : undefined,
      ...(simulcastAnswer || {})
    };
    mediaSections.push(mediaSection);
    // Stash the msid line for post-write injection. participantId may
    // contain `:` (screen-share publishers use `${basePid}:screen`),
    // which sdp-transform's writer grammar cannot represent.
    if (producer.participantId && mediaSection.mid != null) {
      const trackId = producer.rtpParameters.mid || crypto.randomUUID();
      msidByMid.set(String(mediaSection.mid), `${producer.participantId} ${trackId}`);
    }
  }

  // BUNDLE mids must all be defined non-empty strings. If any section is
  // missing a mid the group line becomes `a=group:BUNDLE 0 undefined 2`,
  // which Chrome rejects (`Failed to parse mid attribute`) and tears the
  // whole answer down. Defend by filtering — losing one m-line is far
  // better than losing the whole answer.
  const bundleMids = mediaSections
    .map(m => m.mid)
    .filter(mid => mid != null && String(mid).length > 0)
    .map(String)
    .join(' ');

  const answer = {
    version: 0,
    origin: {
      username: '-',
      sessionId: Date.now(),
      sessionVersion: 0,
      netType: 'IN',
      ipVer: 4,
      address: '0.0.0.0'
    },
    name: '-',
    timing: { start: 0, stop: 0 },
    groups: [{ type: 'BUNDLE', mids: bundleMids }],
    msidSemantic: { semantic: 'WMS', token: '*' },
    media: mediaSections
  };

  const written = sdpTransform.write(answer);
  return injectMsidLines(written, msidByMid);
}

// Walk the written SDP and inject an `a=msid:<streamId> <trackId>` line
// after each m-line's `a=mid:<mid>`. Bypasses sdp-transform's writer
// grammar, which restricts the streamId to `[\w-]+` and cannot encode
// `:` (used by our `${basePid}:screen` publisher pid convention).
function injectMsidLines(sdp, msidByMid) {
  if (!msidByMid || msidByMid.size === 0) return sdp;
  // sdpTransform.write() always emits CRLF line breaks and a trailing
  // CRLF. split(/\r?\n/) leaves an empty final element representing
  // that trailing terminator — we preserve it by re-joining with '\r\n'.
  const lines = sdp.split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    out.push(line);
    if (line.startsWith('a=mid:')) {
      const mid = line.slice('a=mid:'.length).trim();
      const payload = msidByMid.get(mid);
      if (payload) {
        // Emit immediately after the mid line so the msid line sits in
        // the conventional order (mid → msid → direction → rtp).
        out.push(`a=msid:${payload}`);
      }
    }
  }
  return out.join('\r\n');
}

module.exports = { parseOffer, buildAnswer, negotiateProducerRtpParameters };
