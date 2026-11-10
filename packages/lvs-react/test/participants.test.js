// useLVSParticipants: the reducer and client factory behind it, and the hook
// rendered (test/_hookHarness.js) over lvs-client's LvsParticipantsClient
// with a scripted fetch.
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsParticipantsClient } from '@connorhoehn/lvs-client';
import { makeFetchMock, makeResponse } from '../../lvs-client/test/_mocks.js';
import { canRenderHooks, installFakeReact, until } from './_hookHarness.js';

const ARN = 'arn:aws:ivs:us-east-1:123:stage/s1';
const BASE = `https://lvs.example/api/channels/${encodeURIComponent(ARN)}`;
const json = (status, body) => makeResponse({ status, body: JSON.stringify(body) });
const rec = (id, extra = {}) => ({ participantId: id, channelArn: ARN, attributes: {}, state: 'CONNECTED', publishRevoked: false, ...extra });

// The module imports react: load it only after the redirect is installed.
async function participantsModule() {
  if (canRenderHooks) installFakeReact();
  return import('../src/useLVSParticipants.js');
}

test('reduceParticipantsState: pages replace or append (de-duplicated), answers replace one entry', async () => {
  const { reduceParticipantsState, EMPTY_PARTICIPANTS_STATE } = await participantsModule();
  let s = reduceParticipantsState(EMPTY_PARTICIPANTS_STATE, { type: 'page', page: { participants: [rec('a'), rec('b')], nextToken: 'n2', storeTruncated: false } });
  assert.deepEqual(s.participants.map((p) => p.participantId), ['a', 'b']);
  assert.equal(s.nextToken, 'n2');
  s = reduceParticipantsState(s, { type: 'page', page: { participants: [rec('b', { state: 'DISCONNECTED' }), rec('c')], nextToken: null, storeTruncated: true }, append: true });
  assert.deepEqual(s.participants.map((p) => [p.participantId, p.state]), [['a', 'CONNECTED'], ['b', 'DISCONNECTED'], ['c', 'CONNECTED']]);
  assert.equal(s.nextToken, null);
  assert.equal(s.storeTruncated, true);
  const revoked = rec('b', { publishRevoked: true });
  const after = reduceParticipantsState(s, { type: 'participant', participant: revoked });
  assert.equal(after.participants[1], revoked);
  assert.equal(after.participants[0], s.participants[0]);
  assert.equal(reduceParticipantsState(s, { type: 'participant', participant: rec('zz') }), s, 'an unknown participant changes nothing');
  assert.equal(reduceParticipantsState(s, { type: 'participant', participant: null }), s);
  assert.equal(reduceParticipantsState(s, { type: 'reset' }), EMPTY_PARTICIPANTS_STATE);
  const fresh = reduceParticipantsState(s, { type: 'page', page: { participants: [rec('x')] } });
  assert.deepEqual(fresh.participants.map((p) => p.participantId), ['x'], 'a first page replaces');
  assert.equal(fresh.storeTruncated, false);
});

test('createParticipantsClient builds an LvsParticipantsClient with the given credential', async () => {
  const { createParticipantsClient } = await participantsModule();
  const fetchImpl = makeFetchMock([{ url: /\/participants/, handler: () => json(200, { participants: [] }) }]);
  const withKey = createParticipantsClient({ baseUrl: 'https://lvs.example', channelArn: ARN, authToken: 'stream-key', fetchImpl });
  assert.ok(withKey instanceof LvsParticipantsClient);
  await withKey.listParticipants();
  let n = 0;
  const withProvider = createParticipantsClient({ baseUrl: 'https://lvs.example', channelArn: ARN, getAuthToken: () => `p-${++n}`, fetchImpl });
  await withProvider.listParticipants();
  assert.deepEqual(fetchImpl.calls.map((c) => c.init.headers.Authorization), ['Bearer stream-key', 'Bearer p-1']);
});

