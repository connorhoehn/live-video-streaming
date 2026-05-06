'use strict';

// Server-side chat presence handler.
// Clients send { Action: 'PRESENCE_UPDATE', status, typing } WS frames.
// The server re-broadcasts as { Type: 'PRESENCE_UPDATE', userId, displayName,
// status, typing } to all subscribers on the channel.
//
// Idle detection: if a client has not sent a PRESENCE_UPDATE in IDLE_TIMEOUT_MS,
// the server synthesises an idle event on their behalf.
//
// Used by chatWsServer.js — attach by calling handlePresenceFrame(chatHub, arn,
// userInfo, data) when Action === 'PRESENCE_UPDATE'.

const IDLE_TIMEOUT_MS = 60_000;

// arn -> Map<userId -> { timer, displayName, status }>
const _sessions = new Map();

function _arnMap(arn) {
  let m = _sessions.get(arn);
  if (!m) { m = new Map(); _sessions.set(arn, m); }
  return m;
}

function _scheduleIdle(chatHub, arn, userId, displayName) {
  const m = _arnMap(arn);
  const existing = m.get(userId);
  if (existing && existing.timer) clearTimeout(existing.timer);

  const timer = setTimeout(() => {
    const entry = m.get(userId);
    if (!entry) return;
    entry.status = 'idle';
    entry.typing = false;
    chatHub.sendMessage({
      arn,
      userInfo: { userId: 'server', attributes: {} },
      content: '',
      attributes: {
        event: 'PRESENCE_UPDATE',
        userId,
        displayName,
        status: 'idle',
        typing: 'false',
      },
    }).catch(() => {});
  }, IDLE_TIMEOUT_MS);

  m.set(userId, { ...existing, timer, status: existing ? existing.status : 'active' });
}

async function handlePresenceFrame(chatHub, arn, userInfo, data) {
  const userId = (userInfo && userInfo.userId) || 'anon';
  const displayName = (userInfo && userInfo.attributes && userInfo.attributes.displayName) || userId;
  const status = data.status || 'active';
  const typing = !!data.typing;

  _scheduleIdle(chatHub, arn, userId, displayName);

  await chatHub.sendMessage({
    arn,
    userInfo: { userId: 'server', attributes: {} },
    content: '',
    attributes: {
      event: 'PRESENCE_UPDATE',
      userId,
      displayName,
      status,
      typing: String(typing),
    },
  }).catch(() => {});
}

function clearPresence(arn, userId) {
  const m = _sessions.get(arn);
  if (!m) return;
  const entry = m.get(userId);
  if (entry && entry.timer) clearTimeout(entry.timer);
  m.delete(userId);
  if (m.size === 0) _sessions.delete(arn);
}

module.exports = { handlePresenceFrame, clearPresence };
