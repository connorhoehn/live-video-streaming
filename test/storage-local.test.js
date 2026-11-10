/**
 * Unit tests for LocalBackend storage operations (hub#618).
 *
 * Covers:
 *  - putStream: writes Readable to filesystem, returns url + size
 *  - putFile: copies local file to storage key
 *  - getReadStream: returns readable for stored key
 *  - delete: removes file at key
 *  - list: recursive directory listing with size + mtime
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Readable } = require('stream');
const { createBackend } = require('../src/storage');

// ── Test helpers ────────────────────────────────────────────────────────

function makeTempDir() {
  const base = path.join(os.tmpdir(), 'storage-test-' + Math.random().toString(36).slice(2));
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

function makeReadable(content) {
  return Readable.from([Buffer.from(content, 'utf8')]);
}

async function streamToString(readable) {
  const chunks = [];
  for await (const chunk of readable) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function runTest(name, fn) {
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

// ── Tests ───────────────────────────────────────────────────────────────

async function testPutStreamWritesFile() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    const content = 'hello from stream';
    const result = await storage.putStream('test.txt', makeReadable(content));

    assert.ok(result.url.startsWith('file://'));
    assert.strictEqual(result.size, Buffer.byteLength(content));

    const written = fs.readFileSync(path.join(dir, 'test.txt'), 'utf8');
    assert.strictEqual(written, content);
  } finally {
    cleanupDir(dir);
  }
}

async function testPutStreamNestedPath() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    const result = await storage.putStream('nested/dir/file.dat', makeReadable('nested'));

    assert.ok(result.url.includes('nested/dir/file.dat'));
    const written = fs.readFileSync(path.join(dir, 'nested', 'dir', 'file.dat'), 'utf8');
    assert.strictEqual(written, 'nested');
  } finally {
    cleanupDir(dir);
  }
}

async function testPutFileCopiesLocalFile() {
  const dir = makeTempDir();
  const srcPath = path.join(dir, 'source.txt');
  fs.writeFileSync(srcPath, 'original content');

  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    const result = await storage.putFile('destination.txt', srcPath);

    assert.ok(result.url.includes('destination.txt'));
    assert.strictEqual(result.size, Buffer.byteLength('original content'));

    const copied = fs.readFileSync(path.join(dir, 'destination.txt'), 'utf8');
    assert.strictEqual(copied, 'original content');
  } finally {
    cleanupDir(dir);
  }
}

async function testPutFileSamePathNoCopy() {
  const dir = makeTempDir();
  const filePath = path.join(dir, 'same.txt');
  fs.writeFileSync(filePath, 'no copy needed');

  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    // putFile with dst == src should not copy (line 44: path.resolve(dst) !== path.resolve(localPath))
    const result = await storage.putFile('same.txt', filePath);

    assert.strictEqual(result.size, Buffer.byteLength('no copy needed'));
    // File should still exist and unchanged.
    const content = fs.readFileSync(filePath, 'utf8');
    assert.strictEqual(content, 'no copy needed');
  } finally {
    cleanupDir(dir);
  }
}

async function testGetReadStreamReturnsReadable() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    await storage.putStream('read-test.txt', makeReadable('read me'));

    const readable = storage.getReadStream('read-test.txt');
    const content = await streamToString(readable);
    assert.strictEqual(content, 'read me');
  } finally {
    cleanupDir(dir);
  }
}

async function testDeleteRemovesFile() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    await storage.putStream('delete-me.txt', makeReadable('temporary'));

    const before = fs.existsSync(path.join(dir, 'delete-me.txt'));
    assert.strictEqual(before, true);

    await storage.delete('delete-me.txt');

    const after = fs.existsSync(path.join(dir, 'delete-me.txt'));
    assert.strictEqual(after, false);
  } finally {
    cleanupDir(dir);
  }
}

async function testDeleteNonexistentNoError() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    // delete() should not throw when file doesn't exist (line 56: try/catch swallows).
    await storage.delete('does-not-exist.txt');
    assert.ok(true, 'delete non-existent should not throw');
  } finally {
    cleanupDir(dir);
  }
}

async function testListReturnsFiles() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    await storage.putStream('file-a.txt', makeReadable('a'));
    await storage.putStream('file-b.txt', makeReadable('b'));

    const items = [];
    for await (const item of storage.list('')) {
      items.push(item);
    }

    assert.strictEqual(items.length, 2);
    assert.ok(items.some(i => i.key === 'file-a.txt'));
    assert.ok(items.some(i => i.key === 'file-b.txt'));
    assert.ok(items.every(i => i.size > 0));
    assert.ok(items.every(i => i.mtime instanceof Date));
  } finally {
    cleanupDir(dir);
  }
}

async function testListRecursive() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    await storage.putStream('top.txt', makeReadable('top'));
    await storage.putStream('sub/middle.txt', makeReadable('mid'));
    await storage.putStream('sub/deep/bottom.txt', makeReadable('bot'));

    const items = [];
    for await (const item of storage.list('')) {
      items.push(item);
    }

    assert.strictEqual(items.length, 3);
    assert.ok(items.some(i => i.key === 'top.txt'));
    assert.ok(items.some(i => i.key.includes('sub') && i.key.includes('middle.txt')));
    assert.ok(items.some(i => i.key.includes('sub') && i.key.includes('deep') && i.key.includes('bottom.txt')));
  } finally {
    cleanupDir(dir);
  }
}

async function testListWithPrefixFiltersResults() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    await storage.putStream('prefix-a/file1.txt', makeReadable('1'));
    await storage.putStream('prefix-a/file2.txt', makeReadable('2'));
    await storage.putStream('prefix-b/file3.txt', makeReadable('3'));

    const items = [];
    for await (const item of storage.list('prefix-a')) {
      items.push(item);
    }

    assert.strictEqual(items.length, 2);
    assert.ok(items.every(i => i.key.includes('prefix-a')));
  } finally {
    cleanupDir(dir);
  }
}

async function testListEmptyDirectory() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    // list() on empty dir should yield nothing (line 62: try/catch returns early).
    const items = [];
    for await (const item of storage.list('')) {
      items.push(item);
    }
    assert.strictEqual(items.length, 0);
  } finally {
    cleanupDir(dir);
  }
}

async function testDeletePrefixRemovesOnlyThatRecording() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    for (const k of ['chan/rec-1/a.mp4', 'chan/rec-1/sub/b.json', 'chan/rec-10/a.mp4', 'chan/rec-2/a.mp4']) {
      fs.mkdirSync(path.dirname(path.join(dir, k)), { recursive: true });
      fs.writeFileSync(path.join(dir, k), 'x');
    }
    const r = await storage.deletePrefix('chan/rec-1', { recordingId: 'rec-1' });
    assert.strictEqual(r.deleted, 2);
    assert.ok(!fs.existsSync(path.join(dir, 'chan/rec-1')), 'recording dir removed');
    assert.ok(fs.existsSync(path.join(dir, 'chan/rec-10/a.mp4')), 'a sibling sharing the id as a prefix is kept');
    assert.ok(fs.existsSync(path.join(dir, 'chan/rec-2/a.mp4')), 'other recordings kept');
  } finally {
    cleanupDir(dir);
  }
}

async function testDeletePrefixRefusesWidePrefixes() {
  const dir = makeTempDir();
  try {
    const storage = createBackend({ destination: 'local', outputDir: dir });
    fs.mkdirSync(path.join(dir, 'chan/rec-1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'chan/rec-1/a.mp4'), 'x');
    const bad = [
      ['', 'rec-1'],                 // whole store
      ['/', 'rec-1'],
      ['rec-1', 'rec-1'],            // a bare id is a top-level dir, not chan/id
      ['chan', 'rec-1'],             // whole channel
      ['chan/rec-1', ''],            // no id to anchor on
      ['chan/rec-1', 'other'],       // does not end at the id
      ['chan/..', '..'],
      ['chan/./rec-1', 'rec-1'],
      ['../outside/rec-1', 'rec-1'],
    ];
    for (const [prefix, recordingId] of bad) {
      await assert.rejects(storage.deletePrefix(prefix, { recordingId }), undefined,
        `prefix ${JSON.stringify(prefix)} / id ${JSON.stringify(recordingId)} must be refused`);
    }
    assert.ok(fs.existsSync(path.join(dir, 'chan/rec-1/a.mp4')), 'nothing deleted');
  } finally {
    cleanupDir(dir);
  }
}

// ── Main ────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== LocalBackend storage operations (hub#618) ===');
  const results = [];
  results.push(await runTest('putStream: writes file to storage', testPutStreamWritesFile));
  results.push(await runTest('putStream: handles nested paths', testPutStreamNestedPath));
  results.push(await runTest('putFile: copies local file to storage', testPutFileCopiesLocalFile));
  results.push(await runTest('putFile: same path no-copy optimization', testPutFileSamePathNoCopy));
  results.push(await runTest('getReadStream: returns readable stream', testGetReadStreamReturnsReadable));
  results.push(await runTest('delete: removes file from storage', testDeleteRemovesFile));
  results.push(await runTest('delete: non-existent file does not throw', testDeleteNonexistentNoError));
  results.push(await runTest('list: returns all files with size + mtime', testListReturnsFiles));
  results.push(await runTest('list: recursive directory traversal', testListRecursive));
  results.push(await runTest('list: prefix filters results', testListWithPrefixFiltersResults));
  results.push(await runTest('list: empty directory yields nothing', testListEmptyDirectory));
  results.push(await runTest('deletePrefix: removes one recording only', testDeletePrefixRemovesOnlyThatRecording));
  results.push(await runTest('deletePrefix: refuses prefixes wider than a recording', testDeletePrefixRefusesWidePrefixes));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
