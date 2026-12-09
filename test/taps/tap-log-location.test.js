'use strict';
// A WHIP sink's resource Location can carry a capability (a session token in
// its path or query). TapManager logs its origin only.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const TapManager = require('../../src/taps/TapManager');

describe('WHIP Location in logs', () => {
  it('keeps the origin and drops the path and query', () => {
    assert.equal(TapManager._locationForLog('https://sink.example/whip/resource/SECRET-123?token=abc'), 'https://sink.example');
    assert.equal(TapManager._locationForLog('/whip/resource/SECRET-123'), '(relative)');
    assert.equal(TapManager._locationForLog(null), null);
  });
  it('no log call in TapManager passes the raw Location', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../src/taps/TapManager.js'), 'utf8');
    const logCalls = src.split('\n').filter((l) => /\blog\.(info|warn|debug|error|trace)\(/.test(l));
    for (const line of logCalls) {
      assert.doesNotMatch(line, /location:\s*(whipLocation|locationUrl)/, line.trim());
    }
  });
});
