// POST /api/channels/:arn/chat/events
//
// IVS SendEvent parity (G6 — Wave 7 Stream 4.2).
// Publishes a typed `chat:event` frame to all stage-WS subscribers for the
// given ARN via streamEventsHub. Server-side credentials only (see
// authorizeSendEvent below).
//
// Body:    { eventName: string, attributes?: Record<string, string> }
// Returns: { eventId: string, publishedAt: ISO8601 }
//
// Validation limits mirror IVS SendEvent quotas:
//   eventName  — non-empty string, ≤ 64 chars
//   attributes — object, ≤ 10 keys, key and value each ≤ 256 chars
//
// Request body size is bounded where the route is mounted
// (express.json({ limit: '4kb' }) in ./index.js).
//
// Auth: admin token, service token, or the channel's stream key. No
// credential → 401; a participant/chat token or another channel's stream
// key → 403.
//
// This is a thin HTTP→pub/sub bridge. The same streamEventsHub already
// delivers recording.state.changed and audio.level frames to subscribers —
// chat:event is just one more type.

'use strict';

const { isAuthorized } = require('../../auth/adminAuth');
const { verify } = require('../../auth/participantTokens');
const { isServiceToken } = require('../../middleware/cognito-auth');
const log = require('../../log').child({ subsystem: 'api-chat-events' });

// ── Validation constants ──────────────────────────────────────────────────────

const MAX_EVENT_NAME_LEN = 64;
const MAX_ATTRIBUTES = 10;
const MAX_ATTR_KEY_LEN = 256;
const MAX_ATTR_VALUE_LEN = 256;

// ── Auth helper ───────────────────────────────────────────────────────────────

// SendEvent is a control-plane call in AWS IVS Chat (it needs AWS
// credentials, never a chat token), and every stage subscriber renders what
// it delivers as a server event. So only server-side credentials may call it:
//   - ADMIN_TOKEN               operators and platform-api's admin path
//   - LVS_SERVICE_TOKEN         platform-api's service credential
//   - the channel's stream key  the channel owner
// Participant tokens (publisher or subscriber) and chat tokens are refused
// with 403 whatever role or capability they carry: they are handed to
// browsers, and no token capability means "may send server events".
//
// Resolves to:
//   { ok: true, mode: 'admin'|'service'|'streamKey' }
//   { ok: false, status: 401 }  no credential, or one LVS does not recognise
//   { ok: false, status: 403 }  a recognised credential that may not send events
async function authorizeSendEvent(req, arn, channelStore) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m) return { ok: false, status: 401 };
  const tok = m[1].trim();

  if (isAuthorized(req)) return { ok: true, mode: 'admin' };
  if (isServiceToken(tok)) return { ok: true, mode: 'service' };

  if (channelStore && typeof channelStore.resolveByKey === 'function') {
    const ch = await channelStore.resolveByKey(tok);
    if (ch && ch.arn === arn) return { ok: true, mode: 'streamKey' };
    // Another channel's stream key: a real credential, wrong channel.
    if (ch) return { ok: false, status: 403 };
  }

  // A valid participant or chat token is a known credential without the
  // right to send events → 403. Anything unverifiable → 401.
  try {
    if (verify(tok)) return { ok: false, status: 403 };
  } catch (_) { /* not an RS256 token LVS minted */ }
  return { ok: false, status: 401 };
}

// ── Validation ────────────────────────────────────────────────────────────────

