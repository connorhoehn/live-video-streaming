const log = require('../log').child({ subsystem: 'manager' });
/**
 * Configuration Manager for MediaSoup SFU
 * Handles environment variables and MediaSoup configuration
 */

// Environment variables with defaults
const NODE_ID = process.env.NODE_ID || 'sfu1';
const PORT = process.env.PORT || 3001;
const SIGNALING_SERVER = process.env.SIGNALING_SERVER || 'http://localhost:3000';
const COORDINATOR_URL = process.env.COORDINATOR_URL || 'http://localhost:4000';

// Validate environment variables
const validateEnvironment = () => {
  const portNum = parseInt(PORT);
  if (isNaN(portNum) || portNum < 3000 || portNum > 4000) {
    throw new Error(`Invalid PORT: ${PORT}. Must be between 3000-4000`);
  }
  
  if (!NODE_ID || NODE_ID.trim() === '') {
    throw new Error('NODE_ID is required');
  }
  
  log.info(`🔧 Initializing ${NODE_ID} on port ${PORT}`);
};

// MediaSoup configuration with dynamic port ranges
const createMediasoupConfig = () => {
  const portOffset = (parseInt(PORT) - 3000) * 1000;
  return {
    worker: {
      rtcMinPort: Math.max(10000 + portOffset, 10000),
      rtcMaxPort: Math.min(10000 + portOffset + 999, 65535),
      logLevel: process.env.DEBUG ? 'debug' : 'warn',
      logTags: [
        'info',
        'ice',
        'dtls',
        'rtp',
        'srtp',
        'rtcp'
      ]
    },
    router: {
      mediaCodecs: [
        {
          kind: 'audio',
          mimeType: 'audio/opus',
          clockRate: 48000,
          channels: 2
        },
        {
          kind: 'video',
          mimeType: 'video/VP8',
          clockRate: 90000,
          parameters: {
            'x-google-start-bitrate': 1000
          }
        },
        {
          kind: 'video',
          mimeType: 'video/VP9',
          clockRate: 90000,
          parameters: {
            'profile-id': 2,
            'x-google-start-bitrate': 1000
          }
        },
        {
          kind: 'video',
          mimeType: 'video/h264',
          clockRate: 90000,
          parameters: {
            'packetization-mode': 1,
            'profile-level-id': '4d0032',
            'level-asymmetry-allowed': 1,
            'x-google-start-bitrate': 1000
          }
        }
      ]
    },
    webRtcTransport: {
      listenIps: [
        {
          ip: '0.0.0.0',
          announcedIp: process.env.MEDIASOUP_ANNOUNCED_IP || '127.0.0.1'
        }
      ],
      // 2026-06-03 — bumped 1.5Mbps→5Mbps. See constants.js + app.js +
      // TransportManager.js for the consumer-side BWE collapse this
      // defends against. min/max OutgoingBitrate below pin the WHEP
      // consumer fanout above mediasoup's collapsed-on-loopback estimate.
      maxIncomingBitrate: 5000000,
      // 2026-06-03 — see constants.js: bumped 1Mbps→2.5Mbps so fresh WHEP
      // consumers skip mediasoup's transport-cc BWE warmup. The first ~1-3s
      // of forwarding can otherwise sit below the publisher's produce rate,
      // dropping keyframe packets and stranding the browser in muted state.
      initialAvailableOutgoingBitrate: 2500000,
      minimumAvailableOutgoingBitrate: 600000,
      // 2026-06-03 — consumer-side BWE floor/ceiling. Applied via
      // setMinOutgoingBitrate / setMaxOutgoingBitrate in
      // TransportManager.createConsumerTransport. Load-bearing for the
      // loopback-TCP fanout collapse documented in TransportManager.js.
      minOutgoingBitrate: 2000000,
      maxOutgoingBitrate: 5000000,
      enableUdp: true,
      enableTcp: true,
      preferUdp: true
    }
  };
};

module.exports = {
  NODE_ID,
  PORT,
  SIGNALING_SERVER,
  COORDINATOR_URL,
  validateEnvironment,
  createMediasoupConfig
};
