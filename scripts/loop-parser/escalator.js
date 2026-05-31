#!/usr/bin/env node
'use strict';

// scripts/loop-parser/escalator.js — hub#1145.
// Counts consecutive failures per failure-class slug across runs.
// When a slug hits STRIKE_THRESHOLD without a green-spec reset in
// between, raises a blocker against its associated hub task with a
// plain-language A/B/C lattice reason. Reads parser-actions.json +
// playwright.json from the runner artifacts dir; persists per-slug
// state in /tmp/lvs-loop-strikes.json.

const fs = require('node:fs');
const path = require('node:path');
const { loadTaxonomy } = require('./taxonomy.js');
const { open: openHub, isoNow } = require('./hub.js');

const STRIKES_FILE = process.env.LOOP_STRIKES_FILE || '/tmp/lvs-loop-strikes.json';
const STRIKE_THRESHOLD = Number(process.env.STRIKE_THRESHOLD || 3);
const DEFAULT_DESIGN_DOC = path.join(__dirname, '..', '..', '.agent', 'E2E-RUNNER-DESIGN.md');
const SELF_AGENT = 'live-video-streaming';

function loadStrikes(file = STRIKES_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return {}; }
}

function saveStrikes(strikes, file = STRIKES_FILE) {
  fs.writeFileSync(file, JSON.stringify(strikes, null, 2));
}

function collectPassedSpecs(playwrightJson) {
  const out = [];
  const walk = (suite, parents) => {
    const titles = [...parents, suite.title].filter(Boolean);
    for (const spec of suite.specs || []) {
      for (const test of spec.tests || []) {
        const passed = (test.results || []).some((r) => r.status === 'passed');
        if (passed) out.push([...titles, spec.title].join(' > '));
      }
    }
    for (const c of suite.suites || []) walk(c, titles);
  };
  for (const s of playwrightJson.suites || []) walk(s, []);
  return out;
}

function applyStrikes({ strikes, parserActions, passedSpecs, taxonomy, now }) {
  const events = [];
  for (const row of taxonomy) {
    if (!strikes[row.slug]) continue;
    const reset = passedSpecs.some((spec) => row.specPatterns.some((re) => re.test(spec)));
    if (reset) {
      events.push({ slug: row.slug, reset: true, previousCount: strikes[row.slug].count });
      delete strikes[row.slug];
    }
  }
  for (const a of parserActions) {
    if (!a.slug || a.slug === 'uncategorized' || a.skipped) continue;
    const taskId = a.appendedToTask || a.createdTask;
    if (!taskId) continue;
    const cur = strikes[a.slug] || { count: 0, first_seen: now, task_id: taskId };
    cur.count += 1;
    cur.last_seen = now;
    cur.task_id = taskId;
    strikes[a.slug] = cur;
    events.push({ slug: a.slug, incrementedTo: cur.count, taskId });
  }
  return events;
}

const BLOCKER_TEMPLATE = fs.readFileSync(path.join(__dirname, 'escalator-blocker.tmpl'), 'utf8');

function blockerReason({ slug, count, taskId, strikesFile }) {
  return BLOCKER_TEMPLATE
    .replaceAll('{{SLUG}}', slug)
    .replaceAll('{{COUNT}}', String(count))
    .replaceAll('{{TASK_ID}}', String(taskId))
    .replaceAll('{{STRIKES_FILE}}', strikesFile)
    .replaceAll('{{THRESHOLD}}', String(STRIKE_THRESHOLD));
}

function run(artifactsDir, { hub, designDoc = process.env.LOOP_DESIGN_DOC || DEFAULT_DESIGN_DOC, strikesFile = STRIKES_FILE } = {}) {
  const actionsPath = path.join(artifactsDir, 'parser-actions.json');
  const pwPath = path.join(artifactsDir, 'playwright.json');
  const parserOutput = fs.existsSync(actionsPath) ? JSON.parse(fs.readFileSync(actionsPath, 'utf8')) : { actions: [] };
  const pwJson = fs.existsSync(pwPath) ? JSON.parse(fs.readFileSync(pwPath, 'utf8')) : { suites: [] };
  const taxonomy = loadTaxonomy(designDoc);
  const strikes = loadStrikes(strikesFile);
  const now = isoNow();
  const passedSpecs = collectPassedSpecs(pwJson);
  const events = applyStrikes({ strikes, parserActions: parserOutput.actions || [], passedSpecs, taxonomy, now });
  saveStrikes(strikes, strikesFile);

  const ownsHub = !hub;
  if (ownsHub) hub = openHub();
  try {
    for (const [slug, state] of Object.entries(strikes)) {
      if (state.count < STRIKE_THRESHOLD) continue;
      const existing = hub.findOpenBlocker(state.task_id);
      if (existing) { events.push({ slug, escalation: 'already-blocked', taskId: state.task_id, blockerId: existing.id }); continue; }
      const blockerId = hub.raiseBlocker(SELF_AGENT, state.task_id, blockerReason({ slug, count: state.count, taskId: state.task_id, strikesFile }));
      events.push({ slug, escalation: 'raised', taskId: state.task_id, blockerId });
    }
  } finally {
    if (ownsHub) hub.close();
  }

  fs.writeFileSync(
    path.join(artifactsDir, 'escalator-actions.json'),
    JSON.stringify({ at: now, strikesFile, events }, null, 2)
  );
  return { events, strikes };
}

function main(argv) {
  const artifactsDir = argv[0];
  if (!artifactsDir) { console.error('usage: escalator.js <artifacts-dir>'); process.exit(2); }
  const { events } = run(artifactsDir);
  console.log(JSON.stringify({ events }, null, 2));
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main, run, loadStrikes, saveStrikes, collectPassedSpecs, applyStrikes, blockerReason, STRIKE_THRESHOLD };
