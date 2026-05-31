'use strict';

// Unit tests for scripts/loop-parser/escalator.js (hub#1145).
// Exercises the strike-counter increment/reset logic, threshold
// escalation, and "already blocked, don't re-raise" idempotence.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadTaxonomy } = require('../scripts/loop-parser/taxonomy.js');
const {
  loadStrikes,
  saveStrikes,
  collectPassedSpecs,
  applyStrikes,
  blockerReason,
  run,
  STRIKE_THRESHOLD,
} = require('../scripts/loop-parser/escalator.js');

const FIXTURE_TAXONOMY = `# header
## Failure-class taxonomy

| Slug | Spec-name pattern | Error-message hints | Owner agent | Stub for hub-task title |
|---|---|---|---|---|
| \`alpha-class\` | \`alpha-spec*\` | \`error-a\` | \`live-video-streaming\` | "Alpha title" |
| \`beta-class\` | \`*beta*\` | \`error-b\` | \`websocket-gateway\` | "Beta title" |
`;

function tmpDesign() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-esc-test-'));
  const p = path.join(dir, 'DESIGN.md');
  fs.writeFileSync(p, FIXTURE_TAXONOMY);
  return p;
}

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-esc-strike-')), 'strikes.json');
}

test('saveStrikes / loadStrikes roundtrip', () => {
  const f = tmpFile();
  saveStrikes({ slug1: { count: 2, task_id: 100 } }, f);
  const loaded = loadStrikes(f);
  assert.equal(loaded.slug1.count, 2);
});

test('loadStrikes returns {} when file missing', () => {
  assert.deepEqual(loadStrikes(path.join(os.tmpdir(), 'definitely-not-there.json')), {});
});

test('collectPassedSpecs extracts only passed specs', () => {
  const json = {
    suites: [{
      title: 'outer',
      specs: [
        { title: 'spec-A', tests: [{ results: [{ status: 'passed' }] }] },
        { title: 'spec-B', tests: [{ results: [{ status: 'failed' }] }] },
      ],
    }],
  };
  const passed = collectPassedSpecs(json);
  assert.deepEqual(passed, ['outer > spec-A']);
});

test('applyStrikes increments matched-class counters', () => {
  const tax = loadTaxonomy(tmpDesign());
  const strikes = {};
  applyStrikes({
    strikes,
    parserActions: [
      { slug: 'alpha-class', appendedToTask: 11 },
      { slug: 'alpha-class', createdTask: 12 },
      { slug: 'beta-class', appendedToTask: 22 },
    ],
    passedSpecs: [],
    taxonomy: tax,
    now: '2026-05-30T00:00:00+00:00',
  });
  assert.equal(strikes['alpha-class'].count, 2);
  assert.equal(strikes['alpha-class'].task_id, 12);
  assert.equal(strikes['beta-class'].count, 1);
});

test('applyStrikes resets a slug when a matching spec passed', () => {
  const tax = loadTaxonomy(tmpDesign());
  const strikes = { 'alpha-class': { count: 2, task_id: 11, first_seen: 'x' } };
  applyStrikes({
    strikes,
    parserActions: [], // no new failures this run
    passedSpecs: ['alpha-spec-7'], // matches alpha-class spec pattern
    taxonomy: tax,
    now: '2026-05-30T00:00:00+00:00',
  });
  assert.equal(strikes['alpha-class'], undefined);
});

test('applyStrikes resets then re-increments in same run', () => {
  // If a green spec runs AND a failure of the same slug happens in
  // the same run, reset wins first then increment puts it at 1 (not
  // 3 → escalate). This preserves the "consecutive without recovery"
  // semantics from the design.
  const tax = loadTaxonomy(tmpDesign());
  const strikes = { 'alpha-class': { count: 2, task_id: 11, first_seen: 'x' } };
  applyStrikes({
    strikes,
    parserActions: [{ slug: 'alpha-class', appendedToTask: 11 }],
    passedSpecs: ['alpha-spec-99'],
    taxonomy: tax,
    now: '2026-05-30T00:00:00+00:00',
  });
  assert.equal(strikes['alpha-class'].count, 1);
});

