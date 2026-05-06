'use strict';

// Shared auth helpers for session endpoints.
// Owner = admin token OR JWT with sub matching session.ownerId.

function isAdminToken(req) {
  const adminToken = process.env.ADMIN_TOKEN || 'admin';
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  return !!(m && m[1].trim() === adminToken);
}

// Extract userId from JWT sub, or return null if no valid JWT.
// Does NOT throw — callers handle the null case.
async function resolveOwnerId(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const tok = m[1].trim();
  if (tok === (process.env.ADMIN_TOKEN || 'admin')) return null;
  try {
    const { verify } = require('../../auth/participantTokens');
    const decoded = verify(tok);
    return decoded.sub || null;
  } catch (_) {
    return null;
  }
}

async function requireOwner(req, session) {
  if (isAdminToken(req)) return true;
  const userId = await resolveOwnerId(req);
  return userId && userId === session.ownerId;
}

module.exports = { isAdminToken, resolveOwnerId, requireOwner };
