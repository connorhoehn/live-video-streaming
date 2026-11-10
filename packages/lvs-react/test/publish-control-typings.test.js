// The hand-written index.d.ts must declare what the runtime exports and what
// useLVSHangout returns for participants and publish control.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as barrel from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dts = fs.readFileSync(path.join(here, '../src/index.d.ts'), 'utf8');
const hangoutSrc = fs.readFileSync(path.join(here, '../src/useLVSHangout.js'), 'utf8');

test('the participants and publish-control exports exist at runtime and are declared', () => {
  for (const name of ['useLVSParticipants', 'reduceParticipantsState', 'createParticipantsClient', 'reducePublishState', 'isPublishRevokedError']) {
    assert.equal(typeof barrel[name], 'function', `${name} is not exported`);
    assert.match(dts, new RegExp(`export function ${name}\\(`), `${name} is not declared`);
  }
  for (const name of ['EMPTY_PARTICIPANTS_STATE', 'EMPTY_PUBLISH_STATE']) {
    assert.ok(barrel[name] && Object.isFrozen(barrel[name]), `${name} is not exported frozen`);
    assert.match(dts, new RegExp(`export const ${name}:`), `${name} is not declared`);
  }
});

test('useLVSHangout returns, and index.d.ts declares, the publish-control fields', () => {
  assert.match(hangoutSrc, /client\.on\('publishRevoked'/);
  assert.match(hangoutSrc, /client\.on\('publishGranted'/);
  for (const field of ['canPublish', 'publishRevoked', 'publishRevokedReason']) {
    assert.match(hangoutSrc, new RegExp(`\\n\\s+${field}:`), `useLVSHangout does not return ${field}`);
    assert.match(dts, new RegExp(`\\n\\s+${field}: `), `index.d.ts does not declare ${field}`);
  }
  assert.match(hangoutSrc, /\n\s+startPublishing,\n/);
  assert.match(dts, /\n\s+startPublishing: \(/);
  // SessionMember
  assert.match(dts, /\n\s+attributes: Record<string, unknown>;/);
});
