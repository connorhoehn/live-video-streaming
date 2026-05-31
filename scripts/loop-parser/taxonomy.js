'use strict';

// scripts/loop-parser/taxonomy.js — parses the failure-class taxonomy
// table out of .agent/E2E-RUNNER-DESIGN.md (hub#1077 design). The doc
// is the single source of truth; do not duplicate rows in code.
//
// Returns: [{ slug, specPatterns: RegExp[], errorHints: RegExp[],
//             owner, titleStub }]

const fs = require('node:fs');

const TAXONOMY_HEADER_RE = /^##\s+Failure-class taxonomy\s*$/m;
const ROW_RE =
  /^\|\s*`([^`]+)`\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*`([^`]+)`\s*\|\s*"([^"]+)"\s*\|\s*$/;

function splitTicked(field) {
  return field
    .split(',')
    .map((s) => s.trim().replace(/^`|`$/g, ''))
    .filter(Boolean);
}

function globToRegex(glob) {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(escaped, 'i');
}

function loadTaxonomy(designDocPath) {
  const text = fs.readFileSync(designDocPath, 'utf8');
  const header = text.match(TAXONOMY_HEADER_RE);
  if (!header) {
    throw new Error(`No "## Failure-class taxonomy" section in ${designDocPath}`);
  }
  const body = text.slice(header.index);
  const rows = [];
  for (const line of body.split('\n')) {
    const m = line.match(ROW_RE);
    if (!m) continue;
    const [, slug, specRaw, errRaw, owner, titleStub] = m;
    rows.push({
      slug,
      specPatterns: splitTicked(specRaw).map(globToRegex),
      errorHints: splitTicked(errRaw).map((s) => new RegExp(s, 'i')),
      owner,
      titleStub,
    });
  }
  if (rows.length === 0) {
    throw new Error(`Taxonomy section found but contains no rows in ${designDocPath}`);
  }
  return rows;
}

module.exports = { loadTaxonomy, splitTicked, globToRegex };
