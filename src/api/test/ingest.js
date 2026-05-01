// POST /api/test/ingest
// Body: { roomId, participantId }
// Creates a comedia PlainTransport, registers a video Producer with hardcoded
// VP8 RTP params (PT=100, SSRC=11111111). Returns { producerId, rtpPort }.
// FFmpeg pushes RTP at the returned port; mesh fan-out fires automatically.

const PAYLOAD_TYPE = 100;
const SSRC = 11111111;
const ANNOUNCED_IP = process.env.MESH_ANNOUNCED_IP || '127.0.0.1';

const log = require('../../log').child({ subsystem: 'api-test' });

module.exports = ({ router, roomManager, transportManager, meshPipeManager, recordingManager, thumbnailManager, streamEventsHub }) => async (req, res) => {
  try {
    const { roomId, participantId } = req.body;
    if (!roomId || !participantId) {
      return res.status(400).json({ error: 'Missing roomId or participantId' });
    }

    let room = roomManager.getRoom(roomId);
    if (!room) room = await roomManager.createRoom({ roomId });
    if (!room.participants.has(participantId)) {
      room.participants.set(participantId, {
        id: participantId,
        transports: new Map(),
        producers: new Map(),
        consumers: new Map(),
        metadata: { username: participantId, isPiped: false }
      });
    }

    const transport = await router.createPlainTransport({
      listenInfo: {
        protocol: 'udp',
        ip: '0.0.0.0',
        announcedAddress: ANNOUNCED_IP
      },
      rtcpMux: true,
      comedia: true
    });

    const producer = await transport.produce({
      kind: 'video',
      rtpParameters: {
        codecs: [{
          mimeType: 'video/VP8',
          payloadType: PAYLOAD_TYPE,
          clockRate: 90000
        }],
        encodings: [{ ssrc: SSRC }]
      }
    });

    transportManager.transports.set(transport.id, {
      transport, type: 'plain-ingest', createdAt: new Date(), roomId, participantId
    });
    if (!transport.appData) transport.appData = {};
    if (!transport.appData.producers) transport.appData.producers = new Map();
    transport.appData.producers.set(producer.id, producer);

    room.participants.get(participantId).producers.set(producer.id, {
      id: producer.id, kind: 'video', isPiped: false
    });

    if (meshPipeManager) {
      meshPipeManager.fanOutProducer({ producer, roomId, participantId })
        .catch(err => log.error({ err: err.message }, 'fan-out failed'));
    }
    if (streamEventsHub) {
      streamEventsHub.emit(roomId, 'producer.added', {
        producerId: producer.id, kind: 'video', participantId, isPiped: false
      });
      if (producer.observer) {
        producer.observer.once('close', () => {
          streamEventsHub.emit(roomId, 'producer.removed', {
            producerId: producer.id, kind: 'video', participantId
          });
        });
      }
    }
    if (recordingManager) {
      recordingManager.startRecording(roomId)
        .catch(err => { if (err && err.code !== 'NO_PRODUCERS') log.error({ err: err.message }, 'recording start failed'); });
    }
    if (thumbnailManager) {
      thumbnailManager.ensureChannel(roomId)
        .catch(err => { if (err && err.code !== 'NO_PRODUCERS') log.error({ err: err.message }, 'thumbnail start failed'); });
    }

    res.json({
      transportId: transport.id,
      producerId: producer.id,
      rtpPort: transport.tuple.localPort,
      announcedIp: ANNOUNCED_IP,
      payloadType: PAYLOAD_TYPE,
      ssrc: SSRC
    });
  } catch (err) {
    log.error({ err: err.message }, 'ingest failed');
    res.status(500).json({ error: err.message });
  }
};
