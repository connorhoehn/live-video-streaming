// POST /api/test/egress
// Body: { producerId, targetIp, targetPort }
// Creates a PlainTransport connected to targetIp:targetPort, creates a Consumer
// pulling from producerId. RTP starts flowing immediately (paused: false).

const ANNOUNCED_IP = process.env.MESH_ANNOUNCED_IP || '127.0.0.1';

const log = require('../../log').child({ subsystem: 'api-test' });

module.exports = ({ router, transportManager }) => async (req, res) => {
  try {
    const { producerId, targetIp, targetPort } = req.body;
    if (!producerId || !targetIp || !targetPort) {
      return res.status(400).json({ error: 'Missing producerId/targetIp/targetPort' });
    }

    const transport = await router.createPlainTransport({
      listenInfo: {
        protocol: 'udp',
        ip: '0.0.0.0',
        announcedAddress: ANNOUNCED_IP
      },
      rtcpMux: true,
      comedia: false
    });

    await transport.connect({ ip: targetIp, port: Number(targetPort) });

    const consumer = await transport.consume({
      producerId,
      rtpCapabilities: router.rtpCapabilities,
      paused: false
    });

    transportManager.transports.set(transport.id, {
      transport, type: 'plain-egress', createdAt: new Date()
    });

    res.json({
      transportId: transport.id,
      consumerId: consumer.id,
      kind: consumer.kind,
      rtpParameters: consumer.rtpParameters
    });
  } catch (err) {
    log.error({ err: err.message }, 'egress failed');
    res.status(500).json({ error: err.message });
  }
};
