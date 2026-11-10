'use strict';
/**
 * Pure parts of the participant resource (src/services/participantStore.js):
 * client information from a join request, the participant id behind a
 * viewer transport's token identities, and the record → API view (live
 * pods, publish permission, reduced view).
 *
 * Run: node --test test/services/participant-store-views.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseUserAgent, clientInfo, inferParticipantKey, profileFromIdentities, profileFromClaims, participantView,
} = require('../../src/services/participantStore');
const { deriveMemberId } = require('../../src/auth/memberId');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/views';

describe('client information', () => {
  it('names the browser and OS families from User-Agent', () => {
    const cases = [
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.70',
        { browserName: 'Edge', browserVersion: '131.0.2903.70', osName: 'Windows', osVersion: '10.0' }],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
        { browserName: 'Safari', browserVersion: '17.5', osName: 'iOS', osVersion: '17.5' }],
      ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
        { browserName: 'Chrome', browserVersion: '130.0.0.0', osName: 'Android', osVersion: '14' }],
      ['Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
        { browserName: 'Firefox', browserVersion: '133.0', osName: 'Linux', osVersion: null }],
      ['libobs/31.0.0', { browserName: null, browserVersion: null, osName: null, osVersion: null }],
    ];
    for (const [ua, want] of cases) assert.deepEqual(parseUserAgent(ua), want, ua);
    assert.deepEqual(parseUserAgent(undefined), { browserName: null, browserVersion: null, osName: null, osVersion: null });
  });

  it('takes the SDK version from the header or the query, refusing junk', () => {
    assert.equal(clientInfo({ 'x-lvs-sdk-version': 'lvs-client/0.6.0' }, {}).sdkVersion, 'lvs-client/0.6.0');
    assert.equal(clientInfo({}, { sdkVersion: 'lvs-react/0.8.0' }).sdkVersion, 'lvs-react/0.8.0');
    assert.equal(clientInfo({ 'x-lvs-sdk-version': '<script>' }, {}).sdkVersion, null);
    assert.equal(clientInfo({ 'x-lvs-sdk-version': 'x'.repeat(65) }, {}).sdkVersion, null);
    assert.equal(clientInfo({ 'user-agent': 'u'.repeat(400) }, {}).userAgent.length, 256);
  });
});

describe('identities', () => {
  const mid = deriveMemberId(ARN, 'pat');

  it('a viewer transport names the token participantId second when it has all three identities', () => {
    assert.equal(inferParticipantKey([mid, 'pat-j1', 'pat']), 'pat-j1');
    // participantId claim equal to the memberId (sign() without a participantId).
    assert.equal(inferParticipantKey([mid, 'pat']), mid);
    assert.equal(inferParticipantKey(['solo']), 'solo');
    assert.equal(inferParticipantKey([]), null);
    assert.deepEqual(profileFromIdentities(ARN, [mid, 'pat-j1', 'pat']), { identities: [mid, 'pat-j1', 'pat'], userId: 'pat', memberId: mid });
    assert.deepEqual(profileFromIdentities(ARN, ['solo']), { identities: ['solo'] });
  });

  it('token claims give the record identity, role and non-empty attributes only', () => {
    const p = profileFromClaims({ arn: ARN, role: 'publisher', sub: 'pat', mid, participantId: 'pat-j1', displayName: 'Pat', attributes: {} });
    assert.equal(p.attributes, null);
    assert.equal(p.role, 'publisher');
    assert.deepEqual(p.identities, [mid, 'pat-j1', 'pat']);
    assert.equal(profileFromClaims({ role: 'admin' }).role, null);
  });
});

describe('participant view', () => {
  const raw = {
    rec: {
      participantId: 'pat-j1', channelArn: ARN, userId: 'pat', memberId: 'm', displayName: 'Pat',
      attributes: '{"seat":"host"}', role: 'publisher', published: '1', credential: 'participantToken',
      identities: '["m","pat-j1","pat"]', firstJoinTime: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:05:00.000Z',
      browserName: 'Chrome', userAgent: 'ua',
    },
    conns: {
      'ws-1': JSON.stringify({ pod: 'a#1', kind: 'stage-socket' }),
      'whip-t1': JSON.stringify({ pod: 'b#1', kind: 'whip' }),
    },
    tracks: { p2: JSON.stringify({ pod: 'b#1', kind: 'video', source: 'camera', muted: true }) },
  };

  it('counts only connections and tracks of live pods', () => {
    const both = participantView(raw, { alive: new Set(['a#1', 'b#1']), full: true });
    assert.equal(both.state, 'CONNECTED');
    assert.deepEqual(both.connections, { stageSocket: 1, whip: 1, whep: 0 });
    assert.deepEqual(both.publishing, [{ producerId: 'p2', kind: 'video', source: 'camera', muted: true }]);
    const aOnly = participantView(raw, { alive: new Set(['a#1']), full: true });
    assert.equal(aOnly.state, 'CONNECTED');
    assert.deepEqual(aOnly.publishing, []);
    const none = participantView(raw, { alive: new Set(), full: true });
    assert.equal(none.state, 'DISCONNECTED');
    assert.equal(none.disconnectTime, '2026-01-01T00:05:00.000Z', 'a crashed pod: the last heartbeat');
  });

  it('a revocation removes PUBLISH; a grant adds it to a subscriber', () => {
    const alive = new Set(['a#1']);
    const revoked = participantView(raw, { alive, control: { state: 'revoked', reason: 'r', by: 'admin', at: 't' }, full: true });
    assert.deepEqual(revoked.capabilities, ['SUBSCRIBE']);
    assert.equal(revoked.publishRevoked, true);
    assert.deepEqual(revoked.publishPermission, { state: 'revoked', reason: 'r', by: 'admin', at: 't' });
    const sub = { ...raw, rec: { ...raw.rec, role: 'subscriber' } };
    assert.deepEqual(participantView(sub, { alive }).capabilities, ['SUBSCRIBE']);
    assert.deepEqual(participantView(sub, { alive, control: { state: 'granted' } }).capabilities, ['PUBLISH', 'SUBSCRIBE']);
  });

  it('the reduced view leaves out owner-level fields', () => {
    const v = participantView(raw, { alive: new Set(['a#1']) });
    assert.deepEqual(Object.keys(v).sort(), [
      'attributes', 'capabilities', 'channelArn', 'disconnectTime', 'displayName', 'firstJoinTime',
      'memberId', 'participantId', 'published', 'publishing', 'role', 'state', 'userId',
    ]);
    assert.deepEqual(v.attributes, { seat: 'host' });
  });
});
