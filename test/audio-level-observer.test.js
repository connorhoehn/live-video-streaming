'use strict';

/**
 * Unit tests for src/sfu/audioLevelObserver.js
 *
 *   - ensureObserver: returns null when router lacks createAudioLevelObserver
 *   - ensureObserver: returns null when router.createAudioLevelObserver throws
 *   - ensureObserver: is idempotent (second call returns same observer)
 *   - ensureObserver: observer close event removes entry and allows re-creation
 *   - volumes event: emits active_speaker with participantId (object producers)
 *   - volumes event: emits active_speaker with participantId (Map producers)
 *   - volumes event: falls back to producer.id when participant not resolved
 *   - volumes event: does not re-emit when speaker is unchanged
 *   - volumes event: is a no-op when volumes array is empty or null
 *   - volumes event: is a no-op when chatHub is absent
 *   - silence event: emits null participantId when speaker was active
 *   - silence event: is a no-op when lastSpeakerId is already null
 *   - closeObserver: calls observer.close() and removes entry
 *   - closeObserver: is a no-op for unknown roomId
 *   - addProducer: calls observer.addProducer for existing entry
 *   - addProducer: is a no-op when no entry exists for roomId
 *   - attachAudioProducers: adds audio producers, skips non-audio
 *   - attachAudioProducers: is a no-op when room is not found
 */

const assert = require('assert');
const { ensureObserver, addProducer, closeObserver, attachAudioProducers } =
  require('../src/sfu/audioLevelObserver');

// --- Test helpers ---

let roomSeq = 0;
const uid = () => `test-room-alo-${++roomSeq}`;

function makeObserver() {
  const handlers = {};
  const addedProducers = [];
  const obs = {
    on: (event, fn) => { handlers[event] = fn; },
    observer: { once: (event, fn) => { handlers[`__inner_${event}`] = fn; } },
    addProducer: async ({ producerId }) => { addedProducers.push(producerId); },
    close: () => {},
    _fire: (event, data) => { const fn = handlers[event]; if (fn) fn(data); },
    _fireInner: (event) => { const fn = handlers[`__inner_${event}`]; if (fn) fn(); },
    _added: addedProducers,
  };
  return obs;
}

function makeRouter(opts = {}) {
  const obs = opts.observer || makeObserver();
  return {
    createAudioLevelObserver: opts.throws
      ? async () => { throw new Error('mediasoup error'); }
      : async () => obs,
    _observer: obs,
  };
}

function makeRoomManager(roomId, participants) {
  return { getRoom: (id) => id === roomId ? { participants } : null };
}

function makeTransportManager(producers = {}) {
  return { getProducer: (id) => producers[id] || null };
}

