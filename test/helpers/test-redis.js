'use strict';

/**
 * Where tests that touch a real Redis connect. They never use db 0 (the
 * shared local Redis keeps its working data there): the URL is rewritten to
 * logical db `TEST_REDIS_DB` (default 13), whatever db `REDIS_URL` names.
 * Host/credentials still come from `REDIS_URL` (default localhost:6379).
 */

const DEFAULT_TEST_DB = 13;

function testRedisDb() {
  const raw = process.env.TEST_REDIS_DB;
  const db = raw === undefined || raw === '' ? DEFAULT_TEST_DB : Number(raw);
  if (!Number.isInteger(db) || db < 1 || db > 15) {
    throw new Error(`TEST_REDIS_DB must be an integer 1-15 (db 0 is never used by tests), got ${raw}`);
  }
  return db;
}

function testRedisUrl() {
  const u = new URL(process.env.REDIS_URL || 'redis://localhost:6379');
  u.pathname = `/${testRedisDb()}`;
  return u.toString();
}

module.exports = { testRedisUrl, testRedisDb, DEFAULT_TEST_DB };
