'use strict';

/**
 * Unit tests for src/utils/icsBuilder.js (hub#1199)
 *   - toIcsDate(): ISO → YYYYMMDDTHHMMSSZ, invalid input
 *   - escapeText(): RFC 5545 special-char escaping
 *   - foldLine(): RFC 5545 §3.1 75-octet line folding
 *   - buildIcs(): full VCALENDAR output, optional fields, date fallback
 */

const assert = require('assert');
// icsBuilder only exports buildIcs — reach internal helpers via module re-require
// by temporarily re-exporting them for testing.
// Since they're not exported we test them indirectly through buildIcs where
// possible, and directly by requiring a patched re-export below.
const { buildIcs } = require('../src/utils/icsBuilder');

async function run(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// Expose private helpers for direct testing by eval-patching the module source.
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(
  path.join(__dirname, '../src/utils/icsBuilder.js'), 'utf8'
);
// Append exports of private helpers and re-evaluate in a fresh module scope.
const vm = require('vm');
const sandbox = { module: { exports: {} }, require, Buffer, exports: {} };
vm.runInNewContext(
  src + '\nmodule.exports.toIcsDate = toIcsDate;\nmodule.exports.escapeText = escapeText;\nmodule.exports.foldLine = foldLine;',
  sandbox
);
const { toIcsDate, escapeText, foldLine } = sandbox.module.exports;

async function main() {
  const results = [];

  // --- toIcsDate ---

  results.push(await run('toIcsDate: converts ISO 8601 to ICS format', () => {
    const result = toIcsDate('2026-06-15T10:30:00.000Z');
    assert.strictEqual(result, '20260615T103000Z');
  }));

  results.push(await run('toIcsDate: returns null for invalid input', () => {
    assert.strictEqual(toIcsDate('not-a-date'), null);
    assert.strictEqual(toIcsDate('invalid'), null);
    assert.strictEqual(toIcsDate(''), null);
  }));

  results.push(await run('toIcsDate: strips hyphens, colons, and milliseconds', () => {
    const result = toIcsDate('2026-01-01T00:00:00.999Z');
    assert.strictEqual(result, '20260101T000000Z');
  }));

  // --- escapeText ---

  results.push(await run('escapeText: escapes backslash', () => {
    assert.strictEqual(escapeText('a\\b'), 'a\\\\b');
  }));

  results.push(await run('escapeText: escapes semicolon and comma', () => {
    assert.strictEqual(escapeText('a;b,c'), 'a\\;b\\,c');
  }));

  results.push(await run('escapeText: escapes newline', () => {
    assert.strictEqual(escapeText('line1\nline2'), 'line1\\nline2');
  }));

  results.push(await run('escapeText: null/undefined returns empty string', () => {
    assert.strictEqual(escapeText(null), '');
    assert.strictEqual(escapeText(undefined), '');
  }));

  results.push(await run('escapeText: plain text passes through unchanged', () => {
    assert.strictEqual(escapeText('hello world'), 'hello world');
  }));

  // --- foldLine ---

  results.push(await run('foldLine: line <= 75 bytes returned unchanged', () => {
    const short = 'SUMMARY:Short title that fits on one line';
    assert.strictEqual(foldLine(short), short);
  }));

  results.push(await run('foldLine: line > 75 bytes split at 75 with CRLF+SPACE', () => {
    const long = 'SUMMARY:' + 'A'.repeat(80); // 8 + 80 = 88 bytes
    const folded = foldLine(long);
    const lines = folded.split('\r\n');
    assert.strictEqual(lines.length, 2, 'should fold into 2 lines');
    assert.ok(lines[1].startsWith(' '), 'continuation line starts with space');
    // First line is exactly 75 bytes
    assert.strictEqual(Buffer.byteLength(lines[0], 'utf8'), 75);
  }));

  results.push(await run('foldLine: very long line folds into multiple continuation lines', () => {
    const long = 'DESCRIPTION:' + 'X'.repeat(200);
    const folded = foldLine(long);
    const lines = folded.split('\r\n');
    assert.ok(lines.length >= 3, `expected >= 3 lines, got ${lines.length}`);
    for (const [i, line] of lines.entries()) {
      assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `line ${i} too long: ${Buffer.byteLength(line, 'utf8')} bytes`);
    }
  }));

  // --- buildIcs ---

  results.push(await run('buildIcs: output starts with BEGIN:VCALENDAR', () => {
    const ics = buildIcs({ sessionId: 's1', title: 'Test' });
    assert.ok(ics.startsWith('BEGIN:VCALENDAR'), 'should start with VCALENDAR');
    assert.ok(ics.includes('END:VCALENDAR'), 'should end with VCALENDAR');
  }));

  results.push(await run('buildIcs: includes required VEVENT fields', () => {
    const ics = buildIcs({ sessionId: 's2', title: 'My Session',
      startIso: '2026-07-01T14:00:00Z', endIso: '2026-07-01T15:00:00Z' });
    assert.ok(ics.includes('BEGIN:VEVENT'));
    assert.ok(ics.includes('END:VEVENT'));
    assert.ok(ics.includes('UID:s2@lvs'));
    assert.ok(ics.includes('DTSTART:20260701T140000Z'));
    assert.ok(ics.includes('DTEND:20260701T150000Z'));
    assert.ok(ics.includes('SUMMARY:My Session'));
  }));

  results.push(await run('buildIcs: includes optional fields when provided', () => {
    const ics = buildIcs({
      sessionId: 's3', title: 'Talk',
      description: 'A great talk',
      ownerId: 'alice',
      publicUrl: 'https://example.com/stream',
      startIso: '2026-07-01T14:00:00Z',
    });
    assert.ok(ics.includes('DESCRIPTION:A great talk'));
    assert.ok(ics.includes('URL:https://example.com/stream'));
    assert.ok(ics.includes('ORGANIZER'));
  }));

  results.push(await run('buildIcs: omits optional fields when absent', () => {
    const ics = buildIcs({ sessionId: 's4', title: 'Basic' });
    assert.ok(!ics.includes('DESCRIPTION:'));
    assert.ok(!ics.includes('ORGANIZER'));
    assert.ok(!ics.includes('URL:'));
  }));

  results.push(await run('buildIcs: omits DTSTART/DTEND for invalid dates', () => {
    const ics = buildIcs({ sessionId: 's5', title: 'Bad Dates',
      startIso: 'invalid', endIso: 'also-invalid' });
    assert.ok(!ics.includes('DTSTART:'));
    assert.ok(!ics.includes('DTEND:'));
  }));

  results.push(await run('buildIcs: escapes special chars in title', () => {
    const ics = buildIcs({ sessionId: 's6', title: 'Q&A; Round 1, Take 2' });
    assert.ok(ics.includes('SUMMARY:Q&A\\; Round 1\\, Take 2'));
  }));

  results.push(await run('buildIcs: output ends with CRLF', () => {
    const ics = buildIcs({ sessionId: 's7', title: 'T' });
    assert.ok(ics.endsWith('\r\n'), 'should end with CRLF');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
