'use strict';

// Q&A endpoints:
//   POST /api/sessions/:id/questions                      — submit question (auth required, 1/30s rate limit)
//   GET  /api/sessions/:id/questions?status=PENDING|...  — list questions
//   POST /api/sessions/:id/questions/:qid/status         — update status (owner-only)

const { requireOwner, resolveOwnerId } = require('./auth');

function submitQuestion(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, qaService } = deps;
      if (!sessionStore || !qaService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });

      const { text } = req.body || {};
      const question = await qaService.submit({ sessionId: session.id, userId, text });

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, { type: 'question_submitted', questionId: question.id, userId, text }).catch(() => {});
      }

      res.status(201).json(question);
    } catch (err) {
      const status = err.message.includes('rate limit') ? 429 : err.message.includes('required') || err.message.includes('exceeds') ? 400 : 500;
      res.status(status).json({ error: err.message });
    }
  };
}

function listQuestions(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, qaService } = deps;
      if (!sessionStore || !qaService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const status = (req.query.status || '').toUpperCase() || null;
      const questions = await qaService.list(session.id, status || undefined);
      res.json({ questions });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function updateQuestionStatus(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, qaService } = deps;
      if (!sessionStore || !qaService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { status } = req.body || {};
      if (!status) return res.status(400).json({ error: 'status required' });

      const question = await qaService.updateStatus(session.id, req.params.qid, status.toUpperCase());

      if (deps.chatHub) {
        const evtType = status === 'ANSWERING' ? 'question_answering' : status === 'ANSWERED' ? 'question_answered' : 'question_updated';
        deps.chatHub.sendSystemMessage(session.id, { type: evtType, questionId: question.id, status: question.status }).catch(() => {});
      }

      res.json(question);
    } catch (err) {
      const status = err.message.includes('not found') ? 404 : err.message.includes('invalid') ? 400 : 500;
      res.status(status).json({ error: err.message });
    }
  };
}

module.exports = { submitQuestion, listQuestions, updateQuestionStatus };
