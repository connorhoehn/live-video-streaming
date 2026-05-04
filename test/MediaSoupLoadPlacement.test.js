/**
 * Unit tests for src/placement/MediaSoupLoadPlacement.js
 *
 * Run with: node test/MediaSoupLoadPlacement.test.js
 */

const assert = require('assert');
const MediaSoupLoadPlacement = require('../src/placement/MediaSoupLoadPlacement');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}

console.log('MediaSoupLoadPlacement');

// updateNodeLoad tests
test('stores load value for a node', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('node-1', 42);
  assert.strictEqual(placement.getNodeLoad('node-1'), 42);
});

test('updates existing load value', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('node-1', 10);
  placement.updateNodeLoad('node-1', 20);
  assert.strictEqual(placement.getNodeLoad('node-1'), 20);
});

test('stores separate values for different nodes', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('node-1', 10);
  placement.updateNodeLoad('node-2', 25);
  assert.strictEqual(placement.getNodeLoad('node-1'), 10);
  assert.strictEqual(placement.getNodeLoad('node-2'), 25);
});

// getNodeLoad tests
test('returns 0 for unknown nodes', () => {
  const placement = new MediaSoupLoadPlacement();
  assert.strictEqual(placement.getNodeLoad('unknown'), 0);
});

test('returns cached load for known nodes', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('node-1', 15);
  assert.strictEqual(placement.getNodeLoad('node-1'), 15);
});

test('returns 0 for stale entries (>30s)', () => {
  const placement = new MediaSoupLoadPlacement();
  const originalDateNow = Date.now;
  const baseTime = 1000000000000;

  Date.now = () => baseTime;
  placement.updateNodeLoad('node-1', 50);
  assert.strictEqual(placement.getNodeLoad('node-1'), 50);

  Date.now = () => baseTime + 31000;
  assert.strictEqual(placement.getNodeLoad('node-1'), 0);

  Date.now = originalDateNow;
});

test('returns cached load for entries within 30s window', () => {
  const placement = new MediaSoupLoadPlacement();
  const originalDateNow = Date.now;
  const baseTime = 1000000000000;

  Date.now = () => baseTime;
  placement.updateNodeLoad('node-1', 50);

  Date.now = () => baseTime + 29000;
  assert.strictEqual(placement.getNodeLoad('node-1'), 50);

  Date.now = originalDateNow;
});

// selectNode tests
test('returns localNodeId when candidates array is empty', () => {
  const placement = new MediaSoupLoadPlacement();
  const result = placement.selectNode('resource-1', 'local', []);
  assert.strictEqual(result, 'local');
});

test('selects node with lowest load', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('node-1', 50);
  placement.updateNodeLoad('node-2', 20);
  placement.updateNodeLoad('node-3', 80);

  const result = placement.selectNode('resource-1', 'local', ['node-1', 'node-2', 'node-3']);
  assert.strictEqual(result, 'node-2');
});

test('prefers localNodeId when loads are tied', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('local', 30);
  placement.updateNodeLoad('node-1', 30);
  placement.updateNodeLoad('node-2', 30);

  const result = placement.selectNode('resource-1', 'local', ['local', 'node-1', 'node-2']);
  assert.strictEqual(result, 'local');
});

test('treats unknown nodes as load=0 (optimistic)', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('node-1', 50);

  const result = placement.selectNode('resource-1', 'local', ['node-1', 'node-2']);
  assert.strictEqual(result, 'node-2');
});

test('treats stale nodes as load=0', () => {
  const placement = new MediaSoupLoadPlacement();
  const originalDateNow = Date.now;
  const baseTime = 1000000000000;

  Date.now = () => baseTime;
  placement.updateNodeLoad('node-1', 10);
  placement.updateNodeLoad('node-2', 50);

  Date.now = () => baseTime + 31000;
  const result = placement.selectNode('resource-1', 'local', ['node-1', 'node-2']);
  assert.strictEqual(result, 'node-1');

  Date.now = originalDateNow;
});

test('selects from all candidates including localNodeId', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('local', 100);
  placement.updateNodeLoad('node-1', 50);

  const result = placement.selectNode('resource-1', 'local', ['local', 'node-1']);
  assert.strictEqual(result, 'node-1');
});

test('handles single candidate', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('node-1', 75);

  const result = placement.selectNode('resource-1', 'local', ['node-1']);
  assert.strictEqual(result, 'node-1');
});

test('picks first lowest when multiple non-local nodes tie', () => {
  const placement = new MediaSoupLoadPlacement();
  placement.updateNodeLoad('node-1', 40);
  placement.updateNodeLoad('node-2', 40);
  placement.updateNodeLoad('node-3', 40);

  const result = placement.selectNode('resource-1', 'local', ['node-1', 'node-2', 'node-3']);
  assert.strictEqual(result, 'node-1');
});

test('prefers local when local ties with unknown nodes', () => {
  const placement = new MediaSoupLoadPlacement();
  const result = placement.selectNode('resource-1', 'local', ['local', 'node-unknown']);
  assert.strictEqual(result, 'local');
});

test('handles all nodes stale', () => {
  const placement = new MediaSoupLoadPlacement();
  const originalDateNow = Date.now;
  const baseTime = 1000000000000;

  Date.now = () => baseTime;
  placement.updateNodeLoad('node-1', 30);
  placement.updateNodeLoad('node-2', 50);

  Date.now = () => baseTime + 31000;
  const result = placement.selectNode('resource-1', 'local', ['node-1', 'node-2']);
  assert.strictEqual(result, 'node-1');

  Date.now = originalDateNow;
});

if (process.exitCode === 1) {
  console.log('\nMediaSoupLoadPlacement.test.js: FAILED');
} else {
  console.log('MediaSoupLoadPlacement.test.js: passed');
}
