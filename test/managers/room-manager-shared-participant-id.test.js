'use strict';

// The same participant id can be live in two channels at once (two channels
// that each have a `host`, or a stream-key publisher that picked a common
// id). Leaving one room must never touch the other room's roster.

const { test } = require('node:test');
const assert = require('node:assert');
const RoomManager = require('../../src/managers/RoomManager');

async function twoRoomsSharingHost() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'chan-a' });
  await mgr.createRoom({ roomId: 'chan-b' });
  await mgr.joinRoom('chan-a', 'host');
  await mgr.joinRoom('chan-a', 'viewer-a'); // keeps chan-a open after host leaves
  await mgr.joinRoom('chan-b', 'host');
  await mgr.joinRoom('chan-b', 'viewer-b');
  return mgr;
}

test('leaving one room keeps the same participant id in another room', async () => {
  const mgr = await twoRoomsSharingHost();

  const left = await mgr.leaveRoom('host', 'chan-b');
  assert.ok(left, 'leaveRoom returns the participant it removed');
  assert.strictEqual(left.roomId, 'chan-b');
  assert.strictEqual(mgr.getParticipant('chan-b', 'host'), undefined);
  assert.ok(mgr.getParticipant('chan-a', 'host'), 'chan-a host must survive a leave in chan-b');

  // The surviving membership is still reachable by id alone.
  assert.strictEqual(mgr.getRoomForParticipant('host').id, 'chan-a');
  const leftA = await mgr.leaveRoom('host');
  assert.strictEqual(leftA.roomId, 'chan-a');
  assert.strictEqual(mgr.participantRooms.has('host'), false);
});

test('leaving with the room id named works regardless of join order', async () => {
  const mgr = await twoRoomsSharingHost();
  const left = await mgr.leaveRoom('host', 'chan-a');
  assert.strictEqual(left.roomId, 'chan-a');
  assert.ok(mgr.getParticipant('chan-b', 'host'));
});

test('leave without a room id refuses to guess when the id is in two rooms', async () => {
  const mgr = await twoRoomsSharingHost();
  const result = await mgr.leaveRoom('host');
  assert.strictEqual(result, null);
  assert.ok(mgr.getParticipant('chan-a', 'host'));
  assert.ok(mgr.getParticipant('chan-b', 'host'));
  assert.strictEqual(mgr.getRoomForParticipant('host'), null);
  assert.strictEqual(mgr.getRoomForParticipant('host', 'chan-b').id, 'chan-b');
});

test('leaving a room the participant is not in is a no-op', async () => {
  const mgr = await twoRoomsSharingHost();
  await mgr.createRoom({ roomId: 'chan-c' });
  await mgr.joinRoom('chan-c', 'someone');
  assert.strictEqual(await mgr.leaveRoom('host', 'chan-c'), null);
  assert.strictEqual(await mgr.leaveRoom('host', 'no-such-room'), null);
  assert.ok(mgr.getParticipant('chan-a', 'host'));
  assert.ok(mgr.getParticipant('chan-b', 'host'));
});

test('closing one room drops only that room from the shared id index', async () => {
  const mgr = await twoRoomsSharingHost();
  await mgr.closeRoom('chan-a');
  assert.deepStrictEqual([...mgr.participantRooms.get('host')], ['chan-b']);
  assert.strictEqual(mgr.getRoomForParticipant('host').id, 'chan-b');
  await mgr.closeRoom('chan-b');
  assert.strictEqual(mgr.participantRooms.has('host'), false);
});
