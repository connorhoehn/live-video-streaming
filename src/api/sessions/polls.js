'use strict';

// Polls endpoints:
//   POST   /api/sessions/:id/polls                         — create (owner-only)
//   GET    /api/sessions/:id/polls                         — list active + recent
//   POST   /api/sessions/:id/polls/:pollId/votes           — cast vote (auth required)
//   POST   /api/sessions/:id/polls/:pollId/close           — close poll (owner-only)

const { requireOwner, resolveOwnerId } = require('./auth');

function createPoll(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, pollService } = deps;
      if (!sessionStore || !pollService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { question, options, durationSec } = req.body || {};
      const poll = await pollService.create({ sessionId: session.id, question, options, durationSec });

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, { type: 'poll_opened', pollId: poll.id, question: poll.question, options: poll.options, durationSec: poll.durationSec }).catch(() => {});
      }

      res.status(201).json(poll);
    } catch (err) {
      const status = err.message.includes('required') || err.message.includes('must be') ? 400 : 500;
      res.status(status).json({ error: err.message });
    }
  };
}

function listPolls(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, pollService } = deps;
      if (!sessionStore || !pollService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const polls = await pollService.listBySession(session.id);
      res.json({ polls });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function castVote(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, pollService } = deps;
      if (!sessionStore || !pollService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });

      const { optionId } = req.body || {};
      if (!optionId) return res.status(400).json({ error: 'optionId required' });

      const result = await pollService.vote({ pollId: req.params.pollId, userId, optionId });
      res.json(result);
    } catch (err) {
      const status = err.message === 'already voted' ? 409 : err.message.includes('not found') ? 404 : err.message.includes('not active') ? 409 : 400;
      res.status(status).json({ error: err.message });
    }
  };
}

function closePoll(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, pollService } = deps;
      if (!sessionStore || !pollService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const poll = await pollService.close(req.params.pollId);

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, { type: 'poll_closed', pollId: poll.id, tally: poll.tally }).catch(() => {});
      }

      res.json(poll);
    } catch (err) {
      const status = err.message.includes('not found') ? 404 : err.message.includes('already closed') ? 409 : 500;
      res.status(status).json({ error: err.message });
    }
  };
}

module.exports = { createPoll, listPolls, castVote, closePoll };
