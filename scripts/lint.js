#!/usr/bin/env node
/**
 * Lint: two stages.
 *
 *   1. Syntax — `node --check` on every .js file in src/. Needs nothing
 *      installed; reports every broken file.
 *   2. ESLint — `eslint .` with the flat config in eslint.config.js (defect
 *      rules only: undefined references, duplicate keys, unreachable code,
 *      ...). Errors fail; warnings are printed but do not fail unless
 *      --strict is passed (then any warning fails, like --max-warnings 0).
 *
 * Usage:
 *   node scripts/lint.js               syntax + eslint (npm run lint)
 *   node scripts/lint.js --strict      syntax + eslint, warnings fail (npm run lint:strict)
 *   node scripts/lint.js --syntax-only syntax only
 *
 * ESLint is skipped, with a notice, when eslint.config.js is not present:
 * Dockerfile.tester copies src/, test/ and scripts/ but not the config, and
 * runs `npm test` (which runs this script). If the config is present but the
 * eslint package is not installed, that is an error.
 *
 * Wired into `npm run lint`, `npm test` and CI.
 */

const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const rootDir = path.join(__dirname, '..');
const srcDir = path.join(rootDir, 'src');
const args = new Set(process.argv.slice(2));
const strict = args.has('--strict');
const syntaxOnly = args.has('--syntax-only');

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

function checkSyntax() {
  const files = collectJsFiles(srcDir);
  let failed = 0;

  console.log(`Checking ${files.length} files for syntax errors...\n`);

  for (const file of files) {
    try {
      execSync(`node --check "${file}"`, { stdio: 'pipe' });
    } catch (e) {
      failed++;
      const rel = path.relative(rootDir, file);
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
    return false;
  }
  console.log(`All ${files.length} files OK.`);
  return true;
}

async function runEslint() {
  if (!fs.existsSync(path.join(rootDir, 'eslint.config.js'))) {
    console.log('\neslint.config.js not present; skipping ESLint (syntax check only).');
    return true;
  }

  let ESLint;
  try {
    ({ ESLint } = require('eslint'));
  } catch (err) {
    console.error(`\nESLint is not installed (${err.message}). Run npm ci with devDependencies.`);
    return false;
  }

  console.log(`\nRunning ESLint${strict ? ' (strict: warnings fail)' : ''}...`);
  const eslint = new ESLint({ cwd: rootDir });
  const results = await eslint.lintFiles(['.']);
  const formatter = await eslint.loadFormatter('stylish');
  const output = await formatter.format(results);
  if (output) console.log(output);

  const errors = results.reduce((n, r) => n + r.errorCount + r.fatalErrorCount, 0);
  const warnings = results.reduce((n, r) => n + r.warningCount, 0);
  console.log(`ESLint: ${results.length} files, ${errors} error(s), ${warnings} warning(s).`);

  if (errors > 0) return false;
  if (strict && warnings > 0) {
    console.error('Strict mode: warnings are not allowed.');
    return false;
  }
  return true;
}

(async () => {
  const syntaxOk = checkSyntax();
  if (!syntaxOk) process.exit(1);
  if (syntaxOnly) return;
  const eslintOk = await runEslint();
  if (!eslintOk) process.exit(1);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
