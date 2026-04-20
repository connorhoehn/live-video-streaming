// Unified Bearer auth — accepts streamKey and/or JWT participant token.
// Sets req.channel + req.authMode='streamKey', or req.token + req.authMode='jwt'.

const { verify } = require('./participantTokens');

module.exports = (channelStore) => ({ allowStreamKey, allowJwt, requireRole } = {}) =>
  async (req, res, next) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      if (!m) return res.status(401).json({ error: 'missing bearer token' });
      const tok = m[1].trim();

      if (allowStreamKey) {
        const ch = await channelStore.resolveByKey(tok);
        if (ch && ch.arn === arn) {
          req.channel = ch;
          req.authMode = 'streamKey';
          return next();
        }
      }

      if (allowJwt) {
        try {
          const decoded = verify(tok);
          if (decoded.arn === arn && (!requireRole || decoded.role === requireRole)) {
            req.token = decoded;
            req.authMode = 'jwt';
            return next();
          }
        } catch (_) { /* fall through to 403 */ }
      }

      return res.status(403).json({ error: 'invalid credentials' });
    } catch (e) { res.status(500).json({ error: e.message }); }
  };