test('applyStrikes ignores uncategorized + skipped actions', () => {
  const tax = loadTaxonomy(tmpDesign());
  const strikes = {};
  applyStrikes({
    strikes,
    parserActions: [
      { slug: 'uncategorized', createdTask: 50 },
      { specName: 'x', skipped: 'dedupe' },
      { slug: 'alpha-class' /* no task ids — should also skip */ },
    ],
    passedSpecs: [],
    taxonomy: tax,
    now: 't',
  });
  assert.deepEqual(strikes, {});
});

test('blockerReason produces an A/B/C lattice with the required shape', () => {
  const r = blockerReason({ slug: 'alpha-class', count: 3, taskId: 11, strikesFile: '/tmp/x.json' });
  assert.match(r, /Recommended: Option B/);
  assert.match(r, /\(A\)/); assert.match(r, /\(B\)/); assert.match(r, /\(C\)/);
  assert.match(r, /Cost:.*Risk:.*Long-term value:/);
  assert.match(r, /Pick A if:/); assert.match(r, /Pick B if:/); assert.match(r, /Pick C if:/);
  assert.match(r, /Technical detail/);
  assert.match(r, /hub#11/);
  assert.match(r, /alpha-class/);
});

test('run() escalates at threshold and is idempotent against existing blockers', () => {
  const designDoc = tmpDesign();
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-esc-art-'));
  const strikesFile = tmpFile();
  // Pre-seed strikes at threshold-1 against task 99.
  saveStrikes({ 'alpha-class': { count: STRIKE_THRESHOLD - 1, task_id: 99, first_seen: 't' } }, strikesFile);
  fs.writeFileSync(path.join(artifactsDir, 'parser-actions.json'),
    JSON.stringify({ actions: [{ slug: 'alpha-class', appendedToTask: 99 }] }));
  fs.writeFileSync(path.join(artifactsDir, 'playwright.json'), JSON.stringify({ suites: [] }));

  const raised = [];
  const mockHub = {
    findOpenBlocker: () => null,
    raiseBlocker: (agent, taskId, reason) => { raised.push({ agent, taskId, reason }); return 7000; },
    close: () => {},
  };
  const { events, strikes } = run(artifactsDir, { hub: mockHub, designDoc, strikesFile });
  assert.equal(strikes['alpha-class'].count, STRIKE_THRESHOLD);
  const raisedEvent = events.find((e) => e.escalation === 'raised');
  assert.ok(raisedEvent);
  assert.equal(raisedEvent.taskId, 99);
  assert.equal(raised.length, 1);
  assert.match(raised[0].reason, /Recommended: Option B/);

  // Second run with same state: a blocker already exists → don't re-raise.
  const raised2 = [];
  const mockHub2 = {
    findOpenBlocker: (taskId) => taskId === 99 ? { id: 7000, reason: 'pre-existing' } : null,
    raiseBlocker: (a, t, r) => { raised2.push({ a, t, r }); return 7001; },
    close: () => {},
  };
  const { events: events2 } = run(artifactsDir, { hub: mockHub2, designDoc, strikesFile });
  assert.equal(raised2.length, 0);
  const skipEvent = events2.find((e) => e.escalation === 'already-blocked');
  assert.ok(skipEvent);
});

test('run() resets all strikes for a slug whose spec passed', () => {
  const designDoc = tmpDesign();
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-esc-art-'));
  const strikesFile = tmpFile();
  saveStrikes({ 'alpha-class': { count: 2, task_id: 99, first_seen: 't' } }, strikesFile);
  fs.writeFileSync(path.join(artifactsDir, 'parser-actions.json'), JSON.stringify({ actions: [] }));
  fs.writeFileSync(path.join(artifactsDir, 'playwright.json'), JSON.stringify({
    suites: [{ title: 'top', specs: [{ title: 'alpha-spec-2', tests: [{ results: [{ status: 'passed' }] }] }] }],
  }));

  const mockHub = { findOpenBlocker: () => null, raiseBlocker: () => 0, close: () => {} };
  const { events, strikes } = run(artifactsDir, { hub: mockHub, designDoc, strikesFile });
  assert.equal(strikes['alpha-class'], undefined);
  assert.ok(events.find((e) => e.reset && e.slug === 'alpha-class'));
});
