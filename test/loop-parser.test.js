'use strict';

// Unit tests for scripts/loop-parser/ (hub#1144).
// Exercises taxonomy markdown parsing, specificity matching, Playwright
// JSON failure extraction, and the end-to-end run() against a captured
// fixture with an injected in-memory mock hub.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadTaxonomy, splitTicked, globToRegex } = require('../scripts/loop-parser/taxonomy.js');
const { collectFailures, matchFailure, run } = require('../scripts/loop-parser/cli.js');

const FIXTURE_TAXONOMY = `# header

intro text

## Failure-class taxonomy

| Slug | Spec-name pattern | Error-message hints | Owner agent | Stub for hub-task title |
|---|---|---|---|---|
| \`alpha-class\` | \`alpha-spec*\`, \`*pattern-a*\` | \`error-a.*hint\`, \`alpha.*boom\` | \`live-video-streaming\` | "Alpha class title stub" |
| \`beta-class\` | \`*beta*\` | \`error-b\` | \`websocket-gateway\` | "Beta class title stub" |

trailing.
`;

function writeTaxonomyFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-parser-test-'));
  const p = path.join(dir, 'DESIGN.md');
  fs.writeFileSync(p, FIXTURE_TAXONOMY);
  return { dir, designDoc: p };
}

test('splitTicked strips backticks and trims', () => {
  assert.deepEqual(splitTicked('`a`, `b-c`,  `d`'), ['a', 'b-c', 'd']);
  assert.deepEqual(splitTicked('`x`'), ['x']);
});

test('globToRegex converts * to .* and is case-insensitive', () => {
  assert.ok(globToRegex('foo*bar').test('foo-anything-Bar'));
  assert.ok(globToRegex('*camera*black*').test('two-tab-camera-then-Black-screen'));
  assert.ok(!globToRegex('camera-bidir').test('screen-share-fanout'));
});

test('loadTaxonomy parses table rows with correct fields', () => {
  const { designDoc } = writeTaxonomyFixture();
  const tax = loadTaxonomy(designDoc);
  assert.equal(tax.length, 2);
  assert.equal(tax[0].slug, 'alpha-class');
  assert.equal(tax[0].owner, 'live-video-streaming');
  assert.equal(tax[0].titleStub, 'Alpha class title stub');
  assert.equal(tax[0].specPatterns.length, 2);
  assert.equal(tax[0].errorHints.length, 2);
  assert.ok(tax[0].specPatterns[0].test('alpha-spec-one'));
  assert.ok(tax[0].errorHints[0].test('error-a deep hint'));
  assert.equal(tax[1].slug, 'beta-class');
  assert.equal(tax[1].owner, 'websocket-gateway');
});

test('loadTaxonomy throws when section missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-parser-test-'));
  const p = path.join(dir, 'no-section.md');
  fs.writeFileSync(p, '# no taxonomy here\n');
  assert.throws(() => loadTaxonomy(p), /No "## Failure-class taxonomy"/);
});

test('loadTaxonomy parses the real design doc on main', () => {
  const real = path.join(__dirname, '..', '.agent', 'E2E-RUNNER-DESIGN.md');
  const tax = loadTaxonomy(real);
  assert.ok(tax.length >= 4, `expected ≥4 rows, got ${tax.length}`);
  const slugs = tax.map((r) => r.slug);
  for (const expected of ['black-screen', 'screen-share-fanout', 'recording-playback', 'hangout-join']) {
    assert.ok(slugs.includes(expected), `missing slug ${expected}`);
  }
});

test('matchFailure: error-hint match beats spec-only match', () => {
  const { designDoc } = writeTaxonomyFixture();
  const tax = loadTaxonomy(designDoc);
  // Failure A matches alpha by spec-only, beta by error-hint → beta wins.
  const failure = { specName: 'alpha-spec-1', errorMessage: 'error-b happened' };
  const m = matchFailure(failure, tax);
  assert.equal(m.slug, 'beta-class');
});

test('matchFailure: earlier row wins within same tier', () => {
  const { designDoc } = writeTaxonomyFixture();
  const tax = loadTaxonomy(designDoc);
  // Failure matches alpha by error-hint AND beta by spec-only → alpha
  // (error-hit tier beats spec-only tier).
  const failure = { specName: 'beta-thing', errorMessage: 'error-a.matching.hint' };
  assert.equal(matchFailure(failure, tax).slug, 'alpha-class');
});

test('matchFailure returns null when nothing matches', () => {
  const { designDoc } = writeTaxonomyFixture();
  const tax = loadTaxonomy(designDoc);
  assert.equal(matchFailure({ specName: 'zeta', errorMessage: 'nope' }, tax), null);
});

