// useLVSRecordings and useLVSHlsPlayer were no-op stubs; they now call the
// LVS routes they are named after. The hooks are thin React state around
// these two pure functions, which is what is tested here:
//   GET /api/channels/:arn/recordings          (Bearer scoped to the arn)
//   GET /api/channels/:arn/dvr/playlist.m3u8   (?from&to, credential as ?token=)
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import { fetchChannelRecordings } from '../src/useLVSRecordings.js';
import { buildDvrPlayback } from '../src/useLVSHlsPlayer.js';
import * as barrel from '../src/index.js';

function fakeFetch(status, body) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('fetchChannelRecordings GETs the channel recordings route with the Bearer credential', async () => {
  const records = [{ recordingId: 'r1', startedAt: '2026-11-09T00:00:00Z', endedAt: '2026-11-09T00:01:00Z', durationMs: 60000, segments: [], destination: 'local' }];
  const f = fakeFetch(200, records);
  const out = await fetchChannelRecordings({ baseUrl: 'https://lvs.example/', channelArn: 'arn:aws:ivs:x:1:channel/a b', authToken: 'tok', fetchImpl: f });
  assert.deepEqual(out, records);
  assert.equal(f.calls[0].url, 'https://lvs.example/api/channels/arn%3Aaws%3Aivs%3Ax%3A1%3Achannel%2Fa%20b/recordings');
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer tok');
});

test('fetchChannelRecordings sends no Authorization header without a token, and accepts a { recordings } envelope', async () => {
  const f = fakeFetch(200, { recordings: [{ recordingId: 'r2' }] });
  const out = await fetchChannelRecordings({ baseUrl: 'https://lvs.example', channelArn: 'arn:c1', fetchImpl: f });
  assert.deepEqual(out, [{ recordingId: 'r2' }]);
  assert.equal(f.calls[0].init.headers.Authorization, undefined);
});

test('fetchChannelRecordings rejects with the HTTP status on a refusal', async () => {
  await assert.rejects(
    fetchChannelRecordings({ baseUrl: 'https://lvs.example', channelArn: 'arn:c1', authToken: 'bad', fetchImpl: fakeFetch(403, { error: 'invalid credentials' }) }),
    (err) => err.status === 403 && err.message === 'HTTP 403',
  );
});

test('buildDvrPlayback composes the DVR playlist URL', () => {
  const r = buildDvrPlayback({ baseUrl: 'https://lvs.example/', channelArn: 'arn:c1', fromIso: '2026-11-09T00:00:00.000Z', toIso: '2026-11-09T01:00:00.000Z' });
  assert.equal(r.ready, true);
  const u = new URL(r.playlistUrl);
  assert.equal(u.origin + u.pathname, 'https://lvs.example/api/channels/arn%3Ac1/dvr/playlist.m3u8');
  assert.equal(u.searchParams.get('from'), '2026-11-09T00:00:00.000Z');
  assert.equal(u.searchParams.get('to'), '2026-11-09T01:00:00.000Z');
  assert.equal(u.searchParams.get('token'), null);
  assert.equal(r.tokenExpiresInSec, null);
});

test('buildDvrPlayback carries the playback token and reports its remaining life', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 600 })}.sig`;
  const r = buildDvrPlayback({ baseUrl: 'https://lvs.example', channelArn: 'arn:c1', fromIso: 'a', toIso: 'b', playbackToken: token });
  assert.equal(new URL(r.playlistUrl).searchParams.get('token'), token);
  assert.ok(r.tokenExpiresInSec > 590 && r.tokenExpiresInSec <= 600);
});

test('buildDvrPlayback is idle until every input is present', () => {
  for (const missing of ['baseUrl', 'channelArn', 'fromIso', 'toIso']) {
    const opts = { baseUrl: 'https://lvs.example', channelArn: 'arn:c1', fromIso: 'a', toIso: 'b', [missing]: null };
    assert.deepEqual(buildDvrPlayback(opts), { playlistUrl: null, tokenExpiresInSec: null, ready: false }, missing);
  }
});

test('the barrel exports the two hooks and no longer exports useLiveCaptions', () => {
  assert.equal(typeof barrel.useLVSRecordings, 'function');
  assert.equal(typeof barrel.useLVSHlsPlayer, 'function');
  assert.equal('useLiveCaptions' in barrel, false);
});
