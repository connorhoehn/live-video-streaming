/**
 * Drop-in compatibility test.
 *
 * Asserts that `@connorhoehn/lvs-react` exports the same public symbols as
 * `@connorhoehn/realtime-modules/client/video` (as of v0.11.1). This is the
 * load-bearing design constraint for Wave 1 — if these diverge, the
 * vite-alias migration in Wave 3 stops being a one-line change.
 *
 * Method: read realtime-modules's `client/video/index.ts` source at
 * `../../../realtime-modules/src/client/video/index.ts` if available, parse
 * its `export {...}` blocks, compare set-equality with our `index.js`
 * runtime exports. Skips with a clear log line if realtime-modules isn't
 * checked out locally.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RM_INDEX = path.resolve(
  __dirname,
  '../../../../realtime-modules/src/client/video/index.ts',
);

function parseExportedSymbols(source) {
  // Match: export { Foo, type Bar, Baz as Qux } from '...';
  // Also: export type Foo from '...';
  const out = new Set();
  const blockRe = /export\s+\{([^}]+)\}/g;
  let m;
  while ((m = blockRe.exec(source)) !== null) {
    const inner = m[1];
    for (const raw of inner.split(',')) {
      let name = raw.trim();
      if (!name) continue;
      // Drop `type ` prefix.
      name = name.replace(/^type\s+/, '');
      // `Foo as Bar` → Bar (the exported name).
      const asIdx = name.indexOf(' as ');
      if (asIdx !== -1) name = name.slice(asIdx + 4).trim();
      // Strip trailing comments / whitespace.
      name = name.split(/\s/)[0];
      if (name) out.add(name);
    }
  }
  return out;
}

test('lvs-react exports match realtime-modules/client/video public surface', async () => {
  if (!fs.existsSync(RM_INDEX)) {
    console.warn(`SKIP: realtime-modules not at ${RM_INDEX}; clone the sibling repo to run this test`);
    return;
  }
  const rmSource = fs.readFileSync(RM_INDEX, 'utf8');
  const rmExports = parseExportedSymbols(rmSource);

  const ourMod = await import('../src/index.js');
  const ourRuntimeExports = new Set(Object.keys(ourMod));

  // Read our index.d.ts to capture type-only exports too.
  const dtsSource = fs.readFileSync(path.resolve(__dirname, '../src/index.d.ts'), 'utf8');
  const ourTypeExports = new Set();
  // Capture: export type Foo, export interface Foo, export class Foo, export function Foo
  const declRe = /export\s+(?:type|interface|class|function|const)\s+(\w+)/g;
  let m;
  while ((m = declRe.exec(dtsSource)) !== null) ourTypeExports.add(m[1]);
  const ourAllExports = new Set([...ourRuntimeExports, ...ourTypeExports]);

  const missing = [...rmExports].filter((s) => !ourAllExports.has(s));
  const extra = [...ourAllExports].filter((s) => !rmExports.has(s));

  if (missing.length > 0) {
    console.error('Missing from lvs-react:', missing.join(', '));
  }
  if (extra.length > 0) {
    console.log('Extra in lvs-react (acceptable as additive surface):', extra.join(', '));
  }
  assert.deepStrictEqual(
    missing,
    [],
    `lvs-react is missing ${missing.length} symbols from realtime-modules/client/video — drop-in compat broken`,
  );
});

test('lvs-react runtime exports include the load-bearing 3-consumer surface', async () => {
  const mod = await import('../src/index.js');
  // The 3 consumers in websocket-gateway today import these symbols.
  for (const name of ['LVSProvider', 'useLVSHangout', 'decodeArn']) {
    assert.ok(
      typeof mod[name] !== 'undefined',
      `expected ${name} to be a non-undefined export`,
    );
  }
});
