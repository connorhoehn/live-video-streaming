/**
 * Unit tests for src/log.js (hub#159).
 *
 * Pino writes via fs.writeSync(fd) by default which bypasses
 * process.stdout.write — so we use the `loggerFor(destination)` test
 * seam exposed by src/log.js to inject a Writable that records lines
 * we can inspect.
 *
 * Validates:
 *   - root.info / .warn / .error emit one JSON line each.
 *   - Each line carries {level, time, msg, ...ctx}.
 *   - root.child({subsystem: ...}) pre-binds context that appears on
 *     every emitted line.
 *   - The shared root logger has the documented surface (info/warn/
 *     error/debug/child/LEVEL).
 */

'use strict';

const assert = require('assert');
const { Writable } = require('stream');

function makeCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  stream._chunks = chunks;
  stream._lines = () => chunks
    .join('')
    .split('\n')
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
    .filter(Boolean);
  return stream;
}

async function runTest(name, fn) {
  try {
    await fn();
    process.stdout.write(`PASS  ${name}\n`);
    return true;
  } catch (err) {
    process.stdout.write(`FAIL  ${name}: ${err && err.message}\n`);
    if (err && err.stack) process.stderr.write(err.stack + '\n');
    return false;
  }
}

async function testInfoEmitsJson() {
  const dest = makeCaptureStream();
  const { loggerFor } = require('../src/log.js');
  const log = loggerFor(dest);
  log.info({ k: 1 }, 'hello');
  // pino flushes synchronously when destination is a plain Writable.
  const lines = dest._lines();
  assert.strictEqual(lines.length, 1, `expected 1 line, got ${lines.length}: ${dest._chunks.join('')}`);
  assert.strictEqual(lines[0].msg, 'hello');
  assert.strictEqual(lines[0].k, 1);
  assert.strictEqual(typeof lines[0].time, 'number');
  assert.strictEqual(lines[0].level, 30); // info
}

async function testChildBindsContext() {
  const dest = makeCaptureStream();
  const { loggerFor } = require('../src/log.js');
  const log = loggerFor(dest);
  const child = log.child({ subsystem: 'test-sub' });
  child.info('first');
  child.warn({ extra: 'x' }, 'second');
  const lines = dest._lines();
  assert.strictEqual(lines.length, 2);
  for (const l of lines) assert.strictEqual(l.subsystem, 'test-sub');
  assert.strictEqual(lines[0].msg, 'first');
  assert.strictEqual(lines[1].msg, 'second');
  assert.strictEqual(lines[1].extra, 'x');
  assert.strictEqual(lines[1].level, 40); // warn
}

async function testRootIsModuleExport() {
  const log = require('../src/log.js');
  assert.strictEqual(typeof log.info, 'function');
  assert.strictEqual(typeof log.warn, 'function');
  assert.strictEqual(typeof log.error, 'function');
  assert.strictEqual(typeof log.debug, 'function');
  assert.strictEqual(typeof log.child, 'function');
  assert.strictEqual(typeof log.loggerFor, 'function');
  assert.strictEqual(typeof log.LEVEL, 'string');
}

async function testErrorLevelEmitted() {
  const dest = makeCaptureStream();
  const { loggerFor } = require('../src/log.js');
  const log = loggerFor(dest);
  log.error({ err: 'boom' }, 'oops');
  const lines = dest._lines();
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].level, 50); // error
  assert.strictEqual(lines[0].err, 'boom');
}

async function main() {
  process.stdout.write('\n=== src/log.js (hub#159) ===\n');
  const results = [];
  results.push(await runTest('info emits one JSON line with {level,time,msg,ctx}', testInfoEmitsJson));
  results.push(await runTest('child() pre-binds context onto every line', testChildBindsContext));
  results.push(await runTest('module exports pino root + child + LEVEL + loggerFor', testRootIsModuleExport));
  results.push(await runTest('error level emits with level=50', testErrorLevelEmitted));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  process.stdout.write(`\n${passed}/${total} passed\n`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write('test harness crashed: ' + (err && err.message) + '\n');
  process.exit(2);
});
