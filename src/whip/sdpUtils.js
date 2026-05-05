// Minimal SDP <-> mediasoup translation for WHIP/WHEP.
// Supports single audio (opus) + single video (VP8/H264) m-lines.
// Not a generic implementation — assumes one ssrc per m-line (+ optional rtx),
// rtcp-mux, BUNDLE, and DTLS-SRTP.

const sdpTransform = require('sdp-transform');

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

// Map SDP a=setup to mediasoup DTLS role.
//   offer: active   → we wait → mediasoup 'server'
//   offer: passive  → we initiate → mediasoup 'client'
//   offer: actpass  → either; we pick 'server' (let peer initiate)
function dtlsRoleFromOffer(setup) {
  if (setup === 'active') return 'server';
  if (setup === 'passive') return 'client';
  return 'server';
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
  const rtpToCodec = new Map();
  for (const r of media.rtp || []) rtpToCodec.set(r.payload, r);
  const fmtpByPt = new Map();
  for (const f of media.fmtp || []) fmtpByPt.set(f.payload, f.config);
  const fbByPt = new Map();
  for (const f of media.rtcpFb || []) {
    if (!fbByPt.has(f.payload)) fbByPt.set(f.payload, []);
    fbByPt.get(f.payload).push({ type: f.type, parameter: f.subtype || '' });
  }

  // Pick the first non-rtx media codec, plus its rtx if any.
  let mainPt = null;
  let rtxPt = null;
  for (const r of media.rtp || []) {
    if (/rtx/i.test(r.codec)) continue;
    mainPt = r.payload;
    break;
  }
  if (mainPt == null) throw new Error('no usable codec in m-line');
  for (const r of media.rtp || []) {
    if (/rtx/i.test(r.codec)) {
      const cfg = fmtpByPt.get(r.payload) || '';
      if (cfg.includes(`apt=${mainPt}`)) { rtxPt = r.payload; break; }
    }
  }

  const mainRtp = rtpToCodec.get(mainPt);
  const main = {
    mimeType: `${media.type}/${mainRtp.codec}`,
    payloadType: mainPt,
    clockRate: mainRtp.rate,
    parameters: parseFmtp(fmtpByPt.get(mainPt) || ''),
    rtcpFeedback: fbByPt.get(mainPt) || []
  };
  if (media.type === 'audio' && mainRtp.encoding) main.channels = Number(mainRtp.encoding);
  codecs.push(main);

  if (rtxPt != null) {
    codecs.push({
      mimeType: `${media.type}/rtx`,
      payloadType: rtxPt,
      clockRate: mainRtp.rate,
      parameters: { apt: mainPt },
      rtcpFeedback: []
    });
  }

  // SSRCs
  const ssrcMap = new Map();
  for (const s of media.ssrcs || []) {
    if (!ssrcMap.has(s.id)) ssrcMap.set(s.id, {});
    if (s.attribute === 'cname') ssrcMap.get(s.id).cname = s.value;
  }
  let primarySsrc = null;
  let rtxSsrc = null;
  for (const g of media.ssrcGroups || []) {
    if (g.semantics === 'FID') {
      const [a, b] = g.ssrcs.split(' ').map(Number);
      primarySsrc = a; rtxSsrc = b; break;
    }
  }
  if (!primarySsrc) {
    primarySsrc = [...ssrcMap.keys()][0];
  }
  const cname = (ssrcMap.get(primarySsrc) || {}).cname || `cname-${primarySsrc}`;

  const encoding = { ssrc: primarySsrc };
  if (rtxSsrc) encoding.rtx = { ssrc: rtxSsrc };

  // Header extensions — mediasoup only accepts a known allowlist; Chrome/Pion
  // offer extras like video-content-type, video-timing, color-space that
  // mediasoup rejects with "invalid RtpHeaderExtensionUri". Filter to the set
  // mediasoup recognizes (mediasoup/worker/include/RTC/RtpDictionaries.hpp).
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
  const headerExtensions = (media.ext || [])
    .filter(e => SUPPORTED_HDR_EXTS.has(e.uri))
    .map(e => ({ uri: e.uri, id: e.value, encrypt: false, parameters: {} }));

  return {
    mid: String(mid),
    codecs,
    headerExtensions,
    encodings: [encoding],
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
    out[k] = isNaN(Number(v)) ? v : Number(v);
  }
  return out;
}

function fmtpString(params) {
  return Object.entries(params || {})
    .map(([k, v]) => v === true ? k : `${k}=${v}`)
    .join(';');
}

// Maximum allowed SDP size: 64KB. Rejects oversized payloads before parsing.
const MAX_SDP_SIZE = 64 * 1024;

