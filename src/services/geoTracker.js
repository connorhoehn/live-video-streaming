'use strict';

// Geo-heatmap tracker. Resolves a viewer IP to a country code (anonymized —
// no IP ever persisted) and increments the per-session geo counter.
//
// Backend env: GEOIP_BACKEND=none|ipapi|maxmind
// Counts stored in `analytics:<sessionId>:geo` HASH (country -> count).
// Surfaced through analyticsCollector.computeSummary via geoByCountry field.

const BACKEND = process.env.GEOIP_BACKEND || 'none';
const log = require('../log').child({ subsystem: 'geo-tracker' });

async function lookupNone() { return null; }

async function lookupIpApi(ip) {
  // ip-api.com free tier — no key required, 45 req/min
  try {
    const fetch = (await import('node-fetch')).default;
    const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=countryCode`, { timeout: 3000 });
    const data = await res.json();
    return data.countryCode || null;
  } catch { return null; }
}

async function lookupMaxmind(ip) {
  const dbPath = process.env.MAXMIND_DB_PATH;
  if (!dbPath) return null;
  try {
    const { Reader } = require('@maxmind/geoip2-node');
    const reader = await Reader.open(dbPath);
    const result = reader.country(ip);
    return result.country && result.country.isoCode || null;
  } catch { return null; }
}

async function resolveCountry(ip) {
  if (!ip || BACKEND === 'none') return null;
  try {
    switch (BACKEND) {
      case 'ipapi': return await lookupIpApi(ip);
      case 'maxmind': return await lookupMaxmind(ip);
      default: return null;
    }
  } catch (e) {
    log.warn({ err: e.message, backend: BACKEND }, 'geo lookup failed');
    return null;
  }
}

/**
 * Track a viewer join event — resolves country and increments geo counter.
 * IP is never stored; only the country code is written.
 */
async function trackViewerJoin(redis, sessionId, ip) {
  const country = await resolveCountry(ip);
  if (!country || !redis) return;
  const geoKey = `analytics:${sessionId}:geo`;
  await redis.hIncrBy(geoKey, country, 1).catch(() => {});
}

module.exports = { trackViewerJoin, resolveCountry, BACKEND };
