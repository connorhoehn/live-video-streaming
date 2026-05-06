'use strict';

/**
 * Unit tests for two zero-coverage modules:
 *
 * src/services/chapterGen.js
 *   - BACKEND defaults to 'none' when CHAPTERS_BACKEND env is unset
 *   - BACKEND reflects CHAPTERS_BACKEND env value when set
 *   - generateChapters() returns [] when BACKEND is 'none'
 *   - generateChapters() returns [] when transcript is null
 *   - generateChapters() returns [] when transcript is empty string
 *   - generateChapters() returns [] for unknown BACKEND (default branch)
 *   - generateChapters() returns [] on API error (error recovery path)
 *
 * src/placement/MediaSoupLoadPlacement.js
 *   - updateNodeLoad() stores load entry for nodeId
 *   - getNodeLoad() returns stored load
 *   - getNodeLoad() returns 0 for unknown node (optimistic)
 *   - getNodeLoad() returns 0 for stale entry (> 30 seconds old)
 *   - selectNode() returns localNodeId when candidates array is empty
 *   - selectNode() returns the least-loaded candidate
 *   - selectNode() prefers localNodeId on equal load
 *   - selectNode() includes candidates with no load data (treated as 0 = least loaded)
 */

const assert = require('assert');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// ============================================================
// src/services/chapterGen.js
// ============================================================

function loadChapterGen(backendEnv) {
  const modPath = require.resolve('../src/services/chapterGen');
  delete require.cache[modPath];
  const prev = process.env.CHAPTERS_BACKEND;
  if (backendEnv !== undefined) process.env.CHAPTERS_BACKEND = backendEnv;
  else delete process.env.CHAPTERS_BACKEND;
  try {
    return require('../src/services/chapterGen');
  } finally {
    if (prev !== undefined) process.env.CHAPTERS_BACKEND = prev;
    else delete process.env.CHAPTERS_BACKEND;
    delete require.cache[modPath];
  }
}

async function runChapterGenTests(results) {
  results.push(await run('chapterGen: BACKEND defaults to "none" when CHAPTERS_BACKEND unset', async () => {
    const { BACKEND } = loadChapterGen(undefined);
    assert.strictEqual(BACKEND, 'none');
  }));

  results.push(await run('chapterGen: BACKEND reflects CHAPTERS_BACKEND env value', async () => {
    const { BACKEND } = loadChapterGen('claude');
    assert.strictEqual(BACKEND, 'claude');
  }));

  results.push(await run('chapterGen: generateChapters() returns [] when BACKEND is "none"', async () => {
    const { generateChapters } = loadChapterGen('none');
    const result = await generateChapters('some transcript', 300);
    assert.deepStrictEqual(result, []);
  }));

  results.push(await run('chapterGen: generateChapters() returns [] when transcript is null', async () => {
    const { generateChapters } = loadChapterGen('none');
    const result = await generateChapters(null, 300);
    assert.deepStrictEqual(result, []);
  }));

  results.push(await run('chapterGen: generateChapters() returns [] when transcript is empty string', async () => {
    const { generateChapters } = loadChapterGen('none');
    const result = await generateChapters('', 300);
    assert.deepStrictEqual(result, []);
  }));

  results.push(await run('chapterGen: generateChapters() returns [] for unknown BACKEND (default branch)', async () => {
    const { generateChapters } = loadChapterGen('unknown-backend');
    const result = await generateChapters('some transcript text here', 300);
    assert.deepStrictEqual(result, []);
  }));

  results.push(await run('chapterGen: generateChapters() returns [] on require() error (error recovery)', async () => {
    // Load with BACKEND=claude — since @anthropic-ai/sdk is not installed in this
    // project, require('@anthropic-ai/sdk') inside generateChaptersClaude() throws.
    // The outer try/catch in generateChapters() catches it and returns [].
    const { generateChapters } = loadChapterGen('claude');
    const result = await generateChapters('transcript text for error recovery test', 120);
    assert.deepStrictEqual(result, [], 'should return [] when the AI SDK require() fails');
  }));
}

// ============================================================
// src/placement/MediaSoupLoadPlacement.js
// ============================================================

const MediaSoupLoadPlacement = require('../src/placement/MediaSoupLoadPlacement');

async function runPlacementTests(results) {
  results.push(await run('updateNodeLoad() stores load entry for nodeId', async () => {
    const p = new MediaSoupLoadPlacement();
    p.updateNodeLoad('node-1', 42);
    assert.strictEqual(p.getNodeLoad('node-1'), 42);
  }));

  results.push(await run('getNodeLoad() returns 0 for unknown node (optimistic)', async () => {
    const p = new MediaSoupLoadPlacement();
    assert.strictEqual(p.getNodeLoad('node-unknown'), 0);
  }));

  results.push(await run('getNodeLoad() returns 0 for stale entry (>30s old)', async () => {
    const p = new MediaSoupLoadPlacement();
    // Directly set an entry with an old timestamp (31 seconds ago)
    p._nodeLoads.set('node-stale', { load: 99, updatedAt: Date.now() - 31000 });
    assert.strictEqual(p.getNodeLoad('node-stale'), 0, 'stale entry should return 0');
  }));

  results.push(await run('getNodeLoad() returns load for fresh entry', async () => {
    const p = new MediaSoupLoadPlacement();
    p._nodeLoads.set('node-fresh', { load: 15, updatedAt: Date.now() - 5000 }); // 5s old
    assert.strictEqual(p.getNodeLoad('node-fresh'), 15);
  }));

  results.push(await run('selectNode() returns localNodeId when candidates array is empty', async () => {
    const p = new MediaSoupLoadPlacement();
    const result = p.selectNode('resource-1', 'local-node', []);
    assert.strictEqual(result, 'local-node');
  }));

  results.push(await run('selectNode() returns the least-loaded candidate', async () => {
    const p = new MediaSoupLoadPlacement();
    p.updateNodeLoad('node-A', 100);
    p.updateNodeLoad('node-B', 30);
    p.updateNodeLoad('node-C', 70);
    const result = p.selectNode('res-1', 'local', ['node-A', 'node-B', 'node-C']);
    assert.strictEqual(result, 'node-B', 'should select node with lowest load');
  }));

  results.push(await run('selectNode() prefers localNodeId when tied for lowest load', async () => {
    const p = new MediaSoupLoadPlacement();
    p.updateNodeLoad('node-A', 50);
    p.updateNodeLoad('local', 50); // tied with node-A
    // On equal load, localNodeId should win (per implementation: `load === minLoad && nodeId === localNodeId`)
    const result = p.selectNode('res-1', 'local', ['node-A', 'local']);
    assert.strictEqual(result, 'local', 'local node should win on tie');
  }));

  results.push(await run('selectNode() treats unknown-load nodes as 0 (least loaded)', async () => {
    const p = new MediaSoupLoadPlacement();
    p.updateNodeLoad('node-heavy', 200);
    // 'node-new' has no load data → treated as 0 → should be selected
    const result = p.selectNode('res-1', 'local', ['node-heavy', 'node-new']);
    assert.strictEqual(result, 'node-new', 'unknown-load node should win with load=0');
  }));

  results.push(await run('selectNode() returns single candidate regardless of load', async () => {
    const p = new MediaSoupLoadPlacement();
    p.updateNodeLoad('only-node', 999);
    const result = p.selectNode('res-1', 'local', ['only-node']);
    assert.strictEqual(result, 'only-node');
  }));
}

// ============================================================
// Main
// ============================================================

async function main() {
  const results = [];
  await runChapterGenTests(results);
  await runPlacementTests(results);

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
