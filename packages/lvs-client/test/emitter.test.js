import test from 'node:test';
import assert from 'node:assert/strict';

import { TypedEmitter } from '../src/emitter.js';

test('TypedEmitter delivers events in registration order', () => {
  const e = new TypedEmitter();
  const seen = [];
  e.on('hit', (v) => seen.push(['a', v]));
  e.on('hit', (v) => seen.push(['b', v]));
  e.emit('hit', 1);
  assert.deepEqual(seen, [['a', 1], ['b', 1]]);
});

test('TypedEmitter once() fires once and self-removes', () => {
  const e = new TypedEmitter();
  let n = 0;
  e.once('hit', () => n++);
  e.emit('hit');
  e.emit('hit');
  assert.equal(n, 1);
  assert.equal(e.listenerCount('hit'), 0);
});

test('TypedEmitter survives a throwing listener and reports via error', () => {
  const e = new TypedEmitter();
  const errs = [];
  e.on('error', (err) => errs.push(err.message));
  e.on('hit', () => { throw new Error('boom'); });
  e.on('hit', () => { /* still runs */ });
  e.emit('hit');
  assert.equal(errs.length, 1);
  assert.equal(errs[0], 'boom');
});

test('TypedEmitter off() removes the handler', () => {
  const e = new TypedEmitter();
  let n = 0;
  const h = () => n++;
  e.on('hit', h);
  e.emit('hit');
  e.off('hit', h);
  e.emit('hit');
  assert.equal(n, 1);
});

test('TypedEmitter removeAllListeners() clears one event or all', () => {
  const e = new TypedEmitter();
  e.on('a', () => {});
  e.on('a', () => {});
  e.on('b', () => {});
  assert.equal(e.listenerCount('a'), 2);
  e.removeAllListeners('a');
  assert.equal(e.listenerCount('a'), 0);
  assert.equal(e.listenerCount('b'), 1);
  e.removeAllListeners();
  assert.equal(e.listenerCount('b'), 0);
});
