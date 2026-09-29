import test from 'node:test';
import assert from 'node:assert/strict';

import { _isRejoinableClientError } from '../src/useLVSHangout.js';

test('a refused re-subscribe (LVS_AUTH_REJECTED) is rejoinable, not a fatal hook error', () => {
  const err = Object.assign(new Error('LVS rejected the participant token (401) while re-subscribing'), { status: 401, code: 'LVS_AUTH_REJECTED' });
  assert.equal(_isRejoinableClientError(err), true);
});

test('every other client error still reaches `error`', () => {
  assert.equal(_isRejoinableClientError(new Error('WHIP: server returned 500')), false);
  assert.equal(_isRejoinableClientError('Stage token expired before connect'), false);
  assert.equal(_isRejoinableClientError(null), false);
});

test('an SFU that stayed unreachable past the outage grace (LVS_UNREACHABLE) is rejoinable', () => {
  const err = Object.assign(new Error('Lost the connection to LVS (stage socket closed) for 10s'), { code: 'LVS_UNREACHABLE' });
  assert.equal(_isRejoinableClientError(err), true);
});
