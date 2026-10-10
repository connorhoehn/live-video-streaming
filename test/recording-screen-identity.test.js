// Trusted recording identity coverage using the native RecordingManager module.
// Media admission/FFmpeg are stubbed; live media acceptance is separate.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const nativePath = path.resolve(__dirname, '../src/recording/RecordingManager.js');
const loaded = new Module(nativePath, module);
loaded.filename = nativePath;
loaded.paths = Module._nodeModulePaths(path.dirname(nativePath));
loaded._compile(fs.readFileSync(nativePath, 'utf8') + '\nmodule.exports.screenIdentityTest = { findAllProducersForChannel, countPublishingParticipants };\n', nativePath);
const RecordingManager = loaded.exports;
const { findAllProducersForChannel, countPublishingParticipants } = RecordingManager.screenIdentityTest;
const arn = 'fixture:screen-identity';
const manager = () => Object.create(RecordingManager.prototype);

function fixture(entries) {
  const participants = new Map(entries.map(([pid, producers]) => [pid, { producers: new Map(producers.map(p => [p.id, p])) }]));
  const closed = new Set();
  const states = new Map();
  return {
    participants, closed, states,
    roomManager: { getRoom: key => key === arn ? { participants } : null },
    transportManager: {
      getProducer: id => ({ id, closed: closed.has(id) }),
      getTransportForProducer: id => states.has(id) ? { transport: { dtlsState: states.get(id) } } : null,
    },
  };
}

const actorEntries = () => [
  ['camera-vera', [{ id: 'vv', kind: 'video', userId: 'u-vera' }, { id: 'va', kind: 'audio', userId: 'u-vera' }]],
  ['camera-nora', [{ id: 'nv', kind: 'video', userId: 'u-nora' }, { id: 'na', kind: 'audio', userId: 'u-nora' }]],
  ['camera-nora:screen', [{ id: 'ns', kind: 'video', userId: 'u-nora' }]],
];

test('collection retains both cameras, screen, both audio producers, and trusted user IDs', () => {
  const f = fixture(actorEntries());
  assert.deepEqual(findAllProducersForChannel(f, arn), {
    videos: [
      { producerId: 'vv', participantId: 'camera-vera', userId: 'u-vera' },
      { producerId: 'nv', participantId: 'camera-nora', userId: 'u-nora' },
      { producerId: 'ns', participantId: 'camera-nora:screen', userId: 'u-nora' },
    ],
    audios: [
      { producerId: 'va', participantId: 'camera-vera', userId: 'u-vera' },
      { producerId: 'na', participantId: 'camera-nora', userId: 'u-nora' },
    ],
  });
  assert.equal(f.participants.get('camera-nora').producers.size, 2);
  assert.equal(f.participants.get('camera-nora:screen').producers.size, 1);
});

test('two authenticated people with three video legs count as two people', () => {
  assert.equal(countPublishingParticipants(fixture(actorEntries()), arn), 2);
});

test('one authenticated person with camera and screen remains solo', () => {
  assert.equal(countPublishingParticipants(fixture(actorEntries().slice(1)), arn), 1);
});

test('legacy participant spelling cannot manufacture a trusted user ID or collapse seats', () => {
  const f = fixture([
    ['u-nora', [{ id: 'legacy-camera', kind: 'video' }]],
    ['u-nora:screen', [{ id: 'legacy-screen', kind: 'video' }]],
  ]);
  const collected = findAllProducersForChannel(f, arn);
  assert.equal(countPublishingParticipants(f, arn), 2);
  assert.ok(collected.videos.every(v => v.userId === undefined));
  const legs = manager()._pairProducersIntoLegs(collected.videos, collected.audios);
  assert.ok(legs.every(leg => leg.userId === undefined));
});

test('closed or failed transports are excluded while connecting transports remain valid', () => {
  const f = fixture(actorEntries());
  f.closed.add('ns');
  f.states.set('vv', 'connecting');
  f.states.set('nv', 'failed');
  const collected = findAllProducersForChannel(f, arn);
  assert.deepEqual(collected.videos.map(v => v.producerId), ['vv']);
  assert.equal(collected.videos[0].userId, 'u-vera');
  assert.equal(collected.audios.length, 2);
});

test('native pairing preserves camera audio and a separate video-only screen leg', () => {
  const { videos, audios } = findAllProducersForChannel(fixture(actorEntries()), arn);
  const legs = manager()._pairProducersIntoLegs(videos, audios);
  assert.equal(legs.length, 3);
  assert.deepEqual(legs.map(l => [l.participantId, l.userId, l.videoProducerId, l.audioProducerId]), [
    ['camera-vera', 'u-vera', 'vv', 'va'],
    ['camera-nora', 'u-nora', 'nv', 'na'],
    ['camera-nora:screen', 'u-nora', 'ns', null],
  ]);
  assert.equal(new Set(legs.map(l => l.userId)).size, 2);
  assert.equal(new Set(legs.map(l => l.legId)).size, 3);
});

