/**
 * Unit tests for RoomManager lifecycle (hub#626).
 *
 * Covers:
 *   - createRoom() with options, metadata, and settings
 *   - joinRoom() with capacity limits and duplicate checks
 *   - leaveRoom() with participant cleanup and auto-room-deletion
 *   - closeRoom() with multi-participant cleanup
 *   - getRoom(), getParticipant() lookups
 */

'use strict';

const assert = require('assert');
const RoomManager = require('../../src/managers/RoomManager');

async function runTest(name, fn) {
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

async function testCreateRoomBasic() {
  const mgr = new RoomManager();
  const room = await mgr.createRoom({ roomId: 'room1' });

  assert.ok(room, 'room should be created');
  assert.strictEqual(room.id, 'room1');
  assert.strictEqual(room.participants.size, 0);
  assert.strictEqual(room.settings.maxParticipants, 100, 'default maxParticipants');
}

async function testCreateRoomWithMetadata() {
  const mgr = new RoomManager();
  const room = await mgr.createRoom({
    roomId: 'room2',
    metadata: { purpose: 'test', owner: 'user1' },
    maxParticipants: 50
  });

  assert.strictEqual(room.metadata.purpose, 'test');
  assert.strictEqual(room.metadata.owner, 'user1');
  assert.strictEqual(room.settings.maxParticipants, 50);
}

async function testCreateRoomEmitsEvent() {
  const mgr = new RoomManager();
  let emitted = null;
  mgr.on('roomCreated', (data) => { emitted = data; });

  await mgr.createRoom({ roomId: 'room3' });

  assert.ok(emitted, 'roomCreated event should fire');
  assert.strictEqual(emitted.roomId, 'room3');
}

async function testGetRoom() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room4' });

  const room = mgr.getRoom('room4');
  assert.ok(room, 'getRoom should return room');
  assert.strictEqual(room.id, 'room4');

  const notFound = mgr.getRoom('nonexistent');
  assert.strictEqual(notFound, undefined, 'nonexistent room returns undefined');
}

async function testJoinRoomBasic() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room5' });

  const participant = await mgr.joinRoom('room5', 'user1', { metadata: { name: 'Alice' } });

  assert.ok(participant, 'participant should be created');
  assert.strictEqual(participant.id, 'user1');
  assert.strictEqual(participant.roomId, 'room5');
  assert.strictEqual(participant.metadata.name, 'Alice');

  const room = mgr.getRoom('room5');
  assert.strictEqual(room.participants.size, 1);
}

async function testJoinRoomNotFound() {
  const mgr = new RoomManager();

  await assert.rejects(
    async () => mgr.joinRoom('nonexistent', 'user1'),
    /Room nonexistent not found/,
    'should throw when room not found'
  );
}

async function testJoinRoomCapacityLimit() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room6', maxParticipants: 2 });

  await mgr.joinRoom('room6', 'user1');
  await mgr.joinRoom('room6', 'user2');

  await assert.rejects(
    async () => mgr.joinRoom('room6', 'user3'),
    /Room room6 is full/,
    'should throw when room is full'
  );
}

async function testJoinRoomDuplicateParticipant() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room7' });
  await mgr.joinRoom('room7', 'user1');

  await assert.rejects(
    async () => mgr.joinRoom('room7', 'user1'),
    /Participant user1 already in room room7/,
    'should throw when participant already in room'
  );
}

async function testJoinRoomEmitsEvent() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room8' });

  let emitted = null;
  mgr.on('participantJoined', (data) => { emitted = data; });

  await mgr.joinRoom('room8', 'user1');

  assert.ok(emitted, 'participantJoined event should fire');
  assert.strictEqual(emitted.roomId, 'room8');
  assert.strictEqual(emitted.participantId, 'user1');
}

async function testGetParticipant() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room9' });
  await mgr.joinRoom('room9', 'user1', { metadata: { role: 'host' } });

  const participant = mgr.getParticipant('room9', 'user1');
  assert.ok(participant, 'getParticipant should return participant');
  assert.strictEqual(participant.metadata.role, 'host');

  const notFound = mgr.getParticipant('room9', 'user99');
  assert.strictEqual(notFound, undefined, 'nonexistent participant returns undefined');

  const roomNotFound = mgr.getParticipant('nonexistent', 'user1');
  assert.strictEqual(roomNotFound, null, 'nonexistent room returns null');
}

async function testLeaveRoomBasic() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room10' });
  await mgr.joinRoom('room10', 'user1');

  const participant = await mgr.leaveRoom('user1');

  assert.ok(participant, 'leaveRoom should return participant');
  assert.strictEqual(participant.id, 'user1');

  const room = mgr.getRoom('room10');
  assert.strictEqual(room, undefined, 'room should be auto-closed when last participant leaves');
}

async function testLeaveRoomNotFound() {
  const mgr = new RoomManager();

  const result = await mgr.leaveRoom('nonexistent');
  assert.strictEqual(result, null, 'leaveRoom for nonexistent participant returns null');
}

async function testLeaveRoomEmitsEvent() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room11' });
  await mgr.joinRoom('room11', 'user1');

  let emitted = null;
  mgr.on('participantLeft', (data) => { emitted = data; });

  await mgr.leaveRoom('user1');

  assert.ok(emitted, 'participantLeft event should fire');
  assert.strictEqual(emitted.participantId, 'user1');
}

