'use strict';

/**
 * Tests for:
 *   - src/services/groupService.js  (GroupService class)
 *   - src/api/groups/index.js       (REST router)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');
const GroupService = require('../src/services/groupService');

function userToken(userId) {
  return pt.signChat({ arn: 'arn:test', userId, capabilities: ['SEND_MESSAGE'] });
}

async function run(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function mockRedis() {
  const hashes = new Map();
  const sets = new Map();

  function sAdd(key, vals) {
    if (!sets.has(key)) sets.set(key, new Set());
    const s = sets.get(key);
    const items = Array.isArray(vals) ? vals : [vals];
    let added = 0;
    for (const v of items) { if (!s.has(v)) { s.add(v); added++; } }
    return added;
  }

  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    del: async (key) => { hashes.delete(key); sets.delete(key); },
    sAdd: async (key, vals) => sAdd(key, vals),
    sRem: async (key, val) => { const s = sets.get(key); if (s) s.delete(val); },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
    sCard: async (key) => (sets.get(key) || new Set()).size,
  };
}

function makeSvc(redis) {
  return new GroupService({ redisMesh: { client: redis } });
}

function appFetch(app, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const bodyStr = body !== undefined ? JSON.stringify(body) : null;
      const reqHeaders = {
        'Content-Type': 'application/json',
        ...(bodyStr ? { 'Content-Length': String(Buffer.byteLength(bodyStr)) } : {}),
        ...headers,
      };
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: reqHeaders }, res => {
        let data = '';
        res.on('data', d => { data += d; });
        res.on('end', () => {
          server.close();
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      });
      req.on('error', err => { server.close(); reject(err); });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  });
}

function bearer(token) { return { Authorization: `Bearer ${token}` }; }

function makeGroupApp(redis) {
  const app = express();
  const svc = makeSvc(redis);
  const deps = { groupService: svc };
  app.use('/groups', require('../src/api/groups/index')(deps));
  return app;
}

async function main() {
  const results = [];

  // ---- GroupService unit tests ----
  results.push(await run('GroupService: create() returns group with id', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const group = await svc.create({ name: 'Team Alpha', ownerId: 'u1', memberUserIds: ['u2', 'u3'] });
    assert.ok(group.id.startsWith('grp_'));
    assert.strictEqual(group.name, 'Team Alpha');
    assert.strictEqual(group.ownerId, 'u1');
    assert.strictEqual(group.memberCount, 2);
  }));

  results.push(await run('GroupService: get() returns group with memberCount', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const created = await svc.create({ name: 'G1', ownerId: 'u1', memberUserIds: ['u2'] });
    const group = await svc.get(created.id);
    assert.ok(group);
    assert.strictEqual(group.name, 'G1');
    assert.strictEqual(group.memberCount, 1);
  }));

  results.push(await run('GroupService: get() returns null for unknown id', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const group = await svc.get('grp_notexist');
    assert.strictEqual(group, null);
  }));

  results.push(await run('GroupService: listByOwner() returns owned groups', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    await svc.create({ name: 'G1', ownerId: 'owner1' });
    await svc.create({ name: 'G2', ownerId: 'owner1' });
    await svc.create({ name: 'G3', ownerId: 'owner2' }); // different owner
    const groups = await svc.listByOwner('owner1');
    assert.strictEqual(groups.length, 2);
    assert.ok(groups.every(g => g.ownerId === 'owner1'));
  }));

  results.push(await run('GroupService: addMembers() increases memberCount', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const { id } = await svc.create({ name: 'G', ownerId: 'u1' });
    await svc.addMembers(id, ['u2', 'u3', 'u4']);
    const group = await svc.get(id);
    assert.strictEqual(group.memberCount, 3);
  }));

  results.push(await run('GroupService: removeMember() removes from set', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const { id } = await svc.create({ name: 'G', ownerId: 'u1', memberUserIds: ['u2', 'u3'] });
    await svc.removeMember(id, 'u2');
    const members = await svc.getMembers(id);
    assert.ok(!members.includes('u2'));
    assert.ok(members.includes('u3'));
  }));

  results.push(await run('GroupService: getMembers() returns member array', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const { id } = await svc.create({ name: 'G', ownerId: 'u1', memberUserIds: ['a', 'b', 'c'] });
    const members = await svc.getMembers(id);
    assert.strictEqual(members.length, 3);
    assert.ok(members.includes('a') && members.includes('b') && members.includes('c'));
  }));

  results.push(await run('GroupService: delete() removes group and cleans up', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const { id } = await svc.create({ name: 'ToDelete', ownerId: 'u1', memberUserIds: ['u2'] });
    await svc.delete(id, 'u1');
    assert.strictEqual(await svc.get(id), null);
    const ownerGroups = await svc.listByOwner('u1');
    assert.ok(!ownerGroups.some(g => g.id === id));
  }));

  // ---- groups HTTP router ----
  results.push(await run('groups: POST / 401 without auth', async () => {
    const redis = mockRedis();
    const app = makeGroupApp(redis);
    const r = await appFetch(app, 'POST', '/groups', { body: { name: 'G' } });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('groups: POST / 400 for missing name', async () => {
    const redis = mockRedis();
    const app = makeGroupApp(redis);
    const r = await appFetch(app, 'POST', '/groups',
      { body: {}, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('groups: POST / 201 creates group', async () => {
    const redis = mockRedis();
    const app = makeGroupApp(redis);
    const r = await appFetch(app, 'POST', '/groups',
      { body: { name: 'My Team', memberUserIds: ['u2'] }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 201);
    assert.ok(r.body.id);
    assert.strictEqual(r.body.name, 'My Team');
  }));

  results.push(await run('groups: GET / lists groups for owner', async () => {
    const redis = mockRedis();
    const app = makeGroupApp(redis);
    await appFetch(app, 'POST', '/groups',
      { body: { name: 'G1' }, headers: bearer(userToken('u2')) });
    const r = await appFetch(app, 'GET', '/groups',
      { headers: bearer(userToken('u2')) });
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.groups));
    assert.ok(r.body.groups.some(g => g.name === 'G1'));
  }));

  results.push(await run('groups: GET /:id 404 for unknown', async () => {
    const redis = mockRedis();
    const app = makeGroupApp(redis);
    const r = await appFetch(app, 'GET', '/groups/grp_notexist',
      { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('groups: GET /:id 403 for non-owner', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const { id } = await svc.create({ name: 'Private', ownerId: 'owner1' });
    const app = makeGroupApp(redis);
    const r = await appFetch(app, 'GET', `/groups/${id}`,
      { headers: bearer(userToken('other')) });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('groups: GET /:id 200 for owner', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const { id } = await svc.create({ name: 'Mine', ownerId: 'owner1' });
    const app = makeGroupApp(redis);
    const r = await appFetch(app, 'GET', `/groups/${id}`,
      { headers: bearer(userToken('owner1')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.name, 'Mine');
  }));

  results.push(await run('groups: POST /:id/members 400 for empty userIds', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const { id } = await svc.create({ name: 'G', ownerId: 'owner1' });
    const app = makeGroupApp(redis);
    const r = await appFetch(app, 'POST', `/groups/${id}/members`,
      { body: { userIds: [] }, headers: bearer(userToken('owner1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('groups: POST /:id/members 200 adds members', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const { id } = await svc.create({ name: 'G', ownerId: 'owner1' });
    const app = makeGroupApp(redis);
    const r = await appFetch(app, 'POST', `/groups/${id}/members`,
      { body: { userIds: ['u2', 'u3'] }, headers: bearer(userToken('owner1')) });
    assert.strictEqual(r.status, 200);
    assert.ok(typeof r.body.added === 'number');
  }));

  results.push(await run('groups: DELETE /:id/members/:userId 204', async () => {
    const redis = mockRedis();
    const svc = makeSvc(redis);
    const { id } = await svc.create({ name: 'G', ownerId: 'owner1', memberUserIds: ['todelete'] });
    const app = makeGroupApp(redis);
    const r = await appFetch(app, 'DELETE', `/groups/${id}/members/todelete`,
      { headers: bearer(userToken('owner1')) });
    assert.strictEqual(r.status, 204);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
