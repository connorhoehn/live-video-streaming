'use strict';

// VAPID Web Push dispatcher worker.
// Pops jobs from `push:queue` Redis list (BLPOP loop).
// Each job: { userId, title, body, url, icon }
//
// Browser subscriptions stored as a Redis SET at `push:subs:<userId>`
// (members are JSON-encoded PushSubscription objects: { endpoint, keys }).
//
// VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_MAILTO must be set for VAPID
// delivery. EMAIL_BACKEND fallback fires for `invite` and `creator_live`
// types when emailNotifications=true in the user profile.
//
// Usage: require and call start(redis, opts) — the worker runs a BLPOP loop
// until stop() is called.

const log = require('../log').child({ subsystem: 'push-dispatcher' });
const { sendEmail } = require('../services/emailService');

const SUBS_KEY = (uid) => `push:subs:${uid}`;
const PROFILE_KEY = (uid) => `user:profile:${uid}`;
const QUEUE_KEY = 'push:queue';
const BLPOP_TIMEOUT = 5; // seconds

function vapidConfigured() {
  return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_MAILTO);
}

async function dispatchVapid(subscriptions, payload) {
  if (!vapidConfigured() || !subscriptions.length) return { sent: 0, failed: 0 };
  const webpush = require('web-push');
  webpush.setVapidDetails(
    process.env.VAPID_MAILTO,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY,
  );
  const body = JSON.stringify(payload);
  let sent = 0;
  let failed = 0;
  await Promise.all(subscriptions.map(async (sub) => {
    try {
      await webpush.sendNotification(sub, body);
      sent++;
    } catch (e) {
      failed++;
      log.warn({ endpoint: sub.endpoint, err: e.message }, 'push send failed');
    }
  }));
  return { sent, failed };
}

async function dispatchEmail(redis, userId, job) {
  if (!userId) return;
  const raw = await redis.hGetAll(PROFILE_KEY(userId)).catch(() => null);
  if (!raw || raw.emailNotifications !== 'true' || !raw.email) return;
  const subject = job.title || 'New notification';
  const text = job.body || '';
  const url = job.url || '';
  await sendEmail({ to: raw.email, subject, text: `${text}\n\n${url}`, html: null });
}

async function processJob(redis, rawJob) {
  let job;
  try { job = JSON.parse(rawJob); } catch { return; }
  if (!job || !job.userId) return;

  const subsRaw = await redis.sMembers(SUBS_KEY(job.userId)).catch(() => []);
  const subscriptions = subsRaw.map(s => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);

  const payload = {
    title: job.title || 'Notification',
    body: job.body || '',
    url: job.url || '',
    icon: job.icon || '',
  };

  const { sent, failed } = await dispatchVapid(subscriptions, payload);
  log.debug({ userId: job.userId, sent, failed }, 'vapid dispatched');

  // Email fallback for high-priority notification types
  if (job.type === 'invite' || job.type === 'creator_live') {
    await dispatchEmail(redis, job.userId, job).catch(e =>
      log.warn({ err: e.message }, 'email fallback failed')
    );
  }
}

let _running = false;

async function start(redis, { logger } = {}) {
  if (_running) return;
  _running = true;
  const l = logger || log;
  l.info('push-dispatcher started');

  while (_running) {
    try {
      const result = await redis.blPop(QUEUE_KEY, BLPOP_TIMEOUT);
      if (result) {
        const raw = typeof result === 'string' ? result : result.element ?? result[1];
        if (raw) await processJob(redis, raw).catch(e =>
          l.warn({ err: e.message }, 'job processing failed')
        );
      }
    } catch (e) {
      if (!_running) break;
      l.warn({ err: e.message }, 'blpop error, retrying');
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  l.info('push-dispatcher stopped');
}

function stop() { _running = false; }

module.exports = { start, stop, QUEUE_KEY, SUBS_KEY };
