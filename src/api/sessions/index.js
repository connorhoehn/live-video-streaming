'use strict';

const express = require('express');
const { createSession, getSession, endSession } = require('./session');
const { startSession } = require('./start');
const { joinSession } = require('./join');
const { getLobby, approveLobby, denyLobby } = require('./lobby');
const { goLive } = require('./goLive');
const { postReaction } = require('./reactions');
const { getViewers } = require('./viewers');
const { bounceUser } = require('./bounce');
const { createPoll, listPolls, castVote, closePoll } = require('./polls');
const { submitQuestion, listQuestions, updateQuestionStatus } = require('./qa');
const { toggleCaptions, ingestCaption } = require('./captions');
const { upsertRsvp, deleteRsvp, listRsvps } = require('./rsvp');
const { setSpotlight, clearSpotlight } = require('./spotlight');
const { muteAll } = require('./muteAll');
const { getTranscript } = require('./transcript');
const { getRecordingDownloadUrl } = require('./recordingUrl');
const { getAttendance } = require('./attendance');

module.exports = (deps) => {
  const r = express.Router();
  r.use(express.json({ limit: '32kb' }));

  r.post('/', createSession(deps));
  r.get('/:id', getSession(deps));
  r.post('/:id/end', endSession(deps));
  r.post('/:id/start', startSession(deps));
  r.post('/:id/go-live', goLive(deps));
  r.post('/:id/join', joinSession(deps));
  r.get('/:id/viewers', getViewers(deps));
  r.post('/:id/reactions', postReaction(deps));
  r.post('/:id/bounce', bounceUser(deps));
  r.get('/:id/lobby', getLobby(deps));
  r.post('/:id/lobby/:userId/approve', approveLobby(deps));
  r.post('/:id/lobby/:userId/deny', denyLobby(deps));
  r.post('/:id/polls', createPoll(deps));
  r.get('/:id/polls', listPolls(deps));
  r.post('/:id/polls/:pollId/votes', castVote(deps));
  r.post('/:id/polls/:pollId/close', closePoll(deps));
  r.post('/:id/questions', submitQuestion(deps));
  r.get('/:id/questions', listQuestions(deps));
  r.post('/:id/questions/:qid/status', updateQuestionStatus(deps));
  r.post('/:id/captions/toggle', toggleCaptions(deps));
  r.post('/:id/captions', ingestCaption(deps));
  r.post('/:id/rsvp', upsertRsvp(deps));
  r.delete('/:id/rsvp', deleteRsvp(deps));
  r.get('/:id/rsvps', listRsvps(deps));
  r.put('/:id/spotlight', setSpotlight(deps));
  r.delete('/:id/spotlight', clearSpotlight(deps));
  r.post('/:id/mute-all', muteAll(deps));
  r.get('/:id/transcript', getTranscript(deps));
  r.get('/:id/recording-download-url', getRecordingDownloadUrl(deps));
  r.get('/:id/attendance', getAttendance(deps));

  return r;
};
