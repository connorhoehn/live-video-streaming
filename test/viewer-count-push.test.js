'use strict';
/**
 * Viewer-count frames on this pod's sockets: the stage socket
 * (`viewer-count.changed`) and the chat socket (EVENT `viewer-count:changed`)
 * register as sinks on the aggregator, report which channels they hold
 * subscribed sockets for, deliver pushes only to that channel's sockets, and
 * brief a newly connected socket with the current value.
 *
 * Run: node --test test/viewer-count-push.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { WebSocket } = require('ws');

const pt = require('../src/auth/participantTokens');
const StreamEventsHub = require('../src/ws/streamEvents');
const stageWsServer = require('../src/ws/stageWsServer');
const chatWsServer = require('../src/chat/chatWsServer');
const ChatHub = require('../src/chat/ChatHub');
const { readChatLimits } = require('../src/chat/chatLimits');
const { makeStore, makeMesh } = require('./helpers/fake-chat-redis');

const ARN = 'arn:local:ivs:channel/viewer-push';
const OTHER = 'arn:local:ivs:channel/viewer-push-other';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Stand-in for ViewerCounts: records sinks; current() answers from `known`. */
function fakeViewerCounts(known = {}) {
  const sinks = [];
  return {
    sinks,
    addSink(s) { sinks.push(s); return () => sinks.splice(sinks.indexOf(s), 1); },
    current: (arn) => known[arn] || null,
    arns() { const out = new Set(); for (const s of sinks) for (const a of s.arns()) out.add(a); return out; },
    push(arn, update) { for (const s of sinks) s.push(arn, update); },
  };
}

async function waitFor(pred, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(5);
  }
  throw new Error('condition not met in time');
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

function openStage(port, arn) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/channels/${encodeURIComponent(arn)}/ws`);
  ws.frames = [];
  ws.on('message', (d) => ws.frames.push(JSON.parse(d.toString())));
  ws.on('open', () => ws.send(JSON.stringify({
    type: 'subscribe-channel', channelArn: arn, participantId: `viewer-${Math.random()}`,
    token: pt.sign({ arn, role: 'subscriber' }),
  })));
  return ws;
}

test('stage socket: briefed on subscribe, then only its own channel\'s pushes', async () => {
  const vc = fakeViewerCounts({ [ARN]: { viewerCount: 41, approximate: false, occurredAt: '2026-01-01T00:00:00.000Z' } });
  const server = http.createServer((_q, r) => { r.writeHead(404); r.end(); });
  const wss = stageWsServer.attach(server, { streamEventsHub: new StreamEventsHub(), viewerCounts: vc });
  const port = await listen(server);
  const a = openStage(port, ARN);
  const b = openStage(port, OTHER);
  try {
    await waitFor(() => a.frames.some((f) => f.type === 'subscribed') && b.frames.some((f) => f.type === 'subscribed'));
    await waitFor(() => a.frames.some((f) => f.type === stageWsServer.VIEWER_COUNT_FRAME_TYPE));
    const brief = a.frames.find((f) => f.type === 'viewer-count.changed');
    assert.deepEqual(brief, { type: 'viewer-count.changed', channelArn: ARN, occurredAt: '2026-01-01T00:00:00.000Z', viewerCount: 41, approximate: false });
    assert.ok(!b.frames.some((f) => f.type === 'viewer-count.changed'), 'nothing known for the other channel yet');
    assert.deepEqual([...vc.arns()].sort(), [ARN, OTHER].sort());

    vc.push(OTHER, { viewerCount: 12_300, approximate: true, occurredAt: '2026-01-01T00:00:02.000Z' });
    await waitFor(() => b.frames.some((f) => f.type === 'viewer-count.changed'));
    assert.equal(b.frames.find((f) => f.type === 'viewer-count.changed').viewerCount, 12_300);
    await sleep(30);
    assert.equal(a.frames.filter((f) => f.type === 'viewer-count.changed').length, 1, 'the other channel\'s push did not reach this socket');

    a.close();
    await waitFor(() => ![...vc.arns()].includes(ARN));
  } finally {
    a.terminate(); b.terminate();
    wss.close();
    await new Promise((r) => server.close(r));
  }
  await waitFor(() => vc.sinks.length === 0); // closing the server removes its sink
});

test('chat socket: EVENT viewer-count:changed after the history replay, then pushes', async () => {
  const vc = fakeViewerCounts({ [ARN]: { viewerCount: 7, approximate: false, occurredAt: '2026-01-01T00:00:00.000Z' } });
  const hub = new ChatHub({ redisMesh: makeMesh(makeStore()), limits: readChatLimits({}) });
  const server = http.createServer((_q, r) => { r.writeHead(404); r.end(); });
  const wss = chatWsServer.attach(server, { chatHub: hub, viewerCounts: vc });
  const port = await listen(server);
  const url = `ws://127.0.0.1:${port}/api/channels/${encodeURIComponent(ARN)}/chat/socket`;
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${pt.signChat({ arn: ARN, userId: 'alice' })}` } });
  ws.frames = [];
  ws.on('message', (d) => ws.frames.push(JSON.parse(d.toString())));
  try {
    const isCount = (f) => f.Type === 'EVENT' && f.EventName === chatWsServer.EVENT_VIEWER_COUNT;
    await waitFor(() => ws.frames.some(isCount));
    const brief = ws.frames.find(isCount);
    assert.equal(brief.EventName, 'viewer-count:changed');
    assert.deepEqual(brief.Attributes, { ViewerCount: '7', Approximate: 'false' });
    assert.equal(brief.SendTime, '2026-01-01T00:00:00.000Z');
    assert.match(brief.Id, /^[0-9a-f]{24}$/);
    assert.deepEqual([...vc.arns()], [ARN]);

    vc.push(ARN, { viewerCount: 1230, approximate: true, occurredAt: '2026-01-01T00:00:02.000Z' });
    await waitFor(() => ws.frames.filter(isCount).length === 2);
    assert.deepEqual(ws.frames.filter(isCount)[1].Attributes, { ViewerCount: '1230', Approximate: 'true' });

    ws.close();
    await waitFor(() => vc.arns().size === 0);
  } finally {
    ws.terminate();
    hub.closeAll();
    wss.close();
    await new Promise((r) => server.close(r));
  }
  await waitFor(() => vc.sinks.length === 0);
});
