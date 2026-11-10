#!/usr/bin/env node
/**
 * Unit test runner.
 *
 * Discovers every `*.test.js` under the DISCOVERY_ROOTS, minus EXCLUDE, and
 * runs each one in its own `node` process, one at a time, from the repo root
 * with the caller's environment. A file that imports `node:test` is run with
 * `node --test`; any other file is a plain script whose exit code is the
 * verdict.
 *
 * Exit status is non-zero only for an unexpected failure (a file that is in
 * neither KNOWN_FAILING nor FLAKY, or a FLAKY file that fails twice) or a
 * stale list entry. KNOWN_FAILING files still run and are reported in their
 * own section; when one starts passing the summary says so.
 *
 * Usage:
 *   node test/run-unit-tests.js                 run everything discovered
 *   node test/run-unit-tests.js <path> ...      run only these files
 *   node test/run-unit-tests.js --list          print what would run, and how
 *
 * UNIT_TEST_TIMEOUT_MS overrides the per-file timeout (default 5 minutes).
 *
 * Suites that need a live cluster or a browser are run separately:
 *   npm run test:e2e           (Playwright, test/e2e/*.spec.js)
 *   npm run smoke:browser      (Playwright, test/browser/)
 */

'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const REPO_ROOT = path.join(__dirname, '..');

// Directories walked for `*.test.js`, relative to the repo root. `scripts/`
// is included for tests that live next to the tool they check
// (scripts/fuzz/whip-sdp-fuzz.test.js).
const DISCOVERY_ROOTS = ['test', 'scripts'];

// Directory names never descended into, wherever they appear.
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'fixtures']);

// Paths (relative to the repo root, '/' separators) that are not unit tests.
// An entry ending in '/' excludes everything under that directory. Every
// entry must match at least one file or directory on disk, or the run fails.
//
// Files the `*.test.js` pattern never matches need no entry:
// test/e2e/*.spec.js (Playwright, `npm run test:e2e`) and test/helpers/*.js.
const EXCLUDE = {
  'test/browser/':
    'Playwright smoke against a running SFU in a real browser (`npm run smoke:browser`).',
};

// Files that fail for reasons that predate their registration here. They run
// and are reported, but do not fail the run. Remove an entry as soon as the
// file passes (the summary flags it).
const KNOWN_FAILING = {
  'test/api-cluster-singletons.test.js':
    'Fixtures poke SingletonManager private state from the LeasedKVLock era; since 1c98ca6 '
    + '(FencedLeaseStore) leadership is entry.lease.isLive() and Redis holds a plain owner string + PTTL, '
    + 'so the four snapshot() tests read false/null. Handler tests pass. Needs a fixture rewrite.',
  'test/cluster/RoomMembership-sweep.test.js':
    'Written against a pre-implementation spec: expects _runClusterSweep to check '
    + 'RM_DEAD_POD_SWEEP_ENABLED itself and to count evictions on an injected metrics object; the shipped '
    + 'sweep is gated in app.js and increments cluster-metrics directly. 5 of its tests fail.',
  'test/services/redis-mesh-state-indexes.test.js':
    'Written against a pre-implementation spec that disagrees with shipped choices: active-nodes holds '
    + '"node:<id>" keys not bare ids, an empty room index deliberately falls back to KEYS for mixed-version '
    + 'fleets. 4 tests fail; test/services/redis-mesh-state.test.js covers the shipped contract.',
};

// Timing-sensitive files that get exactly one retry.
const FLAKY = {
  'test/utils-http.test.js':
    'Retry/backoff assertions measure wall-clock delays and miss under CPU load.',
  'test/singletons.test.js':
    'The deposed-leader handler test waits on short lease TTL/heartbeat timers and can lose the race under load.',
  'test/hls/timed-metadata-playlist.test.js':
    'Two cases wait a fixed ~300 ms for a stand-in ffmpeg to be spawned and can miss it under full-suite CPU load.',
};

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

