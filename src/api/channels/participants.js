'use strict';

/**
 * Participant resource (AWS IVS ListParticipants / GetParticipant) and
 * publish control (revoke publishing without a kick; grant it back, which is
 * also the explicit promote path).
 *
 *   GET  /api/channels/:arn/participants
 *          ?filterByState=CONNECTED|DISCONNECTED  (alias state=)
 *          ?filterByUserId=<id>                   (alias userId=)
 *          ?filterByPublished=true|false
 *          ?maxResults=1..100&nextToken=
 *        → oldest first join first. Without maxResults / nextToken the bare
 *          array (capped at 1000, X-LVS-Truncated when more); with either,
 *          { participants, nextToken? } (./pagination.js). Either way the
 *          X-LVS-Participants-Truncated header is set when a join could not
 *          be stored because the channel's store was full (LVS_PARTICIPANTS_MAX).
 *   GET  /api/channels/:arn/participants/:participantId → one participant
 *   POST /api/channels/:arn/participants/:participantId/revoke-publish  { reason? }
 *   POST /api/channels/:arn/participants/:participantId/grant-publish   { reason? }
 *        → 200 { participantId, channelArn, changed, publishRevoked,
 *                publishPermission, participant }
 *
 * A participant (src/services/participantStore.js has the full shape):
 *   { participantId, channelArn, userId, memberId, displayName, attributes,
 *     state: 'CONNECTED'|'DISCONNECTED', published, publishing: [{ producerId,
 *     kind, source: 'camera'|'screen', muted }], role, capabilities,
 *     firstJoinTime, disconnectTime }
 * plus, for owner-level callers, publishRevoked, publishPermission,
 * credential, identities, connections { stageSocket, whip, whep },
 * sdkVersion, browserName, browserVersion, osName, osVersion, userAgent.
 *
 * Any pod answers: participants are stored in Redis by the pod that holds
 * each connection, so a participant publishing on one pod is listed by every
 * other. Revoke / grant are written to Redis and announced to every pod over
 * the cluster pub/sub topic (src/services/publishControl.js); each pod closes
 * its own producer transports of the participant
 * (src/workers/publishControlWatcher.js). The participant's viewer
 * transports and stage socket stay up. A later WHIP with any token carrying
 * one of the participant's identities is refused with 403 until it is
 * granted back or the entry expires (LVS_PUBLISH_CONTROL_TTL_SECONDS).
 *
 * Revoke and grant also set the role recorded for a /api/sessions
 * participant, so POST /api/sessions/:id/refresh-token mints a publisher
 * token after a grant and a subscriber token after a revoke.
 *
 * Auth: the admin token, the service token (LVS_SERVICE_TOKEN) or this
 * channel's stream key for everything. A participant token for this channel
 * may read the list and one participant, and gets the reduced view (the
 * SEC-10 rule: tokens handed to browsers see less than the channel owner);
 * it may not revoke or grant (403). Playback and chat tokens get 403. No
 * credential → 401. Unknown channel → 404. Redis unavailable → 503.
 *
 * Events, only when the permission actually changes: stage frames
 * `participant.publish-revoked` / `participant.publish-granted` and webhooks
 * of the same names, payload { participantId, userId?, reason? }.
 */

const log = require('../../log').child({ subsystem: 'api-participants' });
const pagination = require('./pagination');
const adminAuth = require('../../auth/adminAuth');
const { verifyAny } = require('../../auth/bearerAuth');
const { isServiceToken } = require('../../middleware/cognito-auth');
const { deriveMemberId } = require('../../auth/memberId');
const { participantsFor, participantView } = require('../../services/participantStore');

const RESOURCE = 'participants';
const MAX_REASON_LENGTH = 256;
const STATES = new Set(['CONNECTED', 'DISCONNECTED']);

function bearer(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/**
 * Who is calling, for `arn`.
 * @returns {Promise<{ ok: true, mode: 'admin'|'service'|'streamKey'|'participant' } | { ok: false, status: number }>}
 */
async function resolveCaller(req, arn, channelStore) {
  const tok = bearer(req);
  if (!tok) return { ok: false, status: 401 };
  if (adminAuth.isAuthorized(req)) return { ok: true, mode: 'admin' };
  if (isServiceToken(tok)) return { ok: true, mode: 'service' };
  if (channelStore && typeof channelStore.resolveByKey === 'function') {
    const ch = await channelStore.resolveByKey(tok);
    if (ch && ch.arn === arn) return { ok: true, mode: 'streamKey' };
    if (ch) return { ok: false, status: 403 };
  }
  let claims = null;
  try { claims = await verifyAny(tok); } catch (_) { claims = null; }
  if (claims && claims.arn === arn) return { ok: true, mode: 'participant' };
  return { ok: false, status: 403 };
}

/** Middleware: `read` admits participant tokens (reduced view); `control` does not. */
function authorize(deps, { read = false } = {}) {
  return async (req, res, next) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const caller = await resolveCaller(req, arn, deps.channelStore);
      if (!caller.ok) {
        return res.status(caller.status).json({
          error: caller.status === 401 ? 'missing bearer token' : 'invalid credentials',
        });
      }
      if (caller.mode === 'participant' && !read) {
        return res.status(403).json({ error: 'admin token, service token or stream key required' });
      }
      req.participantCaller = caller.mode;
      return next();
    } catch (err) {
      log.error({ err: err && err.message }, 'participant auth failed');
      return res.status(500).json({ error: 'auth check failed' });
    }
  };
}

