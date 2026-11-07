'use strict';
/**
 * /api/event-subscriptions is ops-only and refuses webhook targets that point
 * inside the network.
 *
 * Before: anyone could register a webhook for every event (a server-side
 * request forgery channel into the VPC and the instance metadata service) or
 * delete platform-api's own subscription.
 *
 * Run: node --test test/api/event-subscriptions-auth.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'event-subs-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.LVS_WEBHOOK_ALLOWED_HOSTS;

const subscriptionsRouter = require('../../src/api/event-subscriptions');
const { validateWebhookTarget } = require('../../src/utils/webhookTarget');

describe('validateWebhookTarget', () => {
  const refused = [
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/hook',
    'http://localhost:3001/hook',
    'http://127.0.0.1/hook',
    'http://[::1]/hook',
    'http://172.16.4.2/hook',
    'http://192.168.1.10/hook',
    'http://100.64.0.1/hook',
    'http://0.0.0.0/hook',
    'http://[fd00:ec2::254]/hook',
    'http://[fe80::1]/hook',
    'http://[::ffff:169.254.169.254]/hook',
    'ftp://93.184.216.34/hook',
    'file:///etc/passwd',
  ];
  for (const url of refused) {
    it(`refuses ${url}`, async () => {
      const out = await validateWebhookTarget(url);
      assert.equal(out.ok, false, JSON.stringify(out));
    });
  }

  it('refuses a public-looking hostname that resolves to a private address', async () => {
    const lookup = async () => [{ address: '10.1.2.3', family: 4 }];
    const out = await validateWebhookTarget('https://hooks.example.com/x', { lookup });
    assert.equal(out.ok, false);
  });

  it('refuses when any resolved address is private', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }];
    const out = await validateWebhookTarget('https://hooks.example.com/x', { lookup });
    assert.equal(out.ok, false);
  });

  it('refuses a hostname that does not resolve', async () => {
    const lookup = async () => { throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' }); };
    const out = await validateWebhookTarget('https://nowhere.invalid/x', { lookup });
    assert.equal(out.ok, false);
  });

  it('accepts a public address', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const out = await validateWebhookTarget('https://hooks.example.com/x', { lookup });
    assert.equal(out.ok, true, JSON.stringify(out));
  });

  it('accepts an operator-allowlisted internal host', async () => {
    const lookup = async () => [{ address: '10.0.3.7', family: 4 }];
    const out = await validateWebhookTarget('http://platform-api:3001/hooks/lvs', {
      lookup, allowedHosts: ['platform-api'],
    });
    assert.equal(out.ok, true, JSON.stringify(out));
  });

  it('never allows the metadata address, even for an allowlisted host', async () => {
    const lookup = async () => [{ address: '169.254.169.254', family: 4 }];
    const out = await validateWebhookTarget('http://platform-api/x', { lookup, allowedHosts: ['platform-api'] });
    assert.equal(out.ok, false);
  });
});

describe('the router', () => {
  let server;
  let base;
  const subs = [];

  before(async () => {
    const app = express();
    app.use('/api/event-subscriptions', subscriptionsRouter({
      webhookDispatcher: {
        subscribe(url, filter) { const s = { id: `s${subs.length + 1}`, url, filter }; subs.push(s); return s; },
        unsubscribe() { return true; },
        getSubscriptions() { return subs; },
      },
      webhookTargetLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    }));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}/api/event-subscriptions`;
  });
  after(() => new Promise((r) => server.close(r)));

  async function call(method, p, { token, body } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return res.status;
  }

  it('POST without a token → 401 and nothing is registered', async () => {
    assert.equal(await call('POST', '/', { body: { url: 'https://hooks.example.com/x' } }), 401);
    assert.equal(subs.length, 0);
  });

  it('GET without a token → 401', async () => {
    assert.equal(await call('GET', '/'), 401);
  });

  it('DELETE without a token → 401', async () => {
    assert.equal(await call('DELETE', '/s1'), 401);
  });

  it('POST with the ops/admin token to the metadata address → 400', async () => {
    assert.equal(await call('POST', '/', { token: ADMIN, body: { url: 'http://169.254.169.254/latest/meta-data/' } }), 400);
    assert.equal(subs.length, 0);
  });

  it('POST with the ops/admin token to a public target → 201', async () => {
    assert.equal(await call('POST', '/', { token: ADMIN, body: { url: 'https://hooks.example.com/x' } }), 201);
    assert.equal(subs.length, 1);
  });
});