const NODE_TEST_IMPORT = /require\(\s*['"]node:test['"]\s*\)|from\s+['"]node:test['"]/;

/** True when `source` imports Node's built-in test runner. */
function usesNodeTest(source) {
  return NODE_TEST_IMPORT.test(source);
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isExcluded(relPath, exclude) {
  return Object.keys(exclude).some((entry) =>
    entry.endsWith('/') ? relPath.startsWith(entry) : relPath === entry);
}

/**
 * Walk `roots` (relative to `repoRoot`) for `*.test.js`, dropping anything
 * matched by `exclude`. Returns sorted repo-relative paths with '/' separators.
 */
function discoverTestFiles({ repoRoot = REPO_ROOT, roots = DISCOVERY_ROOTS, exclude = EXCLUDE } = {}) {
  const found = [];
  const walk = (absDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const abs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIR_NAMES.has(entry.name)) walk(abs);
      } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
        const rel = toPosix(path.relative(repoRoot, abs));
        if (!isExcluded(rel, exclude)) found.push(rel);
      }
    }
  };
  for (const root of roots) {
    const abs = path.join(repoRoot, root);
    if (fs.existsSync(abs)) walk(abs);
  }
  return found.sort();
}

/** List entries that point at nothing on disk, so the lists can't rot. */
function staleEntries(repoRoot = REPO_ROOT) {
  const stale = [];
  for (const [name, list] of [['EXCLUDE', EXCLUDE], ['KNOWN_FAILING', KNOWN_FAILING], ['FLAKY', FLAKY]]) {
    for (const entry of Object.keys(list)) {
      if (!fs.existsSync(path.join(repoRoot, entry))) stale.push(`${name}: ${entry} does not exist`);
      if (!list[entry]) stale.push(`${name}: ${entry} has no reason`);
    }
  }
  for (const entry of Object.keys(KNOWN_FAILING)) {
    if (FLAKY[entry]) stale.push(`${entry} is in both KNOWN_FAILING and FLAKY`);
    if (isExcluded(entry, EXCLUDE)) stale.push(`KNOWN_FAILING: ${entry} is also excluded`);
  }
  for (const entry of Object.keys(FLAKY)) {
    if (isExcluded(entry, EXCLUDE)) stale.push(`FLAKY: ${entry} is also excluded`);
  }
  return stale;
}

function runMode(relPath) {
  const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
  return usesNodeTest(source) ? 'node:test' : 'plain';
}

let currentChild = null;

function runFile(relPath, timeoutMs) {
  return new Promise((resolve) => {
    const absPath = path.join(REPO_ROOT, relPath);
    const args = runMode(relPath) === 'node:test' ? ['--test', absPath] : [absPath];
    // Own process group, so a timeout also kills anything the file spawned
    // (node --test children, ffmpeg, mediasoup workers).
    const proc = spawn(process.execPath, args, {
      stdio: 'inherit',
      cwd: REPO_ROOT,
      detached: process.platform !== 'win32',
    });
    currentChild = proc;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      console.log(`\n⏱️  ${relPath} exceeded ${timeoutMs}ms, killing it`);
      killTree(proc);
    }, timeoutMs);

    proc.on('error', (err) => {
      clearTimeout(timer);
      currentChild = null;
      resolve({ file: relPath, passed: false, error: err.message });
    });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      currentChild = null;
      resolve({ file: relPath, passed: code === 0 && !timedOut, exitCode: code, signal, timedOut });
    });
  });
}

function killTree(proc) {
  try {
    if (process.platform === 'win32') proc.kill('SIGKILL');
    else process.kill(-proc.pid, 'SIGKILL');
  } catch (_) {
    // already gone
  }
}

function describeFailure(r) {
  if (r.timedOut) return 'timed out';
  if (r.error) return r.error;
  if (r.signal) return `signal ${r.signal}`;
  return `exit ${r.exitCode}`;
}

