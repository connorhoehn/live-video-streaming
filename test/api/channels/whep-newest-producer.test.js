'use strict';
/**
 * WHEP producer selection: the newest live publisher session wins, and a
 * viewer's audio and video come from the same session whenever one session
 * has both.
 *
 * Before: findProducerOfKind returned the first producer of a kind in room
 * order, so after a publisher reconnected new viewers attached to the old
 * (dying) session, and audio and video could come from different sessions.
 *
 * Run: node --test test/api/channels/whep-newest-producer.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { findProducerOfKind, choosePublisherSession } = require('../../../src/api/channels/whep');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/whep-newest';

/**
 * sessions: [{ id, pid, at, dtls?, producers: [[producerId, kind], ...] }]
 * Participants and producers are registered in the order given.
 */
function deps(sessions, piped = []) {
  const participants = new Map();
  const producers = new Map();
  const transportOf = new Map();
  for (const s of sessions) {
    if (!participants.has(s.pid)) participants.set(s.pid, { id: s.pid, producers: new Map() });
    const tInfo = { transport: { id: s.id, dtlsState: s.dtls || 'connected' }, createdAt: new Date(s.at), type: 'producer' };
    for (const [id, kind] of s.producers) {
      participants.get(s.pid).producers.set(id, { id, kind, timestamp: new Date(s.at) });
      producers.set(id, { id, kind, closed: false });
      transportOf.set(id, tInfo);
    }
  }
  return {
    roomManager: { getRoom: (arn) => (arn === ARN ? { participants } : null) },
    transportManager: {
      getProducer: (id) => producers.get(id),
      getTransportForProducer: (id) => transportOf.get(id) || null,
    },
    meshPipeManager: {
      * pipedProducersForArn(arn) {
        for (const p of piped) if (arn === ARN) yield { producerId: p.id, info: { kind: p.kind, participantId: p.pid, roomId: ARN } };
      },
    },
  };
}

const pick = (d, kind, opts, target) => {
  const [found] = findProducerOfKind(d, ARN, kind, target || null, opts || {});
  return found && found.producerId;
};

describe('findProducerOfKind prefers the newest session', () => {
  it('same participant, old session registered first', () => {
    const d = deps([
      { id: 't-old', pid: 'whip-publisher', at: 1000, producers: [['a-old', 'audio'], ['v-old', 'video']] },
      { id: 't-new', pid: 'whip-publisher', at: 2000, producers: [['a-new', 'audio'], ['v-new', 'video']] },
    ]);
    assert.equal(pick(d, 'audio'), 'a-new');
    assert.equal(pick(d, 'video'), 'v-new');
  });

  it('two anonymous publishers: the later one', () => {
    const d = deps([
      { id: 't-1', pid: 'whip-1', at: 1000, producers: [['a-1', 'audio'], ['v-1', 'video']] },
      { id: 't-2', pid: 'whip-2', at: 5000, producers: [['a-2', 'audio'], ['v-2', 'video']] },
    ]);
    assert.equal(pick(d, 'video'), 'v-2');
  });

  it('a newest session whose DTLS has not started is skipped (and reported)', () => {
    const d = deps([
      { id: 't-old', pid: 'p', at: 1000, producers: [['v-old', 'video']] },
      { id: 't-new', pid: 'p', at: 2000, dtls: 'new', producers: [['v-new', 'video']] },
    ]);
    const [found, diag] = findProducerOfKind(d, ARN, 'video', null, {});
    assert.equal(found.producerId, 'v-old');
    assert.equal(diag.foundButNotReady, true);
  });

  it('target and exclude filters still apply', () => {
    const d = deps([
      { id: 't-1', pid: 'alice', at: 1000, producers: [['v-a', 'video']] },
      { id: 't-2', pid: 'bob', at: 2000, producers: [['v-b', 'video']] },
    ]);
    assert.equal(pick(d, 'video', {}, 'alice'), 'v-a');
    assert.equal(pick(d, 'video', { exclude: 'bob' }), 'v-a');
  });

  it('piped fallback takes the most recently piped producer', () => {
    const d = deps([], [{ id: 'pp-old', kind: 'video', pid: 'x' }, { id: 'pp-new', kind: 'video', pid: 'x' }]);
    assert.equal(pick(d, 'video'), 'pp-new');
  });
});

describe('choosePublisherSession keeps audio and video together', () => {
  it('picks the newest session that has every requested kind', () => {
    const d = deps([
      { id: 't-old', pid: 'p', at: 1000, producers: [['a-old', 'audio'], ['v-old', 'video']] },
      { id: 't-new', pid: 'p', at: 2000, producers: [['a-new', 'audio'], ['v-new', 'video']] },
    ]);
    assert.equal(choosePublisherSession(d, ARN, ['audio', 'video'], null, {}), 't-new');
  });

  it('does not mix: a newer video-only session loses to an older complete pair', () => {
    const d = deps([
      { id: 't-old', pid: 'p', at: 1000, producers: [['a-old', 'audio'], ['v-old', 'video']] },
      { id: 't-new', pid: 'p', at: 2000, producers: [['v-new', 'video']] },
    ]);
    const session = choosePublisherSession(d, ARN, ['audio', 'video'], null, {});
    assert.equal(session, 't-old');
    assert.equal(pick(d, 'audio', { preferSessionId: session }), 'a-old');
    assert.equal(pick(d, 'video', { preferSessionId: session }), 'v-old');
    // A video-only viewer simply gets the newest video.
    assert.equal(choosePublisherSession(d, ARN, ['video'], null, {}), 't-new');
  });

  it('no session has both kinds: each kind falls back to its own newest', () => {
    const d = deps([
      { id: 't-a', pid: 'p', at: 1000, producers: [['a-only', 'audio']] },
      { id: 't-v', pid: 'p', at: 2000, producers: [['v-only', 'video']] },
    ]);
    const session = choosePublisherSession(d, ARN, ['audio', 'video'], null, {});
    assert.equal(session, null);
    assert.equal(pick(d, 'audio', { preferSessionId: session }), 'a-only');
    assert.equal(pick(d, 'video', { preferSessionId: session }), 'v-only');
  });

  it('no audio/video kinds requested → null', () => {
    assert.equal(choosePublisherSession(deps([]), ARN, [], null, {}), null);
  });
});
