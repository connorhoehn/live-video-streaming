/**
 * SYNTHETIC WHIP offer SDPs for codec-negotiation tests.
 *
 * These were written from knowledge of what each client offers, NOT captured
 * from a live session. They reproduce the parts that matter for codec
 * negotiation (m-line payload order, rtpmap/fmtp/rtx pairing, profile ids);
 * ICE/DTLS values are placeholders. Replace with real captures when a
 * browser/OBS publish can be recorded.
 *
 *   SAFARI      Safari 17-style: H264 Constrained High (640c1f) first, then
 *               Constrained Baseline (42e01f), packetization-mode 0 variants,
 *               VP8, VP9 profile 0.
 *   OBS         OBS 30 WHIP output (libdatachannel): opus + a single H264
 *               42e01f packetization-mode 1, no rtx.
 *   HIGH_FIRST  An encoder that leads with H264 High 4.0 (640028 — an id
 *               made only of decimal digits), e.g. an FFmpeg/GStreamer
 *               WHIP sender configured for High profile.
 *   VP9_FIRST   Chrome with VP9 profile 0 preferred (setCodecPreferences).
 *   CHROME      Chrome default order: VP8 first.
 *   UNSUPPORTED Only codecs the router does not register (H265, AV1).
 */

'use strict';

const FINGERPRINT = 'sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';

function session(mids) {
  return [
    'v=0',
    'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mids}`,
    'a=extmap-allow-mixed',
    'a=msid-semantic: WMS *',
  ];
}

function transportLines(mid) {
  return [
    'c=IN IP4 0.0.0.0',
    'a=rtcp:9 IN IP4 0.0.0.0',
    'a=ice-ufrag:sYnT',
    'a=ice-pwd:syntheticicepassword0123',
    'a=ice-options:trickle',
    `a=fingerprint:${FINGERPRINT}`,
    'a=setup:actpass',
    `a=mid:${mid}`,
  ];
}

function opusSection(mid, ssrc) {
  return [
    'm=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126',
    ...transportLines(mid),
    'a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level',
    'a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
    'a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid',
    'a=sendonly',
    'a=rtcp-mux',
    'a=rtpmap:111 opus/48000/2',
    'a=rtcp-fb:111 transport-cc',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'a=rtpmap:63 red/48000/2',
    'a=fmtp:63 111/111',
    'a=rtpmap:9 G722/8000',
    'a=rtpmap:0 PCMU/8000',
    'a=rtpmap:8 PCMA/8000',
    'a=rtpmap:13 CN/8000',
    'a=rtpmap:110 telephone-event/48000',
    'a=rtpmap:126 telephone-event/8000',
    `a=ssrc:${ssrc} cname:synthetic-cname`,
  ];
}

const VIDEO_FB = (pt) => [
  `a=rtcp-fb:${pt} goog-remb`,
  `a=rtcp-fb:${pt} transport-cc`,
  `a=rtcp-fb:${pt} ccm fir`,
  `a=rtcp-fb:${pt} nack`,
  `a=rtcp-fb:${pt} nack pli`,
];

function videoSection(mid, codecs, { ssrc = 3001, rtxSsrc = 3002 } = {}) {
  // codecs: [{ pt, name, fmtp?, rtxPt? }]
  const pts = [];
  const lines = [];
  for (const c of codecs) {
    pts.push(c.pt);
    lines.push(`a=rtpmap:${c.pt} ${c.name}/90000`);
    lines.push(...VIDEO_FB(c.pt));
    if (c.fmtp) lines.push(`a=fmtp:${c.pt} ${c.fmtp}`);
    if (c.rtxPt != null) {
      pts.push(c.rtxPt);
      lines.push(`a=rtpmap:${c.rtxPt} rtx/90000`);
      lines.push(`a=fmtp:${c.rtxPt} apt=${c.pt}`);
    }
  }
  const hasRtx = codecs.some(c => c.rtxPt != null);
  return [
    `m=video 9 UDP/TLS/RTP/SAVPF ${pts.join(' ')}`,
    ...transportLines(mid),
    'a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
    'a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid',
    'a=sendonly',
    'a=rtcp-mux',
    'a=rtcp-rsize',
    ...lines,
    ...(hasRtx ? [`a=ssrc-group:FID ${ssrc} ${rtxSsrc}`] : []),
    `a=ssrc:${ssrc} cname:synthetic-cname`,
    ...(hasRtx ? [`a=ssrc:${rtxSsrc} cname:synthetic-cname`] : []),
  ];
}

