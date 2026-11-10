/**
 * The channel viewer count in useLVSChat (reducer + session over the real
 * LvsChatClient) and useLVSHangout (wired to lvs-client's
 * viewerCountChanged). No React renderer, as in the other hook tests.
 *
 * Run: node --test test/viewer-count.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { LvsChatClient } from '@connorhoehn/lvs-client';

import { createChatSession, reduceChatState, EMPTY_CHAT_STATE } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ARN = 'arn:aws:ivs:us-east-1:123:channel/chat';
const settle = () => new Promise((r) => setImmediate(r));

test('chat state starts with no viewer count', () => {
  assert.equal(EMPTY_CHAT_STATE.viewerCount, null);
  assert.equal(EMPTY_CHAT_STATE.viewerCountApproximate, false);
});

test('viewerCount action sets the count; repeats and malformed values keep the same state', () => {
  let s = reduceChatState(EMPTY_CHAT_STATE, { type: 'viewerCount', viewerCount: 40, approximate: false });
  assert.equal(s.viewerCount, 40);
  assert.equal(s.viewerCountApproximate, false);
  assert.equal(reduceChatState(s, { type: 'viewerCount', viewerCount: 40, approximate: false }), s);
  for (const bad of [-1, 2.5, '7', null]) {
    assert.equal(reduceChatState(s, { type: 'viewerCount', viewerCount: bad }), s);
  }
  s = reduceChatState(s, { type: 'viewerCount', viewerCount: 41000, approximate: true });
  assert.deepEqual([s.viewerCount, s.viewerCountApproximate], [41000, true]);
  assert.equal(reduceChatState(s, { type: 'reset' }), EMPTY_CHAT_STATE);
});

class FakeChatSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    FakeChatSocket.last = this;
    queueMicrotask(() => {
      this.readyState = 1;
      if (this.onopen) this.onopen({});
    });
  }
  send() {}
  close() { this.readyState = 3; }
  deliver(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
}

function chatToken() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const claims = { arn: ARN, sub: 'alice', capabilities: ['VIEW_MESSAGES'], aud: 'chat', iss: 'lvs', exp: Math.floor(Date.now() / 1000) + 3600 };
  return `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
}

test('a chat session over LvsChatClient reflects the viewer-count EVENT', async () => {
  const session = createChatSession({ createClient: (config) => new LvsChatClient(config) });
  const token = chatToken();
  const release = session.start('k', {
    endpoint: 'http://lvs.test', channelArn: ARN, getAuthToken: async () => token, WebSocketImpl: FakeChatSocket,
  });
  for (let i = 0; i < 5 && !(FakeChatSocket.last && FakeChatSocket.last.readyState === 1); i++) await settle();
  await settle();
  FakeChatSocket.last.deliver({
    Type: 'EVENT', Id: 'e1', EventName: 'viewer-count:changed',
    Attributes: { ViewerCount: '1250', Approximate: 'true' }, SendTime: 't',
  });
  const snap = session.getSnapshot();
  assert.equal(snap.viewerCount, 1250);
  assert.equal(snap.viewerCountApproximate, true);
  release();
  await settle();
});

test('useLVSHangout listens for viewerCountChanged and returns the fields', () => {
  const src = fs.readFileSync(path.join(here, '../src/useLVSHangout.js'), 'utf8');
  assert.match(src, /client\.on\('viewerCountChanged'/);
  const dts = fs.readFileSync(path.join(here, '../src/index.d.ts'), 'utf8');
  for (const field of ['viewerCount', 'viewerCountApproximate']) {
    assert.match(src, new RegExp(`\\b${field}:`), `useLVSHangout does not return ${field}`);
    assert.match(dts, new RegExp(`\\b${field}:`), `index.d.ts does not declare ${field}`);
  }
});
