// Channel viewer count delivered over the chat socket as an EVENT frame
// (`viewer-count:changed`, string attributes as IVS event attributes are).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import { LvsChatClient, CHAT_EVENT_VIEWER_COUNT } from '../src/index.js';

const ARN = 'arn:aws:ivs:us-east-1:123:channel/chat';

function chatToken() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const claims = { arn: ARN, sub: 'alice', capabilities: ['VIEW_MESSAGES'], aud: 'chat', iss: 'lvs', exp: Math.floor(Date.now() / 1000) + 3600 };
  return `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
}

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
  close(code, reason) { this.readyState = 3; this.closedWith = { code, reason }; }
  deliver(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
}

function viewerCountFrame(attributes, sendTime = 't') {
  return { Type: 'EVENT', Id: 'e', EventName: CHAT_EVENT_VIEWER_COUNT, Attributes: attributes, SendTime: sendTime };
}

async function connected() {
  const c = new LvsChatClient({ endpoint: 'http://lvs.test', channelArn: ARN, token: chatToken(), WebSocketImpl: FakeChatSocket });
  await c.connect();
  return { c, ws: FakeChatSocket.last };
}

test('the EventName constant matches the server', () => {
  assert.equal(CHAT_EVENT_VIEWER_COUNT, 'viewer-count:changed');
});

test('viewer-count EVENT sets viewerCount and emits viewerCountChanged plus the generic event', async () => {
  const { c, ws } = await connected();
  assert.equal(c.viewerCount, null);
  assert.equal(c.viewerCountApproximate, false);
  const named = [];
  const generic = [];
  c.on('viewerCountChanged', (e) => named.push(e));
  c.on('event', (e) => generic.push(e.eventName));
  ws.deliver(viewerCountFrame({ ViewerCount: '42', Approximate: 'false' }, 's1'));
  ws.deliver(viewerCountFrame({ ViewerCount: '120000', Approximate: 'true' }, 's2'));
  assert.equal(c.viewerCount, 120000);
  assert.equal(c.viewerCountApproximate, true);
  assert.deepEqual(named, [
    { viewerCount: 42, approximate: false, channelArn: ARN, occurredAt: 's1' },
    { viewerCount: 120000, approximate: true, channelArn: ARN, occurredAt: 's2' },
  ]);
  assert.deepEqual(generic, [CHAT_EVENT_VIEWER_COUNT, CHAT_EVENT_VIEWER_COUNT]);
  c.disconnect();
});

test('repeats emit no viewerCountChanged; malformed counts are ignored', async () => {
  const { c, ws } = await connected();
  const named = [];
  c.on('viewerCountChanged', (e) => named.push(e.viewerCount));
  ws.deliver(viewerCountFrame({ ViewerCount: '9', Approximate: 'false' }));
  ws.deliver(viewerCountFrame({ ViewerCount: '9', Approximate: 'false' }));
  for (const bad of ['-1', '1.5', 'many', '', 9, undefined]) {
    ws.deliver(viewerCountFrame({ ViewerCount: bad, Approximate: 'false' }));
  }
  ws.deliver(viewerCountFrame({ ViewerCount: '10' }));
  assert.deepEqual(named, [9, 10]);
  assert.equal(c.viewerCount, 10);
  assert.equal(c.viewerCountApproximate, false);
  c.disconnect();
});
