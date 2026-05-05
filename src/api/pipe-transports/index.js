const express = require('express');
const router = express.Router();

const create = require('./create');
const connect = require('./connect');
const produce = require('./produce');
const consume = require('./consume');
const pipeProducePipe = require('./pipe-produce');
const cleanup = require('./cleanup');

module.exports = (dependencies) => {
  router.post('/create', create(dependencies.transportManager, dependencies.routerManager));
  router.post('/cleanup', cleanup(dependencies));
  router.post('/:transportId/connect', connect(dependencies.transportManager));
  router.post('/:transportId/produce', produce(dependencies.transportManager));
  router.post('/:transportId/consume', consume(dependencies));
  router.post('/:transportId/pipe-produce', pipeProducePipe(dependencies));
  return router;
};
