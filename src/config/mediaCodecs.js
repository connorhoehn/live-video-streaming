/**
 * Authoritative MediaSoup media codec definitions.
 *
 * IMPORTANT: The preferredPayloadType values are pinned and must NOT be changed.
 * They ensure consistent RTP payload type negotiation across all nodes in the
 * cluster. Changing them will break interop with existing clients and pipe
 * transports.
 *
 *   VP8  = 96
 *   opus = 111
 *   VP9  = 98
 *   H264 = 107
 */

const mediaCodecs = [
  {
    kind: 'audio',
    mimeType: 'audio/opus',
    preferredPayloadType: 111,
    clockRate: 48000,
    channels: 2
  },
  {
    kind: 'video',
    mimeType: 'video/VP8',
    preferredPayloadType: 96,
    clockRate: 90000,
    parameters: { 'x-google-start-bitrate': 1000 }
  },
  {
    kind: 'video',
    mimeType: 'video/VP9',
    preferredPayloadType: 98,
    clockRate: 90000,
    parameters: { 'profile-id': 2, 'x-google-start-bitrate': 1000 }
  },
  {
    kind: 'video',
    mimeType: 'video/h264',
    preferredPayloadType: 107,
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '4d0032',
      'level-asymmetry-allowed': 1,
      'x-google-start-bitrate': 1000
    }
  }
];

module.exports = mediaCodecs;