async function channelOr404(deps, arn, res) {
  let channel;
  try {
    channel = await deps.channelStore.get(arn);
  } catch (err) {
    log.error({ arn, err: err && err.message }, 'channelStore.get failed');
    res.status(500).json({ error: 'channel lookup failed' });
    return false;
  }
  if (!channel) {
    res.status(404).json({ error: 'channel not found' });
    return false;
  }
  return true;
}

function storeOr503(tracker, res) {
  if (!tracker.store.available) {
    res.status(503).json({ error: 'participant store not available' });
    return false;
  }
  return true;
}

function identitiesOf(rec) {
  const out = [];
  const add = (id) => { if (typeof id === 'string' && id.trim() && !out.includes(id)) out.push(id); };
  add(rec.participantId);
  let ids = [];
  try { ids = JSON.parse(rec.identities || '[]'); } catch (_) { ids = []; }
  if (Array.isArray(ids)) ids.forEach(add);
  add(rec.memberId);
  add(rec.userId);
  return out;
}

async function controlStates(deps, arn, recs) {
  const pc = deps.publishControl;
  const out = new Map();
  if (!pc || !pc.connected || !recs.length) return out;
  const all = [];
  for (const rec of recs) for (const id of identitiesOf(rec)) if (!all.includes(id)) all.push(id);
  let entries;
  try { entries = await pc.entries(arn, all); } catch (err) {
    log.warn({ arn, err: err && err.message }, 'publish control read failed');
    return out;
  }
  for (const rec of recs) {
    let state = null;
    for (const id of identitiesOf(rec)) {
      const e = entries.get(id);
      if (!e) continue;
      if (e.state === 'revoked') { state = e; break; }
      state = state || e;
    }
    out.set(rec.participantId, state);
  }
  return out;
}

function parseFilters(q) {
  const out = {};
  const rawState = q.filterByState !== undefined ? q.filterByState : q.state;
  if (rawState !== undefined) {
    const s = typeof rawState === 'string' ? rawState.trim().toUpperCase() : '';
    if (!STATES.has(s)) return { error: 'filterByState must be CONNECTED or DISCONNECTED' };
    out.state = s;
  }
  const rawUser = q.filterByUserId !== undefined ? q.filterByUserId : q.userId;
  if (rawUser !== undefined) {
    if (typeof rawUser !== 'string' || !rawUser || rawUser.length > 256) return { error: 'filterByUserId must be a non-empty string' };
    out.userId = rawUser;
  }
  if (q.filterByPublished !== undefined) {
    if (q.filterByPublished !== 'true' && q.filterByPublished !== 'false') return { error: 'filterByPublished must be true or false' };
    out.published = q.filterByPublished === 'true';
  }
  return { filters: out };
}

const listParticipants = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const page = pagination.parsePageRequest(req.query, RESOURCE, {
    validatePosition: (p) => Number.isFinite(p.t) && typeof p.i === 'string' && p.i.length > 0,
  });
  if (!page.ok) return res.status(400).json({ error: page.error });
  const parsed = parseFilters(req.query || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const { filters } = parsed;
  if (!(await channelOr404(deps, arn, res))) return undefined;
  const tracker = participantsFor(deps);
  if (!storeOr503(tracker, res)) return undefined;
  try {
    const all = await tracker.readAll(arn);
    if (!all) return res.status(503).json({ error: 'participant store not available' });
    const recs = all.participants.map((raw) => raw.rec);
    const controls = await controlStates(deps, arn, recs);
    const full = req.participantCaller !== 'participant';
    const keyOf = (v) => [v.t, v.i];
    const asc = (a, b) => (a[0] !== b[0] ? a[0] - b[0] : pagination.compareStrings(a[1], b[1]));
    const views = all.participants
      .map((raw) => ({
        t: Number(raw.rec.firstJoinMs) || 0,
        i: raw.rec.participantId,
        view: participantView(raw, { alive: all.alive, control: controls.get(raw.rec.participantId) || null, full }),
      }))
      .filter(({ view }) => (filters.state === undefined || view.state === filters.state)
        && (filters.userId === undefined || view.userId === filters.userId)
        && (filters.published === undefined || view.published === filters.published))
      .sort((a, b) => asc(keyOf(a), keyOf(b)));
    const after = page.position ? [page.position.t, page.position.i] : null;
    const { items, lastKey, more } = pagination.pageSortedByKey(views, keyOf, asc, after, page.maxResults);
    if (all.truncated) res.setHeader('X-LVS-Participants-Truncated', 'true');
    return pagination.sendPage(res, RESOURCE, page, items.map((v) => v.view),
      more && lastKey ? { t: lastKey[0], i: lastKey[1] } : null);
  } catch (err) {
    log.error({ arn, err: err && err.message }, 'list participants failed');
    return res.status(500).json({ error: 'list participants failed' });
  }
};

