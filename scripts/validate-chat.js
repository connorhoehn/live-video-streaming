#!/usr/bin/env node
// Phase G6 chat validator. Runs inside an SFU pod (or locally).
// 1. Mints a participant token via REST. 2. Opens 2 WS to chat endpoint.
// 3. Sender sends a message; assert receiver gets it within 2s.

const http = require('http');
const WebSocket = require('ws');

const HOST = process.env.SFU_HOST || 'localhost';
const PORT = parseInt(process.env.SFU_PORT, 10) || 3001;
const ARN = process.env.CHAT_ARN || `arn:test:channel:${Date.now()}`;
const TIMEOUT_MS = 2000;

function httpJson(method, path, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: HOST, port: PORT, path, method,
      headers: {
        'content-type': 'application/json',
        ...(extraHeaders || {}),
        ...(data ? { 'content-length': Buffer.byteLength(data) } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, body: txt ? JSON.parse(txt) : null }); }
        catch { resolve({ status: res.statusCode, body: txt }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function openWs(arn, token) {
  const url = `ws://${HOST}:${PORT}/api/channels/${encodeURIComponent(arn)}/chat/socket?token=${encodeURIComponent(token)}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error('ws open timeout')), TIMEOUT_MS);
    ws.once('open', () => { clearTimeout(timer); resolve(ws); });
    ws.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

function awaitMessage(ws, predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off('message', onMsg); reject(new Error('timeout')); }, timeoutMs);
    function onMsg(raw) {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (predicate(m)) { clearTimeout(timer); ws.off('message', onMsg); resolve(m); }
    }
    ws.on('message', onMsg);
  });
}

async function main() {
  console.log(`▶️  validate-chat: host=${HOST}:${PORT} arn=${ARN}`);

  // Mint sender + receiver tokens.
  // chat-tokens endpoint requires Bearer ADMIN_TOKEN. Path is `chat-tokens`
  // (dash) — `chat/tokens` was a slash typo that never matched a route.
  const adminToken = process.env.ADMIN_TOKEN;
  if (!adminToken) throw new Error('set ADMIN_TOKEN (no default)');
  const authHeaders = { 'authorization': `Bearer ${adminToken}` };

  const senderTok = await httpJson('POST', `/api/channels/${encodeURIComponent(ARN)}/chat-tokens`, {
    userId: 'sender-1', capabilities: ['SEND_MESSAGE', 'VIEW_MESSAGES'], attributes: { name: 'Sender' }
  }, authHeaders);
  if (senderTok.status !== 200) throw new Error(`token mint failed (sender): ${senderTok.status} ${JSON.stringify(senderTok.body)}`);

  const recvTok = await httpJson('POST', `/api/channels/${encodeURIComponent(ARN)}/chat-tokens`, {
    userId: 'receiver-1', capabilities: ['VIEW_MESSAGES'], attributes: { name: 'Receiver' }
  }, authHeaders);
  if (recvTok.status !== 200) throw new Error(`token mint failed (receiver): ${recvTok.status}`);

  console.log('🔑 tokens minted');

  // Open both sockets.
  const wsRecv = await openWs(ARN, recvTok.body.token);
  const wsSend = await openWs(ARN, senderTok.body.token);
  console.log('🔌 both sockets connected');

  const expected = `hello-${Date.now()}`;
  const got = awaitMessage(wsRecv, (m) => m.Type === 'MESSAGE' && m.Content === expected, TIMEOUT_MS);

  // Small grace so subscribe completes before send.
  await new Promise(r => setTimeout(r, 100));
  wsSend.send(JSON.stringify({ Action: 'SEND_MESSAGE', Content: expected, RequestId: 'req-1' }));

  const msg = await got;
  console.log(`📨 receiver got message id=${msg.Id} sender=${msg.Sender && msg.Sender.UserId}`);

  wsSend.close(); wsRecv.close();
  console.log('✅ PASS: chat fan-out verified');
  process.exit(0);
}

main().catch((e) => {
  console.error(`❌ FAIL: ${e.message}`);
  process.exit(1);
});
