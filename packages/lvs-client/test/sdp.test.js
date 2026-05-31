import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeHttpOrigin, httpToWs, resolveResourceUrl, waitForIceGather } from '../src/sdp.js';

test('normalizeHttpOrigin returns http origin for http(s)/ws(s) inputs', () => {
  assert.equal(normalizeHttpOrigin('http://example.com'), 'http://example.com');
  assert.equal(normalizeHttpOrigin('https://example.com:8443/path?q=1'), 'https://example.com:8443');
  assert.equal(normalizeHttpOrigin('ws://example.com'), 'http://example.com');
  assert.equal(normalizeHttpOrigin('wss://example.com:8443'), 'https://example.com:8443');
});

test('normalizeHttpOrigin rejects invalid inputs', () => {
  assert.throws(() => normalizeHttpOrigin(''), /non-empty/);
  assert.throws(() => normalizeHttpOrigin('not a url'), /not a valid URL/);
  assert.throws(() => normalizeHttpOrigin('ftp://example.com'), /protocol must be/);
});

test('httpToWs swaps protocol cleanly', () => {
  assert.equal(httpToWs('http://x'), 'ws://x');
  assert.equal(httpToWs('https://x'), 'wss://x');
  assert.equal(httpToWs('https://x:8443/path'), 'wss://x:8443/path');
});

test('resolveResourceUrl handles absolute + relative + null', () => {
  assert.equal(resolveResourceUrl(null, 'https://x'), null);
  assert.equal(resolveResourceUrl('', 'https://x'), null);
  assert.equal(resolveResourceUrl('https://other/abs', 'https://x'), 'https://other/abs');
  assert.equal(resolveResourceUrl('/api/whip/123', 'https://x'), 'https://x/api/whip/123');
});

test('waitForIceGather resolves immediately when state==complete', async () => {
  const pc = { iceGatheringState: 'complete', addEventListener() {}, removeEventListener() {} };
  await waitForIceGather(pc); // must not hang
  assert.ok(true);
});

test('waitForIceGather resolves on icegatheringstatechange to complete', async () => {
  let stateListener = null;
  const pc = {
    iceGatheringState: 'gathering',
    addEventListener(type, fn) { if (type === 'icegatheringstatechange') stateListener = fn; },
    removeEventListener() {},
  };
  const p = waitForIceGather(pc, 1000);
  pc.iceGatheringState = 'complete';
  stateListener();
  await p;
  assert.ok(true);
});

test('waitForIceGather resolves on timeout when state never completes', async () => {
  const pc = {
    iceGatheringState: 'gathering',
    addEventListener() {},
    removeEventListener() {},
  };
  await waitForIceGather(pc, 50);
  assert.ok(true);
});
