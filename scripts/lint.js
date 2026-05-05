#!/usr/bin/env node
/**
 * Syntax checker — runs `node --check` on all .js files in src/.
 * Fails fast with clear output on the first broken file.
 * Wired into `npm test` and the Dockerfile build.
 */

const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const srcDir = path.join(__dirname, '..', 'src');

function collectJsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if (entry.name.endsWith('.js')) {
      results.push(full);
    }
  }
  return results;
}

const files = collectJsFiles(srcDir);
let failed = 0;

console.log(`Checking ${files.length} files for syntax errors...\n`);

for (const file of files) {
  try {
    execSync(`node --check "${file}"`, { stdio: 'pipe' });
  } catch (e) {
    failed++;
    const rel = path.relative(path.join(__dirname, '..'), file);
    console.error(`FAIL  ${rel}`);
    const stderr = e.stderr ? e.stderr.toString() : '';
    if (stderr) {
      for (const line of stderr.split('\n').slice(0, 5)) {
        console.error(`      ${line}`);
      }
    }
    console.error('');
  }
}

if (failed > 0) {
  console.error(`\n${failed} file(s) have syntax errors.`);
  process.exit(1);
} else {
  console.log(`All ${files.length} files OK.`);
}
