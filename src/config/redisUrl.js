'use strict';

// OPS-10: Redis auth and TLS from the environment.
//
// Every Redis consumer (node-redis via RedisMeshState, distributed-core's
// pub/sub) takes one URL, so the credentials and TLS choice are folded into
// it here rather than into each client:
//   REDIS_URL       base URL (credentials in it are kept as given)
//   REDIS_USERNAME  ACL user (optional; Redis 6+)
//   REDIS_PASSWORD  AUTH password (from a Secret; never logged)
//   REDIS_TLS=true  switch redis:// to rediss://
// Without the three extras the URL is returned unchanged.

function resolveRedisUrl(baseUrl, env = process.env) {
  if (!baseUrl) return baseUrl;
  const password = env.REDIS_PASSWORD || '';
  const username = env.REDIS_USERNAME || '';
  const tls = String(env.REDIS_TLS || '').toLowerCase() === 'true';
  if (!password && !username && !tls) return baseUrl;
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new Error('REDIS_URL is not a valid URL');
  }
  if (tls && u.protocol === 'redis:') u.protocol = 'rediss:';
  if (password && !u.password) u.password = encodeURIComponent(password);
  if (username && !u.username) u.username = encodeURIComponent(username);
  return u.toString();
}

// For logs: the URL with any password masked.
function redactRedisUrl(url) {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '<invalid redis url>';
  }
}

module.exports = { resolveRedisUrl, redactRedisUrl };
