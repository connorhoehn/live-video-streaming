'use strict';

/**
 * Stream session history (AWS IVS ListStreamSessions / GetStreamSession).
 *
 *   GET /api/channels/:arn/stream-sessions?maxResults=&nextToken=
 *       → newest first. Without either parameter the bare array (capped at
 *         1000, like every list here); with either, { streamSessions, nextToken? }.
 *         Items: { streamId, channelArn, startTime, endTime, endReason, publisher }.
 *   GET /api/channels/:arn/stream-sessions/:streamId
 *       → the full record (src/services/streamSessionStore.js sessionView),
 *         plus `ingestHealth` while the session is live and served by the
 *         pod that owns it.
 *
 * History comes from Redis, so any pod answers. The one exception is a live
 * session read on a pod that does not own it: its live ingest health exists
 * only on the owner, so that read is relayed to the owner (./ownerRouting.js),
 * the same transparent proxy session end and admin disconnect use. A session
 * whose pod is gone is closed with endReason 'owner_lost' when read.
 *
 * Auth (mounted in ./index.js): publisherAuth + channelOwnerOnly — the
 * channel's stream key or the admin token, as for the other owner-level
 * settings. Participant and playback tokens get 403. Redis unavailable → 503.
 */

const log = require('../../log').child({ subsystem: 'api-stream-sessions' });
const pagination = require('./pagination');
const { relayToOwner } = require('./ownerRouting');
const {
  streamSessionsFor, isStreamId, sessionView, sessionSummaryView,
} = require('../../services/streamSessionStore');

const RESOURCE = 'streamSessions';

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

const listStreamSessions = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const page = pagination.parsePageRequest(req.query, RESOURCE, {
    validatePosition: (p) => Number.isFinite(p.s) && isStreamId(p.i),
  });
  if (!page.ok) return res.status(400).json({ error: page.error });
  if (!(await channelOr404(deps, arn, res))) return undefined;
  const sessions = streamSessionsFor(deps);
  if (!sessions.store.available) return res.status(503).json({ error: 'stream session store not available' });
  try {
    const index = await sessions.store.listIndex(arn);
    const key = (e) => [e.startMs, e.streamId];
    const desc = (a, b) => (a[0] !== b[0] ? b[0] - a[0] : a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0);
    const after = page.position ? [page.position.s, page.position.i] : null;
    const { items, lastKey, more } = pagination.pageSortedByKey(index, key, desc, after, page.maxResults);
    const headers = await sessions.store.getHeaders(arn, items.map((e) => e.streamId));
    const out = [];
    for (const h of headers) {
      if (!h || !h.streamId) continue; // trimmed between the index read and this one
      const rec = h.endTime ? h : await sessions.reconcile(arn, h);
      out.push(sessionSummaryView(rec));
    }
    return pagination.sendPage(res, RESOURCE, page, out, more && lastKey ? { s: lastKey[0], i: lastKey[1] } : null);
  } catch (err) {
    log.error({ arn, err: err && err.message }, 'list stream sessions failed');
    return res.status(500).json({ error: 'list stream sessions failed' });
  }
};

const getStreamSession = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const { streamId } = req.params;
  if (!(await channelOr404(deps, arn, res))) return undefined;
  if (!isStreamId(streamId)) return res.status(404).json({ error: 'stream session not found' });
  const sessions = streamSessionsFor(deps);
  if (!sessions.store.available) return res.status(503).json({ error: 'stream session store not available' });
  try {
    let rec = await sessions.store.get(arn, streamId);
    if (!rec) return res.status(404).json({ error: 'stream session not found' });
    rec = await sessions.reconcile(arn, rec);
    const view = sessionView(rec);
    if (view.endTime) return res.status(200).json(view);
    if (sessions.ownsOpenSession(arn, streamId)) {
      view.ingestHealth = await sessions.ingestHealth(arn);
      return res.status(200).json(view);
    }
    // Live on another pod: its live stats are there.
    if (await relayToOwner(deps, arn, req, res, log)) return undefined;
    view.ingestHealth = null;
    return res.status(200).json(view);
  } catch (err) {
    log.error({ arn, streamId, err: err && err.message }, 'get stream session failed');
    return res.status(500).json({ error: 'get stream session failed' });
  }
};

module.exports = { listStreamSessions, getStreamSession };
