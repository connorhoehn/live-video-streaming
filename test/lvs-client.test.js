/**
 * Root-runner entry for the @connorhoehn/lvs-client SDK test suite.
 *
 * The SDK lives at packages/lvs-client/ and its node:test suite ships under
 * packages/lvs-client/test/. This file is the bridge into the repo's existing
 * unit-test runner (test/run-unit-tests.js → spawn node <file>): it shells out
 * to `node --test packages/lvs-client/test/*.test.js` and forwards the exit
 * code.
 */

'use strict';

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const pkgDir = path.join(__dirname, '..', 'packages', 'lvs-client', 'test');
if (!fs.existsSync(pkgDir)) {
  console.error(`lvs-client test directory missing at ${pkgDir}`);
  process.exit(1);
}

// integration.test.js runs against a real cluster — it skips cleanly when env
// vars are missing, but the unit-test bridge here excludes it to match the
// repo's existing UNIT_TESTS vs INTEGRATION_TESTS split in run-unit-tests.js.
const testFiles = fs.readdirSync(pkgDir)
  .filter((f) => f.endsWith('.test.js') && f !== 'integration.test.js')
  .map((f) => path.join(pkgDir, f));

if (testFiles.length === 0) {
  console.error('no lvs-client test files found');
  process.exit(1);
}

const result = spawnSync('node', ['--test', ...testFiles], { stdio: 'inherit' });
process.exit(result.status === null ? 1 : result.status);
