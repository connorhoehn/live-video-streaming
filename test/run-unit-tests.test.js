'use strict';

/**
 * Self-test for the unit test runner's discovery: it must find `*.test.js`
 * anywhere under a root, honour the EXCLUDE list and skipped directories,
 * and tell node:test files from plain scripts by their imports.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const runner = require('./run-unit-tests');

function write(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

describe('discoverTestFiles', () => {
  let root;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-unit-tests-'));
    write(root, 'test/top.test.js', "require('node:test');\n");
    write(root, 'test/nested/deep/inner.test.js', '// plain\n');
    write(root, 'test/helpers/helper.js', '// not a test\n');
    write(root, 'test/cluster-test.js', '// integration entry point, not *.test.js\n');
    write(root, 'test/e2e/flow.spec.js', '// playwright spec\n');
    write(root, 'test/browser/smoke.test.js', '// excluded by directory\n');
    write(root, 'test/one-off.test.js', '// excluded by exact path\n');
    write(root, 'test/node_modules/pkg/dep.test.js', '// never walked\n');
    write(root, 'test/fixtures/sample.test.js', '// never walked\n');
    write(root, 'scripts/fuzz/fuzz.test.js', '// second root\n');
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('finds *.test.js at any depth across every root, sorted', () => {
    const files = runner.discoverTestFiles({ repoRoot: root, roots: ['test', 'scripts'], exclude: {} });
    assert.deepEqual(files, [
      'scripts/fuzz/fuzz.test.js',
      'test/browser/smoke.test.js',
      'test/nested/deep/inner.test.js',
      'test/one-off.test.js',
      'test/top.test.js',
    ]);
  });

  it('drops excluded directories and exact paths', () => {
    const files = runner.discoverTestFiles({
      repoRoot: root,
      roots: ['test'],
      exclude: { 'test/browser/': 'browser', 'test/one-off.test.js': 'one-off' },
    });
    assert.deepEqual(files, ['test/nested/deep/inner.test.js', 'test/top.test.js']);
  });

  it('a directory exclusion does not swallow a sibling file sharing its prefix', () => {
    write(root, 'test/browser-adjacent.test.js', '// not under test/browser/\n');
    const files = runner.discoverTestFiles({ repoRoot: root, roots: ['test'], exclude: { 'test/browser/': 'x' } });
    assert.ok(files.includes('test/browser-adjacent.test.js'));
    assert.ok(!files.includes('test/browser/smoke.test.js'));
  });

  it('ignores a root that does not exist', () => {
    assert.deepEqual(runner.discoverTestFiles({ repoRoot: root, roots: ['missing'], exclude: {} }), []);
  });
});

describe('usesNodeTest', () => {
  it('detects require and import forms', () => {
    assert.equal(runner.usesNodeTest("const { describe } = require('node:test');"), true);
    assert.equal(runner.usesNodeTest('const test = require("node:test")'), true);
    assert.equal(runner.usesNodeTest("import { it } from 'node:test';"), true);
  });

  it('ignores plain scripts and mere mentions of node:test', () => {
    assert.equal(runner.usesNodeTest("const assert = require('assert');"), false);
    assert.equal(runner.usesNodeTest('// the node:test suite lives elsewhere'), false);
    assert.equal(runner.usesNodeTest("require('node:assert')"), false);
  });
});

describe('runner lists', () => {
  it('every EXCLUDE, KNOWN_FAILING and FLAKY entry exists and has a reason', () => {
    assert.deepEqual(runner.staleEntries(), []);
  });

  it('the real discovery excludes test/browser and includes this file', () => {
    const files = runner.discoverTestFiles();
    assert.ok(files.includes('test/run-unit-tests.test.js'));
    assert.ok(!files.some((f) => f.startsWith('test/browser/')));
  });
});