function validateBody(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'request body must be a JSON object' };
  }

  const { eventName, attributes } = body;

  if (typeof eventName !== 'string' || eventName.trim().length === 0) {
    return { ok: false, error: 'eventName must be a non-empty string' };
  }
  if (eventName.length > MAX_EVENT_NAME_LEN) {
    return {
      ok: false,
      error: `eventName must be ≤ ${MAX_EVENT_NAME_LEN} characters (got ${eventName.length})`,
    };
  }

  if (attributes !== undefined && attributes !== null) {
    if (typeof attributes !== 'object' || Array.isArray(attributes)) {
      return { ok: false, error: 'attributes must be an object' };
    }
    const keys = Object.keys(attributes);
    if (keys.length > MAX_ATTRIBUTES) {
      return {
        ok: false,
        error: `attributes must have ≤ ${MAX_ATTRIBUTES} keys (got ${keys.length})`,
      };
    }
    for (const k of keys) {
      if (k.length > MAX_ATTR_KEY_LEN) {
        return {
          ok: false,
          error: `attribute key "${k.slice(0, 40)}…" exceeds ${MAX_ATTR_KEY_LEN} character limit`,
        };
      }
      const v = attributes[k];
      if (typeof v !== 'string') {
        return { ok: false, error: `attribute value for key "${k}" must be a string` };
      }
      if (v.length > MAX_ATTR_VALUE_LEN) {
        return {
          ok: false,
          error: `attribute value for key "${k}" exceeds ${MAX_ATTR_VALUE_LEN} character limit`,
        };
      }
    }
  }

  return {
    ok: true,
    eventName: eventName.trim(),
    attributes: (attributes && typeof attributes === 'object' && !Array.isArray(attributes))
      ? attributes
      : undefined,
  };
}

// ── Handler factory ───────────────────────────────────────────────────────────

/**
 * POST /api/channels/:arn/chat/events
 *
 * @param {object} deps
 * @param {object} deps.channelStore  — must expose `.get(arn) → Promise<channel|null>`
 * @param {object} deps.streamEventsHub — must expose `.emit(arn, type, data)`
 */
function postChatEvent(deps) {
  return async function handler(req, res) {
    // Fallback log for test rigs that bypass app-level traceContext middleware.
    if (!req.log) req.log = log;

    const arn = decodeURIComponent(req.params.arn);
    req.log = req.log.child({ arn, endpoint: 'chat-events' });

    // Auth: admin token, service token, or this channel's stream key.
    let auth;
    try {
      auth = await authorizeSendEvent(req, arn, deps.channelStore);
    } catch (err) {
      req.log.error({ err: err.message }, 'chat-events auth check failed');
      return res.status(500).json({ error: 'auth check failed' });
    }
    if (!auth.ok) {
      return res.status(auth.status).json({
        error: auth.status === 403
          ? 'sending events requires the admin token, the service token, or the channel stream key'
          : 'admin token, service token, or channel stream key required',
      });
    }

    // Channel existence check (404) before any payload processing. A
    // stream-key caller only gets here when the channel resolved.
    let channel;
    try {
      channel = await deps.channelStore.get(arn);
    } catch (err) {
      req.log.error({ err: err.message }, 'channelStore.get failed');
      return res.status(500).json({ error: 'channel lookup failed' });
    }
    if (!channel) {
      return res.status(404).json({ error: 'channel not found' });
    }

    // Body validation.
    const validation = validateBody(req.body);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }
    const { eventName, attributes } = validation;

    // streamEventsHub guard — warn loudly if not wired; 503 is appropriate
    // because the server is up but the subsystem is unavailable.
    const hub = deps.streamEventsHub;
    if (!hub || typeof hub.emit !== 'function') {
      req.log.warn({ arn }, 'streamEventsHub not wired — cannot publish chat:event');
      return res.status(503).json({ error: 'streamEventsHub not available' });
    }

    const publishedAt = new Date().toISOString();

    hub.emit(arn, 'chat:event', {
      eventName,
      attributes: attributes || {},
      publishedAt,
    });

    req.log.info({ arn, eventName }, 'chat:event published');

    // The eventId is stamped by hub._nextEventId inside emit(); we can't
    // read it back without coupling into hub internals. Instead we expose
    // the arn+eventName+publishedAt tuple — callers that need a unique
    // identifier can use arn + publishedAt which is de-facto unique at
    // sub-ms resolution in normal traffic.
    return res.status(200).json({
      eventId: `${arn}#${publishedAt}`,
      publishedAt,
    });
  };
}

module.exports = { postChatEvent, _internals: { validateBody, authorizeSendEvent } };