// Parse a WHIP offer. Returns { dtlsParameters, mediaPlans: [{ kind, mid, rtpParameters }] }
// Throws descriptive errors on invalid input (caught by callers to return 400).
function parseOffer(sdp) {
  // Size check: reject oversized SDP to prevent DoS via large payloads
  if (!sdp || typeof sdp !== 'string') {
    const err = new Error('SDP must be a non-empty string');
    err.code = 'SDP_INVALID';
    throw err;
  }
  if (Buffer.byteLength(sdp, 'utf8') > MAX_SDP_SIZE) {
    const err = new Error(`SDP exceeds maximum allowed size of ${MAX_SDP_SIZE} bytes`);
    err.code = 'SDP_TOO_LARGE';
    throw err;
  }

  // Parse with try/catch for malformed SDP
  let parsed;
  try {
    parsed = sdpTransform.parse(sdp);
  } catch (parseErr) {
    const err = new Error(`SDP parse failed: ${parseErr.message}`);
    err.code = 'SDP_PARSE_ERROR';
    throw err;
  }

  // Validate parsed structure
  if (!parsed || typeof parsed !== 'object') {
    const err = new Error('SDP parse produced invalid result');
    err.code = 'SDP_PARSE_ERROR';
    throw err;
  }
  if (!Array.isArray(parsed.media) || parsed.media.length === 0) {
    const err = new Error('SDP must contain at least one media section (m-line)');
    err.code = 'SDP_NO_MEDIA';
    throw err;
  }

  // Validate each media section has expected structure
  for (let i = 0; i < parsed.media.length; i++) {
    const m = parsed.media[i];
    if (!m || typeof m !== 'object') {
      const err = new Error(`SDP media section ${i} is malformed`);
      err.code = 'SDP_INVALID_MEDIA';
      throw err;
    }
    if (!m.type || (m.type !== 'audio' && m.type !== 'video' && m.type !== 'application')) {
      const err = new Error(`SDP media section ${i} has unsupported type: ${m.type || 'undefined'}`);
      err.code = 'SDP_INVALID_MEDIA';
      throw err;
    }
  }

  const dtlsParameters = extractDtlsParameters(parsed);
  const iceParameters = pickIce(parsed.media[0] || {});
  const mediaPlans = [];
  let midCounter = 0;
  for (const m of parsed.media || []) {
    if (m.type !== 'audio' && m.type !== 'video') continue;
    const mid = m.mid != null ? String(m.mid) : String(midCounter);
    midCounter += 1;
    // Detect screen share via a=content:slides (RFC 8843)
    const content = m.content || null;
    const isScreen = content === 'slides' || content === 'screen';
    mediaPlans.push({
      kind: m.type,
      mid,
      rtpParameters: buildRtpParameters(m, mid),
      payloads: (m.payloads || '').toString(),
      source: isScreen ? 'screen' : (m.type === 'video' ? 'camera' : 'microphone'),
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

  for (let i = 0; i < parsedOffer.media.length; i++) {
    const offerM = parsedOffer.media[i];
    const producer = producers[i];
    if (!producer) continue;
    const mainCodec = producer.rtpParameters.codecs.find(c => !/rtx/i.test(c.mimeType));
    const rtxCodec = producer.rtpParameters.codecs.find(c => /rtx/i.test(c.mimeType));

    // The answer MUST use the offer's payload types. Chrome's depacketizer is
    // bound to the PT from the offer; if we use mediasoup's consumer PT, Chrome
    // routes the packets to the wrong codec (e.g. interprets VP8 as RTX).
    // Find the offer's PT for the same codec name.
    const codecName = mainCodec.mimeType.split('/')[1].toLowerCase();
    const offerMainRtp = (offerM.rtp || []).find(r => r.codec.toLowerCase() === codecName);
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
    if (enc0.ssrc) {
      ssrcs.push({ id: enc0.ssrc, attribute: 'cname', value: cname });
      if (enc0.rtx && enc0.rtx.ssrc) {
        ssrcs.push({ id: enc0.rtx.ssrc, attribute: 'cname', value: cname });
        ssrcGroups.push({ semantics: 'FID', ssrcs: `${enc0.ssrc} ${enc0.rtx.ssrc}` });
      }
    }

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
      rtp,
      fmtp,
      rtcpFb,
      ext,
      ssrcs: ssrcs.length ? ssrcs : undefined,
      ssrcGroups: ssrcGroups.length ? ssrcGroups : undefined
    };
    mediaSections.push(mediaSection);
  }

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
    groups: [{ type: 'BUNDLE', mids: mediaSections.map(m => m.mid).join(' ') }],
    msidSemantic: { semantic: 'WMS', token: '*' },
    media: mediaSections
  };

  return sdpTransform.write(answer);
}

module.exports = { parseOffer, buildAnswer };
