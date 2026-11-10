// The hand-written index.d.ts is the package's only type surface, so it has
// to track src/index.js exactly: a runtime export with no declaration is
// invisible to TypeScript consumers, and a declared value with no runtime
// export compiles and then throws at import. Both have happened (the
// quality-monitor exports shipped untyped). This test compares the two
// mechanically, and pins VERSION to package.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as sdk from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dts = fs.readFileSync(path.join(here, '../src/index.d.ts'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(here, '../package.json'), 'utf8'));

/** name -> declaration keyword, for every top-level `export <kw> Name` in the .d.ts. */
function declaredExports(source) {
  const out = new Map();
  const re = /^export\s+(?:declare\s+)?(class|function|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(source)) !== null) {
    if (!out.has(m[2])) out.set(m[2], m[1]);
  }
  // `export { A, B }` blocks, should one ever appear.
  const block = /^export\s*\{([^}]*)\}/gm;
  while ((m = block.exec(source)) !== null) {
    for (const part of m[1].split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop();
      if (name && !out.has(name)) out.set(name, 'reexport');
    }
  }
  return out;
}

const VALUE_KINDS = new Set(['class', 'function', 'const', 'let', 'var', 'enum', 'reexport']);
const declared = declaredExports(dts);
const runtime = Object.keys(sdk);

test('every runtime export of src/index.js is declared in index.d.ts as a value', () => {
  const missing = runtime.filter((n) => !declared.has(n));
  assert.deepEqual(missing, [], `runtime exports with no declaration: ${missing.join(', ')}`);
  const typeOnly = runtime.filter((n) => declared.has(n) && !VALUE_KINDS.has(declared.get(n)));
  assert.deepEqual(typeOnly, [], `runtime exports declared only as types: ${typeOnly.join(', ')}`);
});

test('every value declared in index.d.ts exists at runtime with a matching kind', () => {
  const problems = [];
  for (const [name, kind] of declared) {
    if (!VALUE_KINDS.has(kind)) continue;
    if (!(name in sdk)) { problems.push(`${name}: declared ${kind}, not exported`); continue; }
    const v = sdk[name];
    if ((kind === 'class' || kind === 'function') && typeof v !== 'function') {
      problems.push(`${name}: declared ${kind}, runtime is ${typeof v}`);
    }
    if (kind === 'const' && v === undefined) problems.push(`${name}: declared const, runtime is undefined`);
  }
  assert.deepEqual(problems, []);
});

test('the declaration parser sees the surface (guards against a regex that matches nothing)', () => {
  for (const name of ['LvsClient', 'ConnectionQualityMonitor', 'computeQualityTier', 'extractQualityStats', 'VERSION', 'LvsClientEvents', 'LvsParticipantsClient', 'LvsRequestError', 'validateParticipantAttributes', 'SDK_VERSION', 'LvsPublishControlEvent']) {
    assert.ok(declared.has(name), `${name} not found in index.d.ts`);
  }
});

test('VERSION equals package.json version', () => {
  assert.equal(sdk.VERSION, pkg.version);
});