async function testLeaveRoomAutoClose() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room12' });
  await mgr.joinRoom('room12', 'user1');
  await mgr.joinRoom('room12', 'user2');

  await mgr.leaveRoom('user1');
  let room = mgr.getRoom('room12');
  assert.ok(room, 'room should still exist with 1 participant');
  assert.strictEqual(room.participants.size, 1);

  await mgr.leaveRoom('user2');
  room = mgr.getRoom('room12');
  assert.strictEqual(room, undefined, 'room should auto-close when last participant leaves');
}

async function testCloseRoomBasic() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room13' });

  const closed = await mgr.closeRoom('room13');
  assert.strictEqual(closed, true, 'closeRoom should return true');

  const room = mgr.getRoom('room13');
  assert.strictEqual(room, undefined, 'room should be deleted');
}

async function testCloseRoomNotFound() {
  const mgr = new RoomManager();

  const closed = await mgr.closeRoom('nonexistent');
  assert.strictEqual(closed, false, 'closeRoom for nonexistent room returns false');
}

async function testCloseRoomWithParticipants() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room14' });
  await mgr.joinRoom('room14', 'user1');
  await mgr.joinRoom('room14', 'user2');

  await mgr.closeRoom('room14');

  const room = mgr.getRoom('room14');
  assert.strictEqual(room, undefined, 'room should be deleted');

  // participantToRoom mappings should be cleaned up
  assert.strictEqual(mgr.participantToRoom.has('user1'), false);
  assert.strictEqual(mgr.participantToRoom.has('user2'), false);
}

async function testCloseRoomEmitsEvent() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room15' });

  let emitted = null;
  mgr.on('roomClosed', (data) => { emitted = data; });

  await mgr.closeRoom('room15');

  assert.ok(emitted, 'roomClosed event should fire');
  assert.strictEqual(emitted.roomId, 'room15');
}

async function testJoinRejectedWhenRoomClosing() {
  // Bug 5 (H6) regression: a concurrent joinRoom must reject when the
  // room is mid-close. Simulate by setting _closing manually after creating
  // the room, then attempting joinRoom.
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room18' });
  const room = mgr.getRoom('room18');
  room._closing = true;

  let threw = null;
  try {
    await mgr.joinRoom('room18', 'u-late');
  } catch (e) { threw = e; }

  assert.ok(threw, 'joinRoom should throw when room is _closing');
  assert.match(threw.message, /closing/i, 'error message mentions closing');
  assert.strictEqual(mgr.participantToRoom.has('u-late'), false, 'no orphan participantToRoom entry');
}

async function testLeaveRoomSetsClosingFlagBeforeClose() {
  // Bug 5 (H6) regression: leaveRoom must set _closing on the room BEFORE
  // awaiting closeRoom, so any concurrent joinRoom on the same tick sees
  // the flag.
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room19' });
  await mgr.joinRoom('room19', 'u1');

  const room = mgr.getRoom('room19');
  // Patch closeRoom to capture _closing state during the await.
  const originalCloseRoom = mgr.closeRoom.bind(mgr);
  let observedClosingDuringClose = false;
  mgr.closeRoom = async (rid, reason) => {
    if (rid === 'room19') {
      observedClosingDuringClose = room._closing === true;
    }
    return originalCloseRoom(rid, reason);
  };

  await mgr.leaveRoom('u1');

  assert.strictEqual(observedClosingDuringClose, true,
    '_closing must be true while closeRoom is awaited');
}

async function testGetAllRooms() {
  const mgr = new RoomManager();
  await mgr.createRoom({ roomId: 'room16' });
  await mgr.createRoom({ roomId: 'room17' });

  const rooms = mgr.getAllRooms();
  assert.strictEqual(Object.keys(rooms).length, 2);
  assert.ok(rooms.room16);
  assert.ok(rooms.room17);
}

(async () => {
  const results = [];
  results.push(await runTest('createRoom basic', testCreateRoomBasic));
  results.push(await runTest('createRoom with metadata', testCreateRoomWithMetadata));
  results.push(await runTest('createRoom emits event', testCreateRoomEmitsEvent));
  results.push(await runTest('getRoom lookup', testGetRoom));
  results.push(await runTest('joinRoom basic', testJoinRoomBasic));
  results.push(await runTest('joinRoom not found', testJoinRoomNotFound));
  results.push(await runTest('joinRoom capacity limit', testJoinRoomCapacityLimit));
  results.push(await runTest('joinRoom duplicate participant', testJoinRoomDuplicateParticipant));
  results.push(await runTest('joinRoom emits event', testJoinRoomEmitsEvent));
  results.push(await runTest('getParticipant lookup', testGetParticipant));
  results.push(await runTest('leaveRoom basic', testLeaveRoomBasic));
  results.push(await runTest('leaveRoom not found', testLeaveRoomNotFound));
  results.push(await runTest('leaveRoom emits event', testLeaveRoomEmitsEvent));
  results.push(await runTest('leaveRoom auto-close', testLeaveRoomAutoClose));
  results.push(await runTest('closeRoom basic', testCloseRoomBasic));
  results.push(await runTest('closeRoom not found', testCloseRoomNotFound));
  results.push(await runTest('closeRoom with participants', testCloseRoomWithParticipants));
  results.push(await runTest('closeRoom emits event', testCloseRoomEmitsEvent));
  results.push(await runTest('joinRoom rejected when _closing (H6)', testJoinRejectedWhenRoomClosing));
  results.push(await runTest('leaveRoom sets _closing before close (H6)', testLeaveRoomSetsClosingFlagBeforeClose));
  results.push(await runTest('getAllRooms', testGetAllRooms));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} tests passed`);
  process.exit(passed === total ? 0 : 1);
})();
