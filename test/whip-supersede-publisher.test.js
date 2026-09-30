/**
 * One member, one publisher — a new WHIP from a participant closes that
 * participant's previous producer transports in the same channel, and
 * nothing else. See src/api/channels/supersedePublisher.js.
 */
const assert = require('assert');
const { supersedeStalePublishers } = require('../src/api/channels/supersedePublisher');

function transport() {
  return { closed: false, close() { this.closed = true; } };
}

function manager(entries) {
  return { transports: new Map(entries.map(([id, e]) => [id, { ...e, transport: transport() }])) };
}

const ARN = 'arn:local:ivs:channel/dm-hank-carol';

function testClosesOnlyTheSameParticipantsOldPublishers() {
  const tm = manager([
    ['old-cam', { type: 'producer', roomId: ARN, participantId: 'hank' }],
    ['new-cam', { type: 'producer', roomId: ARN, participantId: 'hank' }],
    ['hank-screen', { type: 'producer', roomId: ARN, participantId: 'hank:screen' }],
    ['carol-cam', { type: 'producer', roomId: ARN, participantId: 'carol' }],
    ['hank-other-channel', { type: 'producer', roomId: 'arn:other', participantId: 'hank' }],
    ['hank-sub', { type: 'consumer', roomId: ARN, participantId: 'hank' }],
  ]);
  const closed = supersedeStalePublishers({ transportManager: tm, arn: ARN, participantId: 'hank', keepTransportId: 'new-cam' });
  assert.deepStrictEqual(closed, ['old-cam']);
  const state = Object.fromEntries([...tm.transports].map(([id, e]) => [id, e.transport.closed]));
  assert.deepStrictEqual(state, {
    'old-cam': true,
    'new-cam': false,
    'hank-screen': false,
    'carol-cam': false,
    'hank-other-channel': false,
    'hank-sub': false,
  });
  console.log('  ✓ closes only the same participant\'s previous publishers in this channel');
}

function testNothingToSupersede() {
  const tm = manager([['only', { type: 'producer', roomId: ARN, participantId: 'hank' }]]);
  assert.deepStrictEqual(supersedeStalePublishers({ transportManager: tm, arn: ARN, participantId: 'hank', keepTransportId: 'only' }), []);
  assert.strictEqual(tm.transports.get('only').transport.closed, false);
  console.log('  ✓ a first publish closes nothing');
}

function testScreenPublishSupersedesOnlyScreen() {
  const tm = manager([
    ['cam', { type: 'producer', roomId: ARN, participantId: 'hank' }],
    ['old-screen', { type: 'producer', roomId: ARN, participantId: 'hank:screen' }],
    ['new-screen', { type: 'producer', roomId: ARN, participantId: 'hank:screen' }],
  ]);
  assert.deepStrictEqual(
    supersedeStalePublishers({ transportManager: tm, arn: ARN, participantId: 'hank:screen', keepTransportId: 'new-screen' }),
    ['old-screen'],
  );
  assert.strictEqual(tm.transports.get('cam').transport.closed, false);
  console.log('  ✓ a screen republish never closes the camera');
}

function testCloseThatThrowsIsSkipped() {
  const tm = manager([
    ['bad', { type: 'producer', roomId: ARN, participantId: 'hank' }],
    ['new', { type: 'producer', roomId: ARN, participantId: 'hank' }],
  ]);
  tm.transports.get('bad').transport.close = () => { throw new Error('already closed'); };
  const warnings = [];
  const closed = supersedeStalePublishers({
    transportManager: tm, arn: ARN, participantId: 'hank', keepTransportId: 'new',
    log: { warn: (o) => warnings.push(o), info() {} },
  });
  assert.deepStrictEqual(closed, []);
  assert.strictEqual(warnings.length, 1);
  console.log('  ✓ a transport that throws on close is logged, not fatal');
}

console.log('WHIP supersede publisher');
testClosesOnlyTheSameParticipantsOldPublishers();
testNothingToSupersede();
testScreenPublishSupersedesOnlyScreen();
testCloseThatThrowsIsSkipped();
console.log('All supersede tests passed');
