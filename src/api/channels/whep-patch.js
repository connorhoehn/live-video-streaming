const log = require('../../log').child({ subsystem: 'api-channels' });
// PATCH /api/channels/:arn/whep/:transportId  Content-Type: application/trickle-ice-sdpfrag
// Implements draft-ietf-wish-whep-03 §4.4:
//   - Trickle ICE: body is candidate/ufrag fragment, returns 204 no-op (mediasoup is ICE-Lite).
//   - ICE restart: requires `If-Match` header, fragment carries fresh ufrag+pwd; we call
//     transport.restartIce() and return new server creds with a fresh strong ETag.
// Concurrent PATCHes on the same transport are serialized via a per-entry promise chain.

const crypto = require('crypto');
const flags = require('../../config/flags');

const CT = 'application/trickle-ice-sdpfrag';

// Local minimal SDP-fragment parser. Walks lines, tracks whether we've seen
// an `m=` line to distinguish session-level vs media-level attributes. Returns
// the *first* media-section ufrag/pwd if present, else the session-level value.
function parseFragment(body) {
  const lines = String(body || '').split(/\r?\n/);
  let sessUfrag = null, sessPwd = null;
  let mediaUfrag = null, mediaPwd = null;
  let inMedia = false;
  let hasCandidate = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('m=')) { inMedia = true; continue; }
    if (line.startsWith('a=candidate:')) { hasCandidate = true; continue; }
    if (line.startsWith('a=ice-ufrag:')) {
      const v = line.slice('a=ice-ufrag:'.length).trim();
      if (inMedia) { if (mediaUfrag == null) mediaUfrag = v; }
      else if (sessUfrag == null) sessUfrag = v;
    } else if (line.startsWith('a=ice-pwd:')) {
      const v = line.slice('a=ice-pwd:'.length).trim();
      if (inMedia) { if (mediaPwd == null) mediaPwd = v; }
      else if (sessPwd == null) sessPwd = v;
    }
  }
  return {
    ufrag: mediaUfrag != null ? mediaUfrag : sessUfrag,
    pwd: mediaPwd != null ? mediaPwd : sessPwd,
    hasCandidate,
  };
}

module.exports = function whepPatch(deps) {
  const requireAuth = !!flags.WHEP_REQUIRE_AUTH;
  // Any credential for the arn: hangout peers watch each other holding
  // publisher tokens, and playback tokens are the viewer credential.
  const auth = requireAuth
    ? require('../../auth/channelAuth').channelAuth(deps.channelStore, { playback: true })
    : (req, res, next) => next();

  return [auth, async (req, res) => {
    // hub#1233 — module-log fallback for tests that bypass app middleware.
    if (!req.log) req.log = log;
    try {
      const ct = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ct !== CT) {
        return res.status(415).set('Accept', CT).type('text/plain').send('unsupported media type');
      }

      const arn = decodeURIComponent(req.params.arn);
      const transportId = req.params.transportId;
      req.log = req.log.child({ arn, transportId, sessionId: transportId });

      const ch = await deps.channelStore.get(arn);
      if (!ch) {
        return res.status(404).type('text/plain').send('channel not found');
      }

      const entry = deps.transportManager.transports.get(transportId);
      // The transport must be a consumer in THIS channel: a credential for
      // channel A must not re-ICE a viewer of channel B.
      if (!entry || entry.type !== 'consumer' || entry.roomId !== arn) {
        return res.status(404).type('text/plain').send('transport not found');
      }

      const frag = parseFragment(req.body);
      if (!frag.ufrag && !frag.hasCandidate) {
        return res.status(400).type('text/plain').send('malformed sdp fragment');
      }

      const ifMatch = req.headers['if-match'];
      const isRestart = ifMatch != null && ifMatch !== '';

      if (!isRestart) {
        // Trickle path — mediasoup is ICE-Lite, client candidates arrive via STUN
        // binding requests on the wire; nothing to feed into the SFU.
        req.log.info({ mode: 'trickle' }, 'WHEP PATCH ok');
        return res.status(204).end();
      }

      // Restart path — serialize concurrent restarts on this entry.
      const doRestart = async () => {
        // RFC 7232 §3.1: strong-comparison only. `*` always matches; otherwise
        // a missing validator (undefined entry.etag) MUST NOT match a strong tag.
        if (ifMatch !== '*' && ifMatch !== entry.etag) {
          res.status(412).type('text/plain').send('etag mismatch');
          return;
        }
        if (!frag.ufrag || !frag.pwd) {
          res.status(400).type('text/plain').send('malformed restart fragment');
          return;
        }
        const newIce = await entry.transport.restartIce();
        const newEtag = '"' + crypto.randomBytes(8).toString('hex') + '"';
        entry.etag = newEtag;
        const body = `a=ice-ufrag:${newIce.usernameFragment}\r\na=ice-pwd:${newIce.password}\r\n`;
        req.log.info({ mode: 'restart' }, 'WHEP PATCH ok');
        res.status(200)
          .set('Content-Type', CT)
          .set('ETag', newEtag)
          .send(body);
      };

      entry._patchLock = (entry._patchLock || Promise.resolve())
        .then(doRestart)
        .catch((err) => {
          req.log.error({ err: err && err.message, stack: err && err.stack }, 'WHEP PATCH restart failed');
          if (!res.headersSent) {
            try { res.status(500).type('text/plain').send('ice restart failed'); } catch (_) {}
          }
        });
      await entry._patchLock;
    } catch (err) {
      // Audit fix #4: log internal error details server-side but
      // return a static body to clients. Echoing err.message can
      // expose mediasoup internals + stack frames.
      req.log.error({ err: err && err.message, stack: err && err.stack, transportId: req.params.transportId }, 'WHEP PATCH failed');
      if (!res.headersSent) {
        res.status(500).type('text/plain').send('internal error');
      }
    }
  }];
};