async function mount(t, props, routes) {
  const { useLVSParticipants } = await participantsModule();
  const { renderHook } = await import('./_fakeReact.js');
  const fetch = makeFetchMock(routes);
  const saved = globalThis.fetch;
  globalThis.fetch = fetch;
  const hook = renderHook(useLVSParticipants, props);
  t.after(() => { hook.unmount(); globalThis.fetch = saved; });
  return { hook, fetch };
}

test('useLVSParticipants lists on mount, loads more, and replaces an entry after revoke and grant',
  { skip: !canRenderHooks && 'module.registerHooks not available' }, async (t) => {
    const { hook, fetch } = await mount(t, { baseUrl: 'https://lvs.example', channelArn: ARN, authToken: 'stream-key', filterByState: 'CONNECTED', maxResults: 1 }, [
      {
        url: `${BASE}/participants?`, method: 'GET',
        handler: ({ url }) => (new URL(url).searchParams.get('nextToken')
          ? json(200, { participants: [rec('bob-j1')] })
          : json(200, { participants: [rec('nia-j1')], nextToken: 'n2' })),
      },
      { url: `${BASE}/participants/bob-j1/revoke-publish`, method: 'POST', handler: () => json(200, { participantId: 'bob-j1', changed: true, publishRevoked: true, participant: rec('bob-j1', { publishRevoked: true, capabilities: ['SUBSCRIBE'] }) }) },
      { url: `${BASE}/participants/bob-j1/grant-publish`, method: 'POST', handler: () => json(200, { participantId: 'bob-j1', changed: true, publishRevoked: false, participant: rec('bob-j1') }) },
    ]);
    await until(() => hook.result.participants.length === 1 && !hook.result.isLoading, 2000, 'first page');
    assert.equal(hook.result.nextToken, 'n2');
    const q = new URL(fetch.calls[0].url).searchParams;
    assert.equal(q.get('filterByState'), 'CONNECTED');
    assert.equal(q.get('maxResults'), '1');
    assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer stream-key');

    assert.equal(await hook.result.loadMore(), true);
    await until(() => hook.result.participants.length === 2, 2000, 'second page');
    assert.equal(hook.result.nextToken, null);
    assert.equal(await hook.result.loadMore(), false);

    const res = await hook.result.revokePublish('bob-j1', { reason: 'spam' });
    assert.equal(res.publishRevoked, true);
    await until(() => hook.result.participants[1].publishRevoked === true, 2000, 'entry replaced');
    assert.deepEqual(JSON.parse(fetch.calls.find((c) => /revoke-publish/.test(c.url)).init.body), { reason: 'spam' });
    await hook.result.grantPublish('bob-j1');
    await until(() => hook.result.participants[1].publishRevoked === false, 2000, 'granted');
    assert.equal(hook.result.error, null);
  });

test('useLVSParticipants: a refused revoke sets error and rejects; without a channel it stays idle',
  { skip: !canRenderHooks && 'module.registerHooks not available' }, async (t) => {
    const { hook, fetch } = await mount(t, { baseUrl: 'https://lvs.example', channelArn: ARN, getAuthToken: () => 'participant-jwt' }, [
      { url: `${BASE}/participants?`, method: 'GET', handler: () => json(200, { participants: [rec('bob-j1')] }) },
      { url: `${BASE}/participants/bob-j1/revoke-publish`, method: 'POST', handler: () => json(403, { error: 'admin token, service token or stream key required' }) },
    ]);
    await until(() => hook.result.participants.length === 1, 2000, 'list');
    await assert.rejects(hook.result.revokePublish('bob-j1'), (err) => err.code === 'LVS_FORBIDDEN');
    await until(() => hook.result.error !== null, 2000, 'error');
    assert.match(hook.result.error, /403/);
    assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer participant-jwt');

    hook.rerender({ baseUrl: 'https://lvs.example', channelArn: null, authToken: 'k' });
    await until(() => hook.result.participants.length === 0, 2000, 'reset');
    const calls = fetch.calls.length;
    hook.result.refetch();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetch.calls.length, calls, 'idle: no request');
    await assert.rejects(hook.result.revokePublish('bob-j1'), /needs baseUrl, channelArn and a credential/);
  });
