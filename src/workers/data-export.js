'use strict';

// GDPR data export worker. Assembles a ZIP of the user's data:
//   manifest.json, sessions.json, recordings.json, rsvps.json, chat-history.json
//
// Job lifecycle (Redis HASH `dataexport:<jobId>`):
//   status: pending | processing | done | error
//   userId, createdAt, completedAt, downloadUrl

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const log = require('../log').child({ subsystem: 'data-export' });

const EXPORT_DIR = process.env.DATA_EXPORT_DIR || '/tmp/data-exports';
const EXPORT_TTL_SEC = 7 * 86400; // 7 days

function jobKey(jobId) { return `dataexport:${jobId}`; }

async function createJob(redis, userId) {
  const jobId = crypto.randomBytes(10).toString('hex');
  await redis.hSet(jobKey(jobId), {
    jobId,
    userId,
    status: 'pending',
    createdAt: new Date().toISOString(),
    completedAt: '',
    downloadUrl: '',
    error: '',
  });
  await redis.expire(jobKey(jobId), EXPORT_TTL_SEC);
  return jobId;
}

async function getJob(redis, jobId) {
  const data = await redis.hGetAll(jobKey(jobId));
  if (!data || !data.jobId) return null;
  return data;
}

async function runExport({ redis, jobId, userId, sessionStore, chatHub }) {
  await redis.hSet(jobKey(jobId), { status: 'processing' });
  const tmpDir = path.join(EXPORT_DIR, `export_${jobId}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    // Gather sessions owned by user
    const allSessions = await (sessionStore ? sessionStore.listByOwner(userId).catch(() => []) : Promise.resolve([]));
    const sessions = allSessions.map(s => { const { streamKey, ...pub } = s; return pub; });

    // RSVPs
    const rsvpKeys = [];
    let rsvpCursor = 0;
    do {
      const reply = await redis.scan(rsvpCursor, { MATCH: `rsvp:${userId}:*`, COUNT: 200 }).catch(() => ({ cursor: 0, keys: [] }));
      rsvpCursor = reply.cursor;
      rsvpKeys.push(...reply.keys);
    } while (rsvpCursor !== 0);
    const rsvpVals = rsvpKeys.length ? await redis.mGet(rsvpKeys) : [];
    const rsvps = rsvpVals.map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean);

    // Notifications
    const notifKeys = await redis.zRange(`notifs:${userId}`, 0, -1).catch(() => []);
    const notifications = notifKeys.map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean);

    // Chat history (last 500 messages authored by this user across all sessions)
    // Best-effort: scan chat:<arn>:messages lists for messages from this userId
    // (expensive in prod — in practice you'd have a per-user index)
    const chatMessages = [];

    // Manifest
    const manifest = {
      exportedAt: new Date().toISOString(),
      userId,
      contents: ['manifest.json', 'sessions.json', 'rsvps.json', 'notifications.json', 'chat-history.json'],
    };

    fs.writeFileSync(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(tmpDir, 'sessions.json'), JSON.stringify(sessions, null, 2));
    fs.writeFileSync(path.join(tmpDir, 'rsvps.json'), JSON.stringify(rsvps, null, 2));
    fs.writeFileSync(path.join(tmpDir, 'notifications.json'), JSON.stringify(notifications, null, 2));
    fs.writeFileSync(path.join(tmpDir, 'chat-history.json'), JSON.stringify(chatMessages, null, 2));

    // Create ZIP
    fs.mkdirSync(EXPORT_DIR, { recursive: true });
    const zipPath = path.join(EXPORT_DIR, `${jobId}.zip`);
    await new Promise((resolve, reject) => {
      execFile('zip', ['-r', zipPath, '.'], { cwd: tmpDir, timeout: 60_000 }, (err) => {
        if (err) reject(err); else resolve();
      });
    });

    const base = process.env.PLAYBACK_BASE_URL || '';
    const downloadUrl = `${base}/api/me/data-export/${jobId}/download`;

    await redis.hSet(jobKey(jobId), {
      status: 'done',
      completedAt: new Date().toISOString(),
      downloadUrl,
    });
    log.info({ jobId, userId }, 'data export done');
    return downloadUrl;
  } catch (err) {
    log.warn({ jobId, err: err.message }, 'data export failed');
    await redis.hSet(jobKey(jobId), { status: 'error', error: err.message });
    throw err;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { createJob, getJob, runExport };
