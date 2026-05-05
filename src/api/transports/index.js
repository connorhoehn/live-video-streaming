const express = require('express');
const router = express.Router();

const createProducerTransport = require('./createProducerTransport');
const createConsumerTransport = require('./createConsumerTransport');
const connectTransport = require('./connectTransport');
const produce = require('./produce');
const consume = require('./consume');

module.exports = (dependencies) => {
  router.post('/producer', createProducerTransport(dependencies));
  router.post('/consumer', createConsumerTransport(dependencies));
  router.post('/connect', connectTransport(dependencies));
  router.post('/produce', produce(dependencies));
  router.post('/consume', consume(dependencies));
  return router;
};
