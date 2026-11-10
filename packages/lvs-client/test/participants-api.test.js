// LvsParticipantsClient against a scripted fetch: the wire shape of
// ListParticipants / GetParticipant / revoke-publish / grant-publish /
// participant-tokens, the credential on every request, arguments the server
// would refuse refused locally, and HTTP refusals as typed LvsRequestErrors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LvsParticipantsClient,
  LvsRequestError,
  LvsAttributesError,
  LvsClient,
  PARTICIPANTS_MAX_PAGE_SIZE,
} from '../src/index.js';
import { makeFetchMock, makeResponse, makeTestJwt } from './_mocks.js';

const ARN = 'arn:aws:ivs:us-east-1:123:stage/s1';
const BASE = `https://lvs.example/api/channels/${encodeURIComponent(ARN)}`;
const P = { participantId: 'nia-j1', channelArn: ARN, attributes: { seat: 'guest' }, state: 'CONNECTED' };

function owner(routes, opts = {}) {
  const fetch = makeFetchMock(routes);
  const api = new LvsParticipantsClient({ endpoint: 'https://lvs.example/', channelArn: ARN, token: 'stream-key-1', fetchImpl: fetch, ...opts });
  return { api, fetch };
}

const json = (status, body, headers = {}) => makeResponse({ status, body: JSON.stringify(body), headers });

test('listParticipants asks for a page with the filters, sends the credential and returns the envelope', async () => {
  const { api, fetch } = owner([{ url: `${BASE}/participants?`, method: 'GET', handler: () => json(200, { participants: [P], nextToken: 'n2' }) }]);
  const out = await api.listParticipants({ filterByState: 'connected', filterByUserId: 'nia', filterByPublished: false, maxResults: 10 });
  assert.deepEqual(out, { participants: [P], nextToken: 'n2', storeTruncated: false });
  const u = new URL(fetch.calls[0].url);
  assert.equal(u.searchParams.get('filterByState'), 'CONNECTED');
  assert.equal(u.searchParams.get('filterByUserId'), 'nia');
  assert.equal(u.searchParams.get('filterByPublished'), 'false');
  assert.equal(u.searchParams.get('maxResults'), '10');
  assert.equal(u.searchParams.get('nextToken'), null);
  assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer stream-key-1');
  assert.equal(fetch.calls[0].init.method, 'GET');
});

test('listParticipants defaults to the largest page, passes nextToken back, and reports a full store', async () => {
  const { api, fetch } = owner([{
    url: `${BASE}/participants?`, method: 'GET',
    handler: () => json(200, { participants: [] }, { 'X-LVS-Participants-Truncated': 'true' }),
  }]);
  const out = await api.listParticipants({ nextToken: 'n2' });
  assert.deepEqual(out, { participants: [], nextToken: null, storeTruncated: true });
  const u = new URL(fetch.calls[0].url);
  assert.equal(u.searchParams.get('maxResults'), String(PARTICIPANTS_MAX_PAGE_SIZE));
  assert.equal(u.searchParams.get('nextToken'), 'n2');
});

test('listParticipants refuses what the server would refuse, without a request', async () => {
  const { api, fetch } = owner([]);
  for (const bad of [
    { filterByState: 'GONE' },
    { filterByUserId: '' },
    { filterByUserId: 'u'.repeat(257) },
    { filterByPublished: 'true' },
    { maxResults: 0 },
    { maxResults: 101 },
    { maxResults: 2.5 },
    { nextToken: '' },
  ]) {
    await assert.rejects(api.listParticipants(bad), (err) => err instanceof LvsRequestError
      && err.code === 'LVS_INVALID_ARGUMENT' && err.local === true && err.status === null, JSON.stringify(bad));
  }
  assert.equal(fetch.calls.length, 0);
});

test('getParticipant encodes the id; an unknown one is LVS_NOT_FOUND with the server text', async () => {
  const { api, fetch } = owner([
    { url: `${BASE}/participants/nia-j1`, method: 'GET', handler: () => json(200, P) },
    { url: `${BASE}/participants/a%2Fb`, method: 'GET', handler: () => json(404, { error: 'participant not found' }) },
  ]);
  assert.deepEqual(await api.getParticipant('nia-j1'), P);
  await assert.rejects(api.getParticipant('a/b'), (err) => err instanceof LvsRequestError
    && err.code === 'LVS_NOT_FOUND' && err.status === 404 && err.serverError === 'participant not found' && err.local === false);
  await assert.rejects(api.getParticipant(''), (err) => err.code === 'LVS_INVALID_ARGUMENT');
  assert.equal(fetch.calls.length, 2);
});

test('revokePublish / grantPublish POST the reason as JSON and resolve with the server answer', async () => {
  const revoked = { participantId: 'nia-j1', channelArn: ARN, changed: true, publishRevoked: true, publishPermission: { state: 'revoked', reason: 'off topic', by: 'streamKey', at: 't' }, participant: P };
  const granted = { ...revoked, publishRevoked: false, publishPermission: { state: 'granted', reason: null, by: 'streamKey', at: 't' } };
  const { api, fetch } = owner([
    { url: `${BASE}/participants/nia-j1/revoke-publish`, method: 'POST', handler: () => json(200, revoked) },
    { url: `${BASE}/participants/nia-j1/grant-publish`, method: 'POST', handler: () => json(200, granted) },
  ]);
  assert.deepEqual(await api.revokePublish('nia-j1', { reason: 'off topic' }), revoked);
  assert.deepEqual(await api.grantPublish('nia-j1'), granted);
  assert.equal(fetch.calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), { reason: 'off topic' });
  assert.deepEqual(JSON.parse(fetch.calls[1].init.body), {});
});