function makeChatHub() {
  const messages = [];
  return {
    sendSystemMessage: async (roomId, msg) => { messages.push({ roomId, ...msg }); },
    _messages: messages,
  };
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

const tick = () => new Promise(r => setImmediate(r));

async function main() {
  const results = [];

  // --- ensureObserver ---

  results.push(await run('ensureObserver: returns null when router lacks createAudioLevelObserver', async () => {
    const roomId = uid();
    const result = await ensureObserver({ router: {}, roomId, roomManager: null, transportManager: null, chatHub: null });
    assert.strictEqual(result, null);
    closeObserver(roomId);
  }));

  results.push(await run('ensureObserver: returns null when router.createAudioLevelObserver throws', async () => {
    const roomId = uid();
    const router = makeRouter({ throws: true });
    const result = await ensureObserver({ router, roomId, roomManager: null, transportManager: null, chatHub: null });
    assert.strictEqual(result, null);
    closeObserver(roomId);
  }));

  results.push(await run('ensureObserver: is idempotent (second call returns same observer)', async () => {
    const roomId = uid();
    const router = makeRouter();
    const obs1 = await ensureObserver({ router, roomId, roomManager: null, transportManager: null, chatHub: null });
    const obs2 = await ensureObserver({ router, roomId, roomManager: null, transportManager: null, chatHub: null });
    assert.ok(obs1, 'first call should return observer');
    assert.strictEqual(obs1, obs2, 'second call should return the cached observer');
    closeObserver(roomId);
  }));

  results.push(await run("ensureObserver: observer close event removes entry and allows re-creation", async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const router = makeRouter({ observer: mockObs });
    const obs1 = await ensureObserver({ router, roomId, roomManager: null, transportManager: null, chatHub: null });
    assert.ok(obs1);
    mockObs._fireInner('close');
    const obs2 = await ensureObserver({ router, roomId, roomManager: null, transportManager: null, chatHub: null });
    assert.ok(obs2, 'should create a new observer after close');
    closeObserver(roomId);
  }));

  // --- volumes event ---

  results.push(await run('volumes event: emits active_speaker with participantId (object producers)', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const chatHub = makeChatHub();
    const producerId = 'audio-p1';
    const roomManager = makeRoomManager(roomId, {
      'participant-A': { producers: { [producerId]: { kind: 'audio' } } },
    });
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager, transportManager: null, chatHub });
    mockObs._fire('volumes', [{ producer: { id: producerId } }]);
    await tick();
    assert.strictEqual(chatHub._messages.length, 1);
    assert.strictEqual(chatHub._messages[0].type, 'active_speaker');
    assert.strictEqual(chatHub._messages[0].participantId, 'participant-A');
    closeObserver(roomId);
  }));

  results.push(await run('volumes event: emits active_speaker with participantId (Map producers)', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const chatHub = makeChatHub();
    const producerId = 'audio-map-1';
    const roomManager = makeRoomManager(roomId, {
      'participant-B': { producers: new Map([[producerId, { kind: 'audio' }]]) },
    });
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager, transportManager: null, chatHub });
    mockObs._fire('volumes', [{ producer: { id: producerId } }]);
    await tick();
    assert.strictEqual(chatHub._messages.length, 1);
    assert.strictEqual(chatHub._messages[0].participantId, 'participant-B');
    closeObserver(roomId);
  }));

  results.push(await run('volumes event: falls back to producer.id when participant not resolved', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const chatHub = makeChatHub();
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager: makeRoomManager(roomId, {}), transportManager: null, chatHub });
    mockObs._fire('volumes', [{ producer: { id: 'unknown-prod-xyz' } }]);
    await tick();
    assert.strictEqual(chatHub._messages[0].participantId, 'unknown-prod-xyz');
    closeObserver(roomId);
  }));

  results.push(await run('volumes event: does not re-emit when speaker is unchanged', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const chatHub = makeChatHub();
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager: makeRoomManager(roomId, {}), transportManager: null, chatHub });
    mockObs._fire('volumes', [{ producer: { id: 'stable-spk' } }]);
    mockObs._fire('volumes', [{ producer: { id: 'stable-spk' } }]);
    mockObs._fire('volumes', [{ producer: { id: 'stable-spk' } }]);
    await tick();
    assert.strictEqual(chatHub._messages.length, 1, 'should only emit once for unchanged speaker');
    closeObserver(roomId);
  }));

  results.push(await run('volumes event: is a no-op when volumes is empty or null', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const chatHub = makeChatHub();
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager: makeRoomManager(roomId, {}), transportManager: null, chatHub });
    mockObs._fire('volumes', []);
    mockObs._fire('volumes', null);
    await tick();
    assert.strictEqual(chatHub._messages.length, 0);
    closeObserver(roomId);
  }));

  results.push(await run('volumes event: is a no-op when chatHub is absent', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager: makeRoomManager(roomId, {}), transportManager: null, chatHub: null });
    mockObs._fire('volumes', [{ producer: { id: 'p-nochat' } }]);
    await tick();
    closeObserver(roomId);
  }));

  // --- silence event ---

  results.push(await run('silence event: emits null participantId when speaker was active', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const chatHub = makeChatHub();
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager: makeRoomManager(roomId, {}), transportManager: null, chatHub });
    mockObs._fire('volumes', [{ producer: { id: 'active-spk' } }]);
    await tick();
    mockObs._fire('silence');
    await tick();
    const nullMsg = chatHub._messages.find(m => m.participantId === null);
    assert.ok(nullMsg, 'silence should emit active_speaker with participantId=null');
    assert.strictEqual(nullMsg.type, 'active_speaker');
    closeObserver(roomId);
  }));

  results.push(await run('silence event: is a no-op when lastSpeakerId is already null', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const chatHub = makeChatHub();
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager: makeRoomManager(roomId, {}), transportManager: null, chatHub });
    mockObs._fire('silence');
    await tick();
    assert.strictEqual(chatHub._messages.length, 0, 'should not emit when no speaker was active');
    closeObserver(roomId);
  }));

  // --- closeObserver ---

  results.push(await run('closeObserver: calls observer.close() and removes entry', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    let closeCalled = false;
    mockObs.close = () => { closeCalled = true; };
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager: null, transportManager: null, chatHub: null });
    closeObserver(roomId);
    assert.strictEqual(closeCalled, true, 'observer.close() should be called');
    const fresh = await ensureObserver({ router, roomId, roomManager: null, transportManager: null, chatHub: null });
    assert.ok(fresh, 'should create fresh observer after closeObserver');
    closeObserver(roomId);
  }));

  results.push(await run('closeObserver: is a no-op for unknown roomId', async () => {
    closeObserver('room-alo-nonexistent');
  }));

  // --- addProducer ---

  results.push(await run('addProducer: calls observer.addProducer for existing entry', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const router = makeRouter({ observer: mockObs });
    await ensureObserver({ router, roomId, roomManager: null, transportManager: null, chatHub: null });
    await addProducer({ roomId, producerId: 'late-producer-1' });
    assert.deepStrictEqual(mockObs._added, ['late-producer-1']);
    closeObserver(roomId);
  }));

  results.push(await run('addProducer: is a no-op when no entry exists for roomId', async () => {
    await addProducer({ roomId: 'room-alo-no-entry', producerId: 'p-orphan' });
  }));

  // --- attachAudioProducers ---

  results.push(await run('attachAudioProducers: adds audio producers, skips non-audio', async () => {
    const roomId = uid();
    const mockObs = makeObserver();
    const audioId = 'audio-track-1';
    const videoId = 'video-track-1';
    const roomManager = makeRoomManager(roomId, {
      'p-mixed': {
        producers: {
          [audioId]: { kind: 'audio' },
          [videoId]: { kind: 'video' },
        },
      },
    });
    const transportManager = makeTransportManager({
      [audioId]: { id: audioId },
      [videoId]: { id: videoId },
    });
    await attachAudioProducers({ observer: mockObs, roomId, roomManager, transportManager });
    assert.deepStrictEqual(mockObs._added, [audioId], 'only audio producer should be added');
  }));

  results.push(await run('attachAudioProducers: is a no-op when room is not found', async () => {
    const mockObs = makeObserver();
    const roomManager = makeRoomManager('other-room', {});
    await attachAudioProducers({ observer: mockObs, roomId: 'room-alo-missing', roomManager, transportManager: null });
    assert.deepStrictEqual(mockObs._added, []);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