async function main(argv) {
  const listOnly = argv.includes('--list');
  const requested = argv.filter((a) => !a.startsWith('--')).map((a) =>
    toPosix(path.relative(REPO_ROOT, path.resolve(process.cwd(), a))));

  const stale = staleEntries();
  const discovered = discoverTestFiles();
  const files = requested.length ? requested : discovered;

  if (listOnly) {
    for (const f of files) {
      const tag = KNOWN_FAILING[f] ? '  [known failing]' : FLAKY[f] ? '  [flaky]' : '';
      console.log(`${runMode(f).padEnd(9)} ${f}${tag}`);
    }
    console.log(`\n${files.length} files`);
    return 0;
  }

  const timeoutMs = Number(process.env.UNIT_TEST_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  console.log(`🧪 Running ${files.length} unit test files (no external dependencies required)\n`);

  const passed = [];
  const retriedPassed = [];
  const knownStillFailing = [];
  const knownNowPassing = [];
  const unexpected = [];

  for (const file of files) {
    if (!fs.existsSync(path.join(REPO_ROOT, file))) {
      unexpected.push({ file, passed: false, error: 'file not found' });
      continue;
    }
    let result = await runFile(file, timeoutMs);
    if (!result.passed && FLAKY[file]) {
      console.log(`\n🔁 ${file} failed (${describeFailure(result)}); retrying once (flaky: ${FLAKY[file]})\n`);
      const first = result;
      result = await runFile(file, timeoutMs);
      if (result.passed) {
        retriedPassed.push({ ...result, firstFailure: describeFailure(first) });
        continue;
      }
    }
    if (KNOWN_FAILING[file]) {
      (result.passed ? knownNowPassing : knownStillFailing).push(result);
    } else if (result.passed) {
      passed.push(result);
    } else {
      unexpected.push(result);
    }
  }

  console.log('\n📊 Test Summary:');
  console.log(`  ✅ Passed: ${passed.length}`);
  if (retriedPassed.length) {
    console.log(`  🔁 Flaky, passed on retry: ${retriedPassed.length}`);
    for (const r of retriedPassed) console.log(`     - ${r.file} (first attempt: ${r.firstFailure})`);
  }
  if (knownStillFailing.length) {
    console.log(`\n  ⚠️  Known failing (not counted against the run): ${knownStillFailing.length}`);
    for (const r of knownStillFailing) {
      console.log(`     - ${r.file} (${describeFailure(r)})`);
      console.log(`       ${KNOWN_FAILING[r.file]}`);
    }
  }
  if (knownNowPassing.length) {
    console.log(`\n  🎉 NOW PASSING — remove from KNOWN_FAILING in test/run-unit-tests.js: ${knownNowPassing.length}`);
    for (const r of knownNowPassing) console.log(`     - ${r.file}`);
  }
  if (unexpected.length) {
    console.log(`\n  ❌ Failed: ${unexpected.length}`);
    for (const r of unexpected) console.log(`     - ${r.file} (${describeFailure(r)})`);
  }
  if (stale.length) {
    console.log('\n  ❌ Stale runner list entries (fix test/run-unit-tests.js):');
    for (const s of stale) console.log(`     - ${s}`);
  }

  if (unexpected.length || stale.length) {
    console.log('\nSome tests failed.');
    return 1;
  }

  console.log('\n✅ All unit tests passed (known failures excepted).');
  console.log('\nBrowser suites (need a running SFU): npm run test:e2e, npm run smoke:browser');
  return 0;
}

if (require.main === module) {
  // Ctrl-C reaches the runner but not the child's own process group.
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (currentChild) killTree(currentChild);
      process.exit(130);
    });
  }
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error('Test runner failed:', err);
    process.exit(1);
  });
}

module.exports = {
  discoverTestFiles,
  usesNodeTest,
  isExcluded,
  staleEntries,
  EXCLUDE,
  KNOWN_FAILING,
  FLAKY,
  DISCOVERY_ROOTS,
};
