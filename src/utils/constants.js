exports.NODE_ID = process.env.NODE_ID || 'sfu1';
exports.PORT = parseInt(process.env.PORT || '3001', 10);
exports.HOST = process.env.HOST || 'localhost';
exports.COORDINATOR_URL = process.env.COORDINATOR_URL || 'http://localhost:4000';
exports.SIGNALING_SERVER = process.env.SIGNALING_SERVER || 'http://localhost:3000';

// HTTP response header names used by the channel-router endpoints
// (/api/route/:arn, /api/cluster/topology). Centralized so the
// SDK/gateway and the route handlers can match on a single string.
exports.LVS_OWNER_NODE_HEADER = 'X-LVS-Owner-Node';
exports.LVS_LEASE_EXPIRES_HEADER = 'X-LVS-Lease-Expires';
exports.SFU_NODE_HEADER = 'X-SFU-Node';
exports.SFU_OWNER_HEADER = 'X-Sfu-Owner';

// Cross-origin headers the SFU writes that the gateway/SDK must be able
// to read. Mounted in app.js via `cors({ exposedHeaders })`. Missing any
// of these silently strips the header from cross-origin JS (browsers
// receive but hide the value) — the original ghost-participant bug was
// Location/ETag being dropped here. New headers added below must also
// land in this list or the corresponding client codepath dies silently.
exports.CORS_EXPOSED_HEADERS = [
  'Location',
  'ETag',
  'Retry-After',
  exports.SFU_NODE_HEADER,
  exports.SFU_OWNER_HEADER,
  exports.LVS_OWNER_NODE_HEADER,
  exports.LVS_LEASE_EXPIRES_HEADER,
];

// Placement-aware claim (D1) — hub#1365.
//
// When LVS_PLACEMENT_AWARE_CLAIM is on, ChannelRouter.claim() consults the
// peer-load gossip map BEFORE racing the Redis lease. If the composite-load
// gap between this pod and the least-loaded peer exceeds REDIRECT_MARGIN
// (as a fraction of self's score), the claim short-circuits with
// `{owned:false, redirect:<bestNodeId>}` so the WHIP handler proxies the
// SDP exchange to that peer instead of squatting locally.
//
// Hop cap (MAX_PLACEMENT_HOPS) prevents redirect loops if two pods
// disagree about the placement winner — the second hop forces a local
// claim regardless. Header (PLACEMENT_HOP_HEADER) carries the running
// hop count between pods.
exports.PLACEMENT_HOP_HEADER = 'X-Sfu-Placement-Hop';
// Default 0.15 → only redirect when the peer is ≥15% less loaded than us.
// Smaller margins thrash on near-equal pods; larger margins stop
// rebalancing too aggressively. Tunable via env without a redeploy.
exports.REDIRECT_MARGIN = (() => {
  const raw = parseFloat(process.env.LVS_PLACEMENT_REDIRECT_MARGIN);
  return Number.isFinite(raw) && raw > 0 ? raw : 0.15;
})();
// Cap at 1 — at most one redirect hop. If the chosen peer ALSO thinks
// it shouldn't own the channel, fall through to its local claim path
// rather than ping-pong; better one suboptimal placement than a
// redirect loop bouncing the WHIP across the cluster.
exports.MAX_PLACEMENT_HOPS = (() => {
  const raw = parseInt(process.env.LVS_PLACEMENT_MAX_HOPS, 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 1;
})();
// Reader for the flag — kept as a function so changing the env var at
// runtime in tests Just Works without re-requiring the constants module.
exports.isPlacementAwareClaimEnabled = () =>
  String(process.env.LVS_PLACEMENT_AWARE_CLAIM || '').toLowerCase() === 'true';

// MediaSoup configuration
exports.createMediasoupConfig = () => {
  const portOffset = (exports.PORT - 3000) * 1000;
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
      // 2026-06-03 — see app.js + TransportManager.js for the full
      // consumer-side BWE-collapse rationale. Producer ingress bumped
      // 1.5Mbps→5Mbps; minOutgoing/maxOutgoing pinned on the consumer
      // transport in TransportManager.createConsumerTransport().
      maxIncomingBitrate: 5000000,
      // 2026-06-03 — bumped 1Mbps→2.5Mbps so a fresh WHEP consumer doesn't
      // sit behind mediasoup's transport-cc BWE warmup. The estimator starts
      // at this floor and only ramps when REMB/twcc evidence rolls in — for
      // a single-publisher hangout on a clean loopback we want to ship at
      // the publisher's true encoder bitrate (~1.2Mbps for 720p VP8) from
      // frame zero. Without this bump, the first ~1-3s after consume can
      // see the SFU throttle the forwarding rate below the publisher's
      // produce rate, dropping the keyframe packets the browser needs to
      // exit its "muted" state.
      initialAvailableOutgoingBitrate: 2500000,
      minimumAvailableOutgoingBitrate: 600000,
      // 2026-06-03 — hard floor + ceiling on the consumer transport's
      // outgoing rate. Applied via setMinOutgoingBitrate /
      // setMaxOutgoingBitrate in TransportManager.createConsumerTransport.
      // Pins fanout above transport-cc's collapsed-on-loopback estimate.
      minOutgoingBitrate: 2000000,
      maxOutgoingBitrate: 5000000,
      enableUdp: true,
      enableTcp: true,
      preferUdp: true
    }
  };
};
