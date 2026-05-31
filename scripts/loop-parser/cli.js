#!/usr/bin/env node
'use strict';

// scripts/loop-parser/cli.js — entry for the failure parser + hub
// matcher (hub#1144). Reads <artifacts-dir>/playwright.json, matches
// failures against the taxonomy in .agent/E2E-RUNNER-DESIGN.md, then
// either appends a log line to an existing open hub task (with the
// matching title-stub) or creates a new one. Idempotence rules per
// design unit B.
//
//   usage: node scripts/loop-parser/cli.js <artifacts-dir>
//   env:   AGENT_HUB_DB, LOOP_DESIGN_DOC (override for tests)

const fs = require('node:fs');
const path = require('node:path');
const { loadTaxonomy } = require('./taxonomy.js');
const { open: openHub } = require('./hub.js');

const SELF_AGENT = 'live-video-streaming';
const DEFAULT_DESIGN_DOC = path.join(__dirname, '..', '..', '.agent', 'E2E-RUNNER-DESIGN.md');

function collectFailures(playwrightJson) {
  const out = [];
  const walk = (suite, parents) => {
    const titles = [...parents, suite.title].filter(Boolean);
    for (const spec of suite.specs || []) {
      for (const test of spec.tests || []) {
        for (const r of test.results || []) {
          if (r.status !== 'failed' && r.status !== 'timedOut') continue;
          const a = r.attachments || [];
          out.push({
            specName: [...titles, spec.title].join(' > '),
            errorMessage: (r.error && r.error.message) || '',
            tracePath: (a.find((x) => x.name === 'trace') || {}).path || null,
            screenshotPath: (a.find((x) => x.name === 'screenshot') || {}).path || null,
          });
        }
      }
    }
    for (const c of suite.suites || []) walk(c, titles);
  };
  for (const s of playwrightJson.suites || []) walk(s, []);
  return out;
}

// Specificity: error-hint match beats spec-name-only; within tied
// tier the earlier row wins (strict-greater keeps first match).
function matchFailure(failure, taxonomy) {
  let best = null, bestScore = -1;
  for (const row of taxonomy) {
    const errHit = row.errorHints.some((re) => re.test(failure.errorMessage));
    const specHit = row.specPatterns.some((re) => re.test(failure.specName));
    if (!errHit && !specHit) continue;
    const score = (errHit ? 100 : 0) + (specHit ? 1 : 0);
    if (score > bestScore) { best = row; bestScore = score; }
  }
  return best;
}

function run(artifactsDir, { hub, designDoc = process.env.LOOP_DESIGN_DOC || DEFAULT_DESIGN_DOC } = {}) {
  const jsonPath = path.join(artifactsDir, 'playwright.json');
  if (!fs.existsSync(jsonPath)) throw new Error(`missing ${jsonPath}`);
  const taxonomy = loadTaxonomy(designDoc);
  const json = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const failures = collectFailures(json);
  const actions = [];
  const seen = new Set();
  const ownsHub = !hub;
  if (ownsHub) hub = openHub();
  try {
    for (const f of failures) {
      const dedupeKey = f.tracePath || f.specName;
      if (seen.has(dedupeKey)) { actions.push({ specName: f.specName, skipped: 'dedupe' }); continue; }
      seen.add(dedupeKey);
      const row = matchFailure(f, taxonomy);
      const slug = row ? row.slug : 'uncategorized';
      const owner = row ? row.owner : SELF_AGENT;
      const titleStub = row ? row.titleStub : 'uncategorized e2e failure';
      const open = hub.findOpenTask(titleStub);
      if (open) {
        const errLine = (f.errorMessage || '').split('\n')[0].slice(0, 240);
        hub.appendLog(SELF_AGENT,
          `[e2e-loop] task #${open.id} class=${slug} spec="${f.specName}" trace=${f.tracePath || 'n/a'} err="${errLine}"`);
        actions.push({ slug, appendedToTask: open.id, specName: f.specName });
        continue;
      }
      const closed = hub.findDoneTask(titleStub);
      const title = closed
        ? `${f.specName} — regression of hub#${closed.id}`
        : `${titleStub} — ${f.specName}`;
      const description = [
        '[e2e-loop autoreport]',
        `class: ${slug}`,
        `spec: ${f.specName}`,
        `trace: ${f.tracePath || 'n/a'}`,
        `screenshot: ${f.screenshotPath || 'n/a'}`,
        `error: ${(f.errorMessage || '').split('\n').slice(0, 5).join(' | ')}`,
        closed ? `regression-of: hub#${closed.id}` : '',
      ].filter(Boolean).join('\n');
      const taskId = hub.createTask({ title, description, owner, priority: 2 });
      actions.push({ slug, createdTask: taskId, owner, specName: f.specName, regressionOf: closed ? closed.id : null });
    }
  } finally {
    if (ownsHub) hub.close();
  }
  fs.writeFileSync(
    path.join(artifactsDir, 'parser-actions.json'),
    JSON.stringify({ at: new Date().toISOString(), artifactsDir, actions }, null, 2)
  );
  return { actions };
}

function main(argv) {
  const artifactsDir = argv[0];
  if (!artifactsDir) { console.error('usage: cli.js <artifacts-dir>'); process.exit(2); }
  const { actions } = run(artifactsDir);
  console.log(JSON.stringify({ actions }, null, 2));
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main, run, collectFailures, matchFailure };