function sdp(sections, mids) {
  return [...session(mids), ...sections.flat()].join('\r\n') + '\r\n';
}

const H264 = (profile, mode) => `level-asymmetry-allowed=1;packetization-mode=${mode};profile-level-id=${profile}`;

const SAFARI = sdp([
  opusSection(0, 1001),
  videoSection(1, [
    { pt: 96, name: 'H264', fmtp: H264('640c1f', 1), rtxPt: 97 },
    { pt: 98, name: 'H264', fmtp: H264('42e01f', 1), rtxPt: 99 },
    { pt: 100, name: 'H264', fmtp: H264('640c1f', 0), rtxPt: 101 },
    { pt: 127, name: 'H264', fmtp: H264('42e01f', 0), rtxPt: 125 },
    { pt: 104, name: 'VP8', rtxPt: 105 },
    { pt: 106, name: 'VP9', fmtp: 'profile-id=0', rtxPt: 107 },
  ]),
], '0 1');

const OBS = [
  ...session('0 1'),
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  ...transportLines(0),
  'a=sendonly',
  'a=rtcp-mux',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;maxaveragebitrate=96000;stereo=1;sprop-stereo=1;useinbandfec=1',
  'a=ssrc:4101 cname:obs-cname',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  ...transportLines(1),
  'a=sendonly',
  'a=rtcp-mux',
  'a=rtpmap:96 H264/90000',
  'a=rtcp-fb:96 nack',
  'a=rtcp-fb:96 nack pli',
  'a=rtcp-fb:96 goog-remb',
  'a=fmtp:96 profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1',
  'a=ssrc:4102 cname:obs-cname',
].join('\r\n') + '\r\n';

const HIGH_FIRST = sdp([
  videoSection(0, [
    { pt: 102, name: 'H264', fmtp: H264('640028', 1), rtxPt: 103 },
    { pt: 96, name: 'VP8', rtxPt: 97 },
  ]),
], '0');

const VP9_FIRST = sdp([
  videoSection(0, [
    { pt: 98, name: 'VP9', fmtp: 'profile-id=0', rtxPt: 99 },
    { pt: 100, name: 'VP9', fmtp: 'profile-id=2', rtxPt: 101 },
    { pt: 96, name: 'VP8', rtxPt: 97 },
  ]),
], '0');

const CHROME = sdp([
  opusSection(0, 1001),
  videoSection(1, [
    { pt: 96, name: 'VP8', rtxPt: 97 },
    { pt: 98, name: 'VP9', fmtp: 'profile-id=0', rtxPt: 99 },
    { pt: 100, name: 'VP9', fmtp: 'profile-id=2', rtxPt: 101 },
    { pt: 103, name: 'H264', fmtp: H264('42001f', 1), rtxPt: 104 },
    { pt: 109, name: 'H264', fmtp: H264('42e01f', 1), rtxPt: 114 },
    { pt: 117, name: 'H264', fmtp: H264('4d001f', 1), rtxPt: 118 },
    { pt: 119, name: 'H264', fmtp: H264('64001f', 1), rtxPt: 120 },
  ]),
], '0 1');

const UNSUPPORTED = sdp([
  videoSection(0, [
    { pt: 49, name: 'H265', fmtp: 'level-id=93;profile-id=1;tier-flag=0;tx-mode=SRST', rtxPt: 50 },
    { pt: 45, name: 'AV1', fmtp: 'level-idx=5;profile=0;tier=0', rtxPt: 46 },
  ]),
], '0');

module.exports = { SAFARI, OBS, HIGH_FIRST, VP9_FIRST, CHROME, UNSUPPORTED };
