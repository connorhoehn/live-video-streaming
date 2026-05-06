'use strict';

// GET /api/channels/:arn/chat/messages?before=<msgId>&limit=50 — chat history with cursor pagination (hub#1231)
// Returns { messages, nextCursor } where nextCursor is the oldest message Id in this page (or null).

const HISTORY_CAP = parseInt(process.env.CHAT_HISTORY_CAP, 10) || 500;
const MAX_LIMIT = 200;

function getChatHistory(deps) {
  return async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const limit = Math.min(parseInt(req.query.limit, 10) || 50, MAX_LIMIT);
      const before = req.query.before || null; // message Id cursor (oldest Id from prev page)

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json({ messages: [], nextCursor: null });

      const key = `chat:${arn}:messages`;

      // Load all stored messages (up to HISTORY_CAP) to apply cursor
      const raw = await redis.lRange(key, 0, -1);
      const all = raw.map(s => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);

      let startIdx = all.length; // default: no cursor → return last <limit>
      if (before) {
        const cursorIdx = all.findIndex(m => m.Id === before);
        if (cursorIdx !== -1) {
          startIdx = cursorIdx; // return messages before this one
        }
      }

      const page = all.slice(Math.max(0, startIdx - limit), startIdx);
      const nextCursor = page.length > 0 ? page[0].Id : null; // oldest Id in page → use as next cursor

      res.json({ messages: page, nextCursor });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { getChatHistory };
