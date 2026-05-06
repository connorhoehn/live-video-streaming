'use strict';

// Chat text moderation — pluggable classifier that hooks into ChatHub.sendMessage
// pre-fanout.
//
// Backend env: TEXT_MODERATION_BACKEND=none|local-toxic-bert|perspective-api|openai|bedrock-nova
// Default: none (no-op).
//
// Strike model:
//   Key: `modbans:text:<arn>:<userId>` STRING count (with 24h TTL per increment)
//   3 strikes → session-scope ban (sAdd to chatbans set — see chatBans.js)

const BACKEND = process.env.TEXT_MODERATION_BACKEND || 'none';
const STRIKE_THRESHOLD = 3;

// --- Backend implementations -------------------------------------------------

async function classifyNone() {
  return { toxic: false, score: 0 };
}

async function classifyLocalKeyword(text) {
  // Minimal keyword blocklist — NOT production-grade, demo only
  const patterns = [/\bfuck\b/i, /\bshit\b/i, /\bkill yourself\b/i, /\bdie\b.{0,10}\b(now|please)\b/i];
  const toxic = patterns.some(p => p.test(text));
  return { toxic, score: toxic ? 1 : 0 };
}

async function classifyPerspective(text) {
  const apiKey = process.env.PERSPECTIVE_API_KEY;
  if (!apiKey) return { toxic: false, score: 0, error: 'no api key' };
  try {
    const fetch = (await import('node-fetch')).default;
    const resp = await fetch(
      `https://commentanalyzer.googleapis.com/v1alpha1/comments:analyze?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          comment: { text },
          requestedAttributes: { TOXICITY: {} },
        }),
      }
    );
    const data = await resp.json();
    const score = data.attributeScores?.TOXICITY?.summaryScore?.value ?? 0;
    return { toxic: score >= 0.7, score };
  } catch (e) {
    return { toxic: false, score: 0, error: e.message };
  }
}

async function classify(text) {
  switch (BACKEND) {
    case 'local-toxic-bert':
    case 'local-keyword':
      return classifyLocalKeyword(text);
    case 'perspective-api':
      return classifyPerspective(text);
    case 'openai':
    case 'bedrock-nova':
      // Placeholder — integrate when API creds available
      return { toxic: false, score: 0, error: `${BACKEND} not yet integrated` };
    default:
      return classifyNone();
  }
}

// --- Moderation action -------------------------------------------------------

/**
 * Moderate a chat message pre-fanout.
 * Returns { allow: bool, reason?: string }
 * Side effects: increments strike counter, bans on threshold.
 */
async function moderate(redis, { arn, userId, content, messageId, chatHub }) {
  if (BACKEND === 'none' || !content) return { allow: true };

  const result = await classify(content).catch(() => ({ toxic: false, score: 0 }));
  if (!result.toxic) return { allow: true };

  // Increment strike counter
  let strikes = 0;
  if (redis && userId) {
    const strikeKey = `modbans:text:${arn}:${userId}`;
    strikes = await redis.incr(strikeKey).catch(() => 1);
    await redis.expire(strikeKey, 86400).catch(() => {});
  }

  // Emit moderation_violation event
  if (chatHub) {
    chatHub.sendSystemMessage(arn, {
      type: 'moderation_violation',
      userId,
      messageId,
      reason: 'text_toxicity',
      score: result.score,
      strikes,
    }).catch(() => {});
  }

  // 3 strikes → session-scope ban
  if (strikes >= STRIKE_THRESHOLD && redis && userId) {
    const { banUserDirect } = require('../api/channels/chatBans');
    await banUserDirect(redis, arn, userId).catch(() => {});
    if (chatHub) {
      chatHub.disconnectUser({ arn, userId, reason: 'moderation_auto_ban' }).catch(() => {});
    }
  }

  return { allow: false, reason: 'content_moderated', score: result.score, strikes };
}

module.exports = { moderate, classify, BACKEND };