async function readView(deps, tracker, arn, participantId, full) {
  const found = await tracker.read(arn, participantId);
  if (!found) return null;
  const controls = await controlStates(deps, arn, [found.raw.rec]);
  return participantView(found.raw, { alive: found.alive, control: controls.get(participantId) || null, full });
}

const getParticipant = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const participantId = req.params.participantId;
  if (!(await channelOr404(deps, arn, res))) return undefined;
  const tracker = participantsFor(deps);
  if (!storeOr503(tracker, res)) return undefined;
  try {
    const view = await readView(deps, tracker, arn, participantId, req.participantCaller !== 'participant');
    if (!view) return res.status(404).json({ error: 'participant not found' });
    return res.status(200).json(view);
  } catch (err) {
    log.error({ arn, participantId, err: err && err.message }, 'get participant failed');
    return res.status(500).json({ error: 'get participant failed' });
  }
};

/**
 * Revoke or grant. `state` is 'revoked' or 'granted'.
 */
function setPublish(deps, state) {
  const eventType = state === 'revoked' ? 'participant.publish-revoked' : 'participant.publish-granted';
  const sessionRole = state === 'revoked' ? 'subscriber' : 'publisher';
  return async (req, res) => {
    const arn = decodeURIComponent(req.params.arn);
    const participantId = req.params.participantId;
    const body = req.body || {};
    if (body.reason !== undefined && body.reason !== null
        && (typeof body.reason !== 'string' || body.reason.length > MAX_REASON_LENGTH)) {
      return res.status(400).json({ error: `reason must be a string of at most ${MAX_REASON_LENGTH} characters` });
    }
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : null;
    const pc = deps.publishControl;
    if (!pc || !pc.connected) return res.status(503).json({ error: 'publish control not available' });
    if (!(await channelOr404(deps, arn, res))) return undefined;
    const tracker = participantsFor(deps);
    try {
      const found = tracker.store.available ? await tracker.read(arn, participantId) : null;
      const sessionStore = deps.sessionStore && deps.sessionStore.connected ? deps.sessionStore : null;
      const sessionRec = sessionStore ? await sessionStore.getParticipant(arn, participantId) : null;
      if (!found && !sessionRec) return res.status(404).json({ error: 'participant not found' });

      const identities = found ? identitiesOf(found.raw.rec) : [participantId];
      const sessionUser = sessionRec && sessionRec.identity ? sessionRec.identity : null;
      if (sessionUser) {
        for (const id of [sessionUser, deriveMemberId(arn, sessionUser)]) {
          if (id && !identities.includes(id)) identities.push(id);
        }
      }
      const userId = (found && found.raw.rec.userId) || sessionUser || null;
      const by = req.participantCaller;
      const result = state === 'revoked'
        ? await pc.revoke(arn, { participantId, identities, reason, by })
        : await pc.grant(arn, { participantId, identities, reason, by });
      if (sessionRec && typeof sessionStore.setParticipantRole === 'function') {
        await sessionStore.setParticipantRole(arn, participantId, sessionRole);
      }
      // This pod's own producer transports close before the answer; other
      // pods close theirs when the announcement reaches them.
      if (deps.publishControlWatcher && typeof deps.publishControlWatcher.idle === 'function') {
        await deps.publishControlWatcher.idle();
      }
      if (result.changed) {
        const payload = { participantId, ...(userId ? { userId } : {}), ...(reason ? { reason } : {}) };
        if (deps.streamEventsHub && typeof deps.streamEventsHub.emit === 'function') {
          try { deps.streamEventsHub.emit(arn, eventType, payload); } catch (_) { /* fan-out is best-effort */ }
        }
        if (deps.webhookDispatcher && typeof deps.webhookDispatcher.emit === 'function') {
          deps.webhookDispatcher.emit(arn, eventType, payload).catch(() => {});
        }
        log.info({ arn, participantId, state, by, reason }, `participant ${state === 'revoked' ? 'publish revoked' : 'publish granted'}`);
      }
      const view = found ? await readView(deps, tracker, arn, participantId, true) : null;
      return res.status(200).json({
        participantId,
        channelArn: arn,
        changed: result.changed,
        publishRevoked: state === 'revoked',
        publishPermission: result.entry ? {
          state: result.entry.state, reason: result.entry.reason, by: result.entry.by, at: result.entry.at,
        } : null,
        participant: view,
      });
    } catch (err) {
      log.error({ arn, participantId, state, err: err && err.message }, 'set publish permission failed');
      return res.status(500).json({ error: 'set publish permission failed' });
    }
  };
}

module.exports = {
  authorize,
  listParticipants,
  getParticipant,
  revokePublish: (deps) => setPublish(deps, 'revoked'),
  grantPublish: (deps) => setPublish(deps, 'granted'),
  _internals: { resolveCaller, parseFilters, identitiesOf },
};