test('collectFailures walks nested suites/specs/tests/results', () => {
  const json = {
    suites: [{
      title: 'outer',
      suites: [{
        title: 'inner',
        specs: [{
          title: 'spec-1',
          tests: [{
            results: [
              { status: 'passed' },
              { status: 'failed', error: { message: 'boom' }, attachments: [
                { name: 'trace', path: '/t/t.zip' },
                { name: 'screenshot', path: '/t/s.png' },
              ]},
            ],
          }],
        }],
      }],
    }],
  };
  const fails = collectFailures(json);
  assert.equal(fails.length, 1);
  assert.equal(fails[0].specName, 'outer > inner > spec-1');
  assert.equal(fails[0].errorMessage, 'boom');
  assert.equal(fails[0].tracePath, '/t/t.zip');
  assert.equal(fails[0].screenshotPath, '/t/s.png');
});

test('run() appends to open task, creates new for unmatched, dedupes traces', () => {
  const { designDoc } = writeTaxonomyFixture();
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-parser-art-'));
  const playwrightJson = {
    suites: [{
      title: 'calls.spec.ts',
      specs: [
        // Will match beta-class (error-hint) and find an open task
        { title: 'beta-flow-A', tests: [{ results: [
          { status: 'failed', error: { message: 'error-b!' }, attachments: [{ name: 'trace', path: '/t/1.zip' }] },
        ] }] },
        // Will be uncategorized — creates new task owned by self
        { title: 'unknown-flow', tests: [{ results: [
          { status: 'failed', error: { message: 'mystery' }, attachments: [{ name: 'trace', path: '/t/2.zip' }] },
        ] }] },
        // Same trace as first beta — should be dedupe-skipped
        { title: 'beta-flow-B', tests: [{ results: [
          { status: 'failed', error: { message: 'error-b!' }, attachments: [{ name: 'trace', path: '/t/1.zip' }] },
        ] }] },
      ],
    }],
  };
  fs.writeFileSync(path.join(artifactsDir, 'playwright.json'), JSON.stringify(playwrightJson));

  const logs = [];
  const created = [];
  const mockHub = {
    findOpenTask: (stub) => stub === 'Beta class title stub' ? { id: 555, status: 'open', owner_agent: 'websocket-gateway' } : null,
    findDoneTask: () => null,
    appendLog: (agent, msg) => logs.push({ agent, msg }),
    createTask: (t) => { const id = 9000 + created.length; created.push({ id, ...t }); return id; },
    close: () => {},
  };

  const { actions } = run(artifactsDir, { hub: mockHub, designDoc });

  assert.equal(actions.length, 3);
  assert.equal(actions[0].appendedToTask, 555);
  assert.equal(actions[0].slug, 'beta-class');
  assert.equal(actions[1].createdTask, 9000);
  assert.equal(actions[1].slug, 'uncategorized');
  assert.equal(actions[1].owner, 'live-video-streaming');
  assert.equal(actions[2].skipped, 'dedupe');
  assert.equal(logs.length, 1);
  assert.match(logs[0].msg, /task #555 class=beta-class/);
  assert.equal(created.length, 1);
  assert.match(created[0].title, /uncategorized e2e failure/);

  // parser-actions.json was written
  const written = JSON.parse(fs.readFileSync(path.join(artifactsDir, 'parser-actions.json'), 'utf8'));
  assert.equal(written.actions.length, 3);
});

test('run() marks regression-of when only a done task exists', () => {
  const { designDoc } = writeTaxonomyFixture();
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-parser-art-'));
  const playwrightJson = {
    suites: [{
      title: 'calls.spec.ts',
      specs: [{
        title: 'alpha-spec-1',
        tests: [{ results: [
          { status: 'failed', error: { message: 'error-a some hint' }, attachments: [] },
        ] }],
      }],
    }],
  };
  fs.writeFileSync(path.join(artifactsDir, 'playwright.json'), JSON.stringify(playwrightJson));

  const created = [];
  const mockHub = {
    findOpenTask: () => null,
    findDoneTask: (stub) => stub === 'Alpha class title stub' ? { id: 777, summary: 'fixed before' } : null,
    appendLog: () => {},
    createTask: (t) => { const id = 8000 + created.length; created.push({ id, ...t }); return id; },
    close: () => {},
  };

  const { actions } = run(artifactsDir, { hub: mockHub, designDoc });
  assert.equal(actions[0].regressionOf, 777);
  assert.match(created[0].title, /regression of hub#777/);
  assert.match(created[0].description, /regression-of: hub#777/);
});
