'use strict';

const express = require('express');
const { createSession, getSession, endSession } = require('./session');
const { startSession } = require('./start');
const { joinSession } = require('./join');
const { getLobby, approveLobby, denyLobby } = require('./lobby');

module.exports = (deps) => {
  const r = express.Router();
  r.use(express.json({ limit: '32kb' }));

  r.post('/', createSession(deps));
  r.get('/:id', getSession(deps));
  r.post('/:id/end', endSession(deps));
  r.post('/:id/start', startSession(deps));
  r.post('/:id/join', joinSession(deps));
  r.get('/:id/lobby', getLobby(deps));
  r.post('/:id/lobby/:userId/approve', approveLobby(deps));
  r.post('/:id/lobby/:userId/deny', denyLobby(deps));

  return r;
};
