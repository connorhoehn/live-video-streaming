'use strict';

// Recurring meeting series backed by Redis.
// Key: `series:<id>`        STRING  JSON series record
// Key: `series:all`         ZSET    id -> createdAt ms
// Key: `series:<id>:sessions`  ZSET sessionId -> scheduledFor ms
//
// RRULE subset supported: FREQ=DAILY|WEEKLY|MONTHLY, COUNT=n, UNTIL=YYYYMMDDTHHMMSSZ, INTERVAL=n

const crypto = require('crypto');

function parseRrule(rrule) {
  const parts = {};
  for (const seg of rrule.toUpperCase().replace(/^RRULE:/, '').split(';')) {
    const [k, v] = seg.split('=');
    if (k && v !== undefined) parts[k] = v;
  }
  return {
    freq: parts.FREQ || 'WEEKLY',
    interval: parseInt(parts.INTERVAL, 10) || 1,
    count: parts.COUNT ? parseInt(parts.COUNT, 10) : null,
    until: parts.UNTIL ? parseUntil(parts.UNTIL) : null,
    byday: parts.BYDAY || null,
  };
}

function parseUntil(s) {
  // YYYYMMDDTHHMMSSZ or YYYYMMDD
  const m = s.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/);
  if (!m) return null;
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]||'00'}:${m[5]||'00'}:${m[6]||'00'}Z`);
}

function nextOccurrence(freq, interval, from) {
  const d = new Date(from);
  switch (freq) {
    case 'DAILY': d.setUTCDate(d.getUTCDate() + interval); break;
    case 'WEEKLY': d.setUTCDate(d.getUTCDate() + 7 * interval); break;
    case 'MONTHLY': d.setUTCMonth(d.getUTCMonth() + interval); break;
    default: d.setUTCDate(d.getUTCDate() + 7 * interval);
  }
  return d;
}

// Expand occurrences between from and to dates
function expandOccurrences(rruleStr, dtstart, from, to, maxCount = 100) {
  const rule = parseRrule(rruleStr);
  const results = [];
  let current = new Date(dtstart);
  let count = 0;

  while (current <= to) {
    if (current >= from) {
      results.push(new Date(current));
    }
    count++;
    if (rule.count && count >= rule.count) break;
    if (rule.until && current >= rule.until) break;
    if (results.length >= maxCount) break;
    current = nextOccurrence(rule.freq, rule.interval, current);
  }
  return results;
}

async function createSeries(redis, { ownerId, rrule, dtstart, sessionTemplate }) {
  const id = `series_${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();
  const record = {
    id, ownerId, rrule, dtstart: new Date(dtstart).toISOString(),
    sessionTemplate: sessionTemplate || {},
    createdAt: new Date(now).toISOString(),
    cancelledAt: null,
  };
  await redis.set(`series:${id}`, JSON.stringify(record));
  await redis.zAdd('series:all', { score: now, value: id });
  return record;
}

async function getSeries(redis, id) {
  const raw = await redis.get(`series:${id}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function cancelSeries(redis, id, { cancelledAt } = {}) {
  const s = await getSeries(redis, id);
  if (!s) return null;
  s.cancelledAt = cancelledAt || new Date().toISOString();
  await redis.set(`series:${id}`, JSON.stringify(s));
  return s;
}

async function getOccurrences(redis, id, { from, to } = {}) {
  const s = await getSeries(redis, id);
  if (!s) return null;
  const fromDate = from ? new Date(from) : new Date();
  const toDate = to ? new Date(to) : new Date(fromDate.getTime() + 90 * 86400_000);
  const occurrences = expandOccurrences(s.rrule, new Date(s.dtstart), fromDate, toDate);
  return occurrences.map(d => ({ scheduledFor: d.toISOString() }));
}

module.exports = { createSeries, getSeries, cancelSeries, getOccurrences, expandOccurrences };
