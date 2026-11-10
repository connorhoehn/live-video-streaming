'use strict';
/**
 * X-LVS-Signature-V2 has one implementation (webhookDispatcher.signV2),
 * shared by outbound webhooks and the chat message review handler:
 *   - `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`
 *   - a receiver recomputes it from the timestamp it reads
 *   - messageReview's headers are exactly signV2's value
 *
 * Run: node --test test/webhook-sign-v2.test.js
 */

const { it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { signV2 } = require('../src/services/webhookDispatcher');
const { signatureHeaders } = require('../src/chat/messageReview');

const SECRET = 'sign-v2-secret';
const BODY = Buffer.from(JSON.stringify({ hello: 'world' }));
const NOW = Date.UTC(2026, 10, 10, 12, 0, 0, 750);

it('signs "<t>.<body>" with t in whole seconds', () => {
  const header = signV2(SECRET, BODY, NOW);
  const t = Math.floor(NOW / 1000);
  const expected = crypto.createHmac('sha256', SECRET).update(`${t}.${BODY.toString()}`).digest('hex');
  assert.equal(header, `t=${t},v1=${expected}`);
});

it('a receiver can verify it from the header alone', () => {
  const header = signV2(SECRET, BODY, NOW);
  const { t, v1 } = Object.fromEntries(header.split(',').map((kv) => kv.split('=')));
  const mac = crypto.createHmac('sha256', SECRET).update(`${t}.`).update(BODY).digest('hex');
  assert.ok(crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(v1)));
  assert.notEqual(signV2('other-secret', BODY, NOW), header);
});

it('the review handler sends signV2 and its timestamp', () => {
  const headers = signatureHeaders(SECRET, BODY, new Date(NOW));
  assert.equal(headers['X-LVS-Signature-V2'], signV2(SECRET, BODY, NOW));
  assert.equal(headers['X-Webhook-Timestamp'], new Date(NOW).toISOString());
});

it('no secret, no signature header', () => {
  const headers = signatureHeaders(null, BODY, new Date(NOW));
  assert.equal(headers['X-LVS-Signature-V2'], undefined);
});
