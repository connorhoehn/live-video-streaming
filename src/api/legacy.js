const express = require('express');
const router = express.Router();

const createProducerTransport = require('./transports/createProducerTransport');
const createConsumerTransport = require('./transports/createConsumerTransport');
const connectTransport = require('./transports/connectTransport');
const produce = require('./transports/produce');
const consume = require('./transports/consume');
const createRoom = require('./rooms/createRoom');
const joinRoom = require('./rooms/joinRoom');
const getRoomInfo = require('./rooms/getRoomInfo');
const deleteRoom = require('./rooms/deleteRoom');
const createStream = require('./streams/createStream');
const getStreams = require('./streams/getStreams');

module.exports = (dependencies) => {
  // Transport shortcuts — DEPRECATED. Use /transports/* instead.
  router.post('/create-transport', (req, res) => {
    console.warn('[DEPRECATED] POST /api/create-transport — use POST /api/transports/producer or /api/transports/consumer');
    const { type } = req.body;
    if (type === 'producer') return createProducerTransport(dependencies)(req, res);
    if (type === 'consumer') return createConsumerTransport(dependencies)(req, res);
    return res.status(400).json({ error: 'Invalid transport type' });
  });

  router.post('/connect-transport', (req, res) => {
    console.warn('[DEPRECATED] POST /api/connect-transport — use POST /api/transports/connect');
    return connectTransport(dependencies)(req, res);
  });

  router.post('/produce', (req, res) => {
    console.warn('[DEPRECATED] POST /api/produce — use POST /api/transports/produce');
    return produce(dependencies)(req, res);
  });

  router.post('/consume', (req, res) => {
    console.warn('[DEPRECATED] POST /api/consume — use POST /api/transports/consume');
    return consume(dependencies)(req, res);
  });

  // Room management — DEPRECATED. Use /channels/* for IVS-style workflows.
  router.get('/rooms', (req, res) => {
    console.warn('[DEPRECATED] GET /api/rooms — use /api/channels for IVS-style workflows');
    try {
      const rooms = dependencies.roomManager.getAllRooms();
      res.json(rooms);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.post('/rooms/create', (req, res) => {
    console.warn('[DEPRECATED] POST /api/rooms/create — use /api/channels for IVS-style workflows');
    return createRoom(dependencies)(req, res);
  });

  router.post('/rooms/join', (req, res) => {
    console.warn('[DEPRECATED] POST /api/rooms/join — use /api/channels for IVS-style workflows');
    return joinRoom(dependencies)(req, res);
  });

  router.get('/rooms/:roomId', (req, res) => {
    console.warn('[DEPRECATED] GET /api/rooms/:roomId — use /api/channels for IVS-style workflows');
    return getRoomInfo(dependencies)(req, res);
  });

  router.delete('/rooms/:roomId', (req, res) => {
    console.warn('[DEPRECATED] DELETE /api/rooms/:roomId — use /api/channels for IVS-style workflows');
    return deleteRoom(dependencies)(req, res);
  });

  // Stream management — DEPRECATED. Use /channels/* for IVS-style workflows.
  router.post('/streams/create', (req, res) => {
    console.warn('[DEPRECATED] POST /api/streams/create — use /api/channels for IVS-style workflows');
    return createStream(dependencies.streams, dependencies.metricsManager)(req, res);
  });

  router.get('/streams', (req, res) => {
    console.warn('[DEPRECATED] GET /api/streams — use /api/channels for IVS-style workflows');
    return getStreams(dependencies)(req, res);
  });

  return router;
};