test('native pairing retains same-seat multiple videos without duplicating microphone audio', () => {
  const legs = manager()._pairProducersIntoLegs([
    { participantId: 'seat', producerId: 'camera', userId: 'signed-user' },
    { participantId: 'seat', producerId: 'screen', userId: 'signed-user' },
  ], [{ participantId: 'seat', producerId: 'mic', userId: 'signed-user' }]);
  assert.equal(legs.length, 2);
  assert.deepEqual(legs.map(l => l.audioProducerId), ['mic', null]);
  assert.ok(legs.every(l => l.userId === 'signed-user'));
});

test('audio-only and unknown-participant native legs preserve only provided trusted identity', () => {
  const legs = manager()._pairProducersIntoLegs(
    [{ participantId: null, producerId: 'mesh-video' }],
    [
      { participantId: 'audio-seat', producerId: 'audio-only', userId: 'signed-audio-user' },
      { participantId: null, producerId: 'mesh-audio' },
      { participantId: null, producerId: 'remaining-audio', userId: 'signed-remaining-user' },
    ],
  );
  assert.equal(legs.find(l => l.audioProducerId === 'audio-only').userId, 'signed-audio-user');
  assert.equal(legs.find(l => l.videoProducerId === 'mesh-video').userId, undefined);
  assert.equal(legs.find(l => l.audioProducerId === 'remaining-audio').userId, 'signed-remaining-user');
  assert.equal(legs.length, 3);
});

function dynamicFixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const instance = manager();
  instance.roomManager = new EventEmitter();
  instance._admitLegConsumers = async () => ({
    videoBridge: { start() {}, stats() { return { pushed: 1 }; } },
  });
  instance._startLegFfmpeg = ({ leg }) => ({ leg, outFile: `fixture-${leg.legId}.mp4` });
  instance._releaseLegAdmission = () => {};
  const session = { arn, recordingId: 'fixture', segDir: '/private/tmp', startedAt: new Date(), legSessions: [], perPeerOutputs: [], participantEvents: [], config: { destination: 'local' } };
  instance._wireProducerLifecycle(session);
  t.after(() => session._unwireProducerLifecycle());
  return {
    instance, session,
    async add(evt) {
      instance.roomManager.emit('producerAdded', { roomId: arn, ...evt });
      await new Promise(resolve => setImmediate(resolve));
    },
    async advance(ms) {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('dynamic camera pair and screen leg retain trusted identity and both streams', async t => {
  const f = dynamicFixture(t);
  await f.add({ participantId: 'camera-nora', producerId: 'nv', kind: 'video', userId: 'u-nora' });
  await f.add({ participantId: 'camera-nora', producerId: 'na', kind: 'audio', userId: 'u-nora' });
  await f.advance(50);
  await f.add({ participantId: 'camera-nora:screen', producerId: 'ns', kind: 'video', userId: 'u-nora' });
  await f.advance(50);
  assert.deepEqual(f.session.legSessions.map(ls => [ls.leg.participantId, ls.leg.userId, ls.leg.videoProducerId, ls.leg.audioProducerId]), [
    ['camera-nora', 'u-nora', 'nv', 'na'],
    ['camera-nora:screen', 'u-nora', 'ns', null],
  ]);
  assert.equal(f.session.perPeerOutputs.length, 2);
  assert.equal(f.session.participantEvents.length, 2);
});

test('dynamic timeout keeps the first audio producer trusted identity', async t => {
  const f = dynamicFixture(t);
  await f.add({ participantId: 'audio-seat', producerId: 'mic', kind: 'audio', userId: 'signed-audio-user' });
  await f.advance(5000);
  await f.advance(50);
  assert.equal(f.session.legSessions.length, 1);
  const leg = f.session.legSessions[0].leg;
  assert.equal(leg.userId, 'signed-audio-user');
  assert.equal(leg.audioProducerId, 'mic');
  assert.equal(leg.videoProducerId, null);
});

test('dynamic screen suffix without signed identity does not invent an application user', async t => {
  const f = dynamicFixture(t);
  await f.add({ participantId: 'u-nora:screen', producerId: 'legacy-screen', kind: 'video' });
  await f.advance(50);
  assert.equal(f.session.legSessions.length, 1);
  assert.equal(f.session.legSessions[0].leg.userId, undefined);
  assert.equal(f.session.legSessions[0].leg.participantId, 'u-nora:screen');
});