test('a reason over 256 characters, or not a string, is refused locally', async () => {
  const { api, fetch } = owner([]);
  await assert.rejects(api.revokePublish('p1', { reason: 'x'.repeat(257) }), (err) => err.code === 'LVS_INVALID_ARGUMENT');
  await assert.rejects(api.grantPublish('p1', { reason: 5 }), (err) => err.code === 'LVS_INVALID_ARGUMENT');
  assert.equal(fetch.calls.length, 0);
});

test('HTTP refusals map to typed codes', async () => {
  const cases = [[400, 'LVS_BAD_REQUEST'], [401, 'LVS_UNAUTHORIZED'], [403, 'LVS_FORBIDDEN'], [429, 'LVS_RATE_LIMITED'], [503, 'LVS_UNAVAILABLE'], [500, 'LVS_HTTP_ERROR']];
  for (const [status, code] of cases) {
    const { api } = owner([{ url: `${BASE}/participants/p1/revoke-publish`, method: 'POST', handler: () => json(status, { error: `e${status}` }) }]);
    await assert.rejects(api.revokePublish('p1'), (err) => err.code === code && err.status === status && err.serverError === `e${status}`);
  }
});

test('getAuthToken is called before every request; the arn comes from the token when not given', async () => {
  let n = 0;
  const fetch = makeFetchMock([{ url: /\/participants/, handler: () => json(200, { participants: [] }) }]);
  const tokenArn = makeTestJwt({ arn: ARN, participantId: 'nia-j1' });
  const api = new LvsParticipantsClient({ endpoint: 'https://lvs.example', token: tokenArn, getAuthToken: async () => `fresh-${++n}`, fetchImpl: fetch });
  assert.equal(api.channelArn, ARN);
  await api.listParticipants();
  await api.listParticipants();
  assert.deepEqual(fetch.calls.map((c) => c.init.headers.Authorization), ['Bearer fresh-1', 'Bearer fresh-2']);
  assert.throws(() => new LvsParticipantsClient({ endpoint: 'https://lvs.example', token: 'stream-key' }), /channelArn/);
});

test('createParticipantToken checks attributes before sending and posts the mint body', async () => {
  const minted = { participantToken: { token: 't', participantId: 'g1', expirationTime: 'x', capabilities: ['SUBSCRIBE'], duration: 60, attributes: { seat: 'guest' }, expiresAt: 'x' }, token: 't', participantId: 'g1', expiresAt: 'x', role: 'subscriber', arn: ARN };
  const { api, fetch } = owner([{ url: `${BASE}/participant-tokens`, method: 'POST', handler: () => json(200, minted) }]);
  await assert.rejects(api.createParticipantToken({ attributes: { k: 'x'.repeat(1024) } }),
    (err) => err instanceof LvsAttributesError && err.reason === 'TOO_LARGE');
  await assert.rejects(api.createParticipantToken({ role: 'admin' }), (err) => err.code === 'LVS_INVALID_ARGUMENT');
  await assert.rejects(api.createParticipantToken({ ttlSeconds: '60' }), (err) => err.code === 'LVS_INVALID_ARGUMENT');
  assert.equal(fetch.calls.length, 0);
  assert.deepEqual(await api.createParticipantToken({ participantId: 'g1', displayName: 'Guest', attributes: { seat: 'guest' }, ttlSeconds: 3600 }), minted);
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), { role: 'subscriber', participantId: 'g1', displayName: 'Guest', attributes: { seat: 'guest' }, ttlSeconds: 3600 });
});

test('LvsClient reads the participant resource with its own token; a participant token cannot revoke', async () => {
  const fetch = makeFetchMock([
    { url: `${BASE}/participants?`, method: 'GET', handler: () => json(200, { participants: [P] }) },
    { url: `${BASE}/participants/bob-j1/revoke-publish`, method: 'POST', handler: () => json(403, { error: 'admin token, service token or stream key required' }) },
  ]);
  const token = makeTestJwt({ arn: ARN, participantId: 'nia-j1', role: 'publisher' });
  const client = new LvsClient({ endpoint: 'https://lvs.example', token, fetchImpl: fetch, WebSocketImpl: class {}, RTCPeerConnectionImpl: class {} });
  const page = await client.listParticipants({ filterByState: 'CONNECTED' });
  assert.deepEqual(page.participants, [P]);
  assert.equal(fetch.calls[0].init.headers.Authorization, `Bearer ${token}`);
  await assert.rejects(client.revokePublish('bob-j1', { reason: 'x' }), (err) => err.code === 'LVS_FORBIDDEN' && err.status === 403);
});

test('LvsClient built on a stream key (channelArn given) can revoke and grant', async () => {
  const fetch = makeFetchMock([
    { url: `${BASE}/participants/bob-j1/revoke-publish`, method: 'POST', handler: () => json(200, { participantId: 'bob-j1', changed: true, publishRevoked: true }) },
    { url: `${BASE}/participants/bob-j1/grant-publish`, method: 'POST', handler: () => json(200, { participantId: 'bob-j1', changed: true, publishRevoked: false }) },
  ]);
  const client = new LvsClient({ endpoint: 'https://lvs.example', token: 'stream-key-1', channelArn: ARN, fetchImpl: fetch, WebSocketImpl: class {}, RTCPeerConnectionImpl: class {} });
  assert.equal((await client.revokePublish('bob-j1')).publishRevoked, true);
  assert.equal((await client.grantPublish('bob-j1')).publishRevoked, false);
  assert.ok(fetch.calls.every((c) => c.init.headers.Authorization === 'Bearer stream-key-1'));
});
