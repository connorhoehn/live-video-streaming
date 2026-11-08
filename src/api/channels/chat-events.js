// POST /api/channels/:arn/chat/events
//
// IVS SendEvent parity (G6 — Wave 7 Stream 4.2).
// Publishes a typed `chat:event` frame to all stage-WS subscribers for the
// given ARN via streamEventsHub. Admin token or channel-scoped JWT accepted.
//
// Body:    { eventName: string, attributes?: Record<string, string> }
// Returns: { eventId: string, publishedAt: ISO8601 }
//
// Validation limits mirror IVS SendEvent quotas:
//   eventName  — non-empty string, ≤ 64 chars
//   attributes — object, ≤ 10 keys, key and value each ≤ 256 chars
//
// Auth precedence: admin token (ADMIN_TOKEN env var) → channel-scoped JWT.
// The endpoint is intentionally not accessible without any credential;
// unauthenticated callers receive 401.
//
// This is a thin HTTP→pub/sub bridge. The same streamEventsHub already
// delivers recording.state.changed and audio.level frames to subscribers —
// chat:event is just one more type.

'use strict';

const { isAuthorized } = require('../../auth/adminAuth');
const { verify } = require('../../auth/participantTokens');
const log = require('../../log').child({ subsystem: 'api-chat-events' });

// ── Validation constants ──────────────────────────────────────────────────────

const MAX_EVENT_NAME_LEN = 64;
const MAX_ATTRIBUTES = 10;
const MAX_ATTR_KEY_LEN = 256;
const MAX_ATTR_VALUE_LEN = 256;

// ── Auth helper ───────────────────────────────────────────────────────────────

// Returns true if the request carries a valid admin token OR a channel-scoped
// JWT that is valid for `arn` (or the wildcard ARN '*').
function isRequestAuthorized(req, arn) {
  // Admin token check (fast path).
  if (isAuthorized(req)) return true;

  // Channel-scoped JWT check.
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const tok = m[1].trim();

  // Local-dev escape-hatch: ADMIN_TOKEN passed as bearer was already handled
  // above via isAuthorized; if it failed there the token is wrong.
  try {
    const claims = verify(tok);
    // Wildcard ('*') means the admin-dev escape hatch in bearerAuth matched.
    if (!claims || !claims.arn) return false;
    if (claims.arn !== '*' && claims.arn !== arn) return false;
    return true;
  } catch (_) {
    // HS256 fallback (same pattern as bearerAuth.js:34).
    const secret = process.env.JWT_SECRET;
    if (!secret) return false;
    // Same gate as bearerAuth: HS256 only when LVS_JWT_HS256_ALLOWED=true.
    let hs256Allowed = false;
    try { hs256Allowed = require('../../config/flags').LVS_JWT_HS256_ALLOWED; } catch (_f) { /* stay closed */ }
    if (!hs256Allowed) return false;
    try {
      const jwt = require('jsonwebtoken');
      const decoded = jwt.verify(tok, secret, { algorithms: ['HS256'] });
      const claimedArn = decoded.arn;
      if (!claimedArn) return false;
      if (claimedArn !== '*' && claimedArn !== arn) return false;
      return true;
    } catch (_2) {
      return false;
    }
  }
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

    // Auth: admin token OR channel-scoped JWT required.
    if (!isRequestAuthorized(req, arn)) {
      return res.status(401).json({ error: 'admin token or channel-scoped JWT required' });
    }

    // Channel existence check — distinguish "never existed" (404) from
    // auth failure (401) before any payload processing.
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

module.exports = { postChatEvent, _internals: { validateBody, isRequestAuthorized } };
