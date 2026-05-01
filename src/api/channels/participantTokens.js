const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/participant-tokens
// Auth: Bearer streamKey (channel owner only).
// Body: { role: 'publisher'|'subscriber', ttlSeconds?: number }

const { sign } = require('../../auth/participantTokens');
const bearerAuthFactory = require('../../auth/bearerAuth');

module.exports = (deps) => {
  const auth = bearerAuthFactory(deps.channelStore)({ allowStreamKey: true, allowJwt: false });

  return [auth, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const role = (req.body && req.body.role) || 'subscriber';
      const ttlSeconds = (req.body && req.body.ttlSeconds) || 3600;
      if (role !== 'publisher' && role !== 'subscriber') {
        return res.status(400).json({ error: 'invalid role' });
      }
      const token = sign({ arn, role, ttlSeconds });
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      res.json({ token, expiresAt, role, arn });
    } catch (e) { res.status(500).json({ error: e.message }); }
  }];
};
