'use strict';

/**
 * The scratch stage that readers fetch stored recording media into when the
 * local copy is gone (src/recording/storedMediaStage.js).
 *
 * Pinned here:
 *   - concurrent readers of the same object share one download and one
 *     file, and the file stays until the last of them releases it;
 *   - the stage is bounded: an object that would not fit the byte budget is
 *     refused before anything is written, a stream that grows past it is
 *     aborted, and neither leaves a partial file;
 *   - a failed download leaves nothing behind and the next reader retries;
 *   - scratch left by a process that is no longer running is removed when
 *     a stage is created; the running process's scratch is not;
 *   - the per-recording pin registry that local-media release consults.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const {
  StoredMediaStage,
  pinRecording,
  isRecordingPinned,
} = require('../../src/recording/storedMediaStage');

function tmpRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lvs-stage-test-${tag}-`));
}

// Object storage stand-in: key -> Buffer. Each read yields the object in
// small chunks on later ticks, so concurrent readers overlap.
function memoryStorage(objects, { failFirst = 0 } = {}) {
  const reads = [];
  let failures = failFirst;
  return {
    bucket: 'rec-bucket',
    reads,
    async getReadStream(key) {
      reads.push(key);
      if (!objects.has(key)) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      const buf = objects.get(key);
      if (failures > 0) {
        failures -= 1;
        let sent = false;
        return new Readable({
          read() {
            if (!sent) { sent = true; this.push(buf.subarray(0, 10)); return; }
            setImmediate(() => this.destroy(new Error('connection reset')));
          },
        });
      }
      const chunks = [];
      for (let i = 0; i < buf.length; i += 1024) chunks.push(buf.subarray(i, i + 1024));
      return Readable.from((async function* gen() {
        for (const c of chunks) { await new Promise((r) => setImmediate(r)); yield c; }
      })());
    },
  };
}

const listStage = (root) => {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(path.relative(root, p));
    }
  };
  walk(root);
  return out;
};

describe('stored media stage — one copy per object', () => {
  it('concurrent readers share one download; the file is deleted only after the last release', async () => {
    const root = tmpRoot('share');
    try {
      const body = Buffer.alloc(8192, 0x5a);
      const storage = memoryStorage(new Map([['ch/rec-1/peer_leg-001.mp4', body]]));
      const stage = new StoredMediaStage({ root });
      const [a, b, c] = await Promise.all([1, 2, 3].map(() =>
        stage.acquire({ backend: storage, key: 'ch/rec-1/peer_leg-001.mp4', size: body.length })));
      assert.deepStrictEqual(storage.reads, ['ch/rec-1/peer_leg-001.mp4'], 'downloaded once');
      assert.strictEqual(a.path, b.path);
      assert.strictEqual(b.path, c.path);
      assert.ok(fs.readFileSync(a.path).equals(body));
      assert.strictEqual(path.basename(a.path), 'peer_leg-001.mp4', 'keeps the object name (ffmpeg sniffs by extension)');
      assert.strictEqual(stage.bytesInUse(), body.length);

      a.release();
      a.release(); // idempotent: one holder cannot release another's share
      b.release();
      assert.ok(fs.existsSync(c.path), 'still in use by the third reader');
      c.release();
      assert.ok(!fs.existsSync(c.path), 'deleted after the last release');
      assert.strictEqual(stage.bytesInUse(), 0);
      assert.strictEqual(stage.size(), 0);
      assert.deepStrictEqual(fs.readdirSync(root), [], 'the process directory goes when empty');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('a reader after the last release downloads again', async () => {
    const root = tmpRoot('again');
    try {
      const storage = memoryStorage(new Map([['k/a.mp4', Buffer.alloc(100, 1)]]));
      const stage = new StoredMediaStage({ root });
      (await stage.acquire({ backend: storage, key: 'k/a.mp4' })).release();
      (await stage.acquire({ backend: storage, key: 'k/a.mp4' })).release();
      assert.strictEqual(storage.reads.length, 2);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('the same key in two buckets is two objects', async () => {
    const root = tmpRoot('buckets');
    try {
      const a = memoryStorage(new Map([['k/x.mp4', Buffer.alloc(10, 1)]]));
      const b = { ...memoryStorage(new Map([['k/x.mp4', Buffer.alloc(10, 2)]])), bucket: 'other-bucket' };
      const stage = new StoredMediaStage({ root });
      const ha = await stage.acquire({ backend: a, key: 'k/x.mp4' });
      const hb = await stage.acquire({ backend: b, key: 'k/x.mp4' });
      assert.notStrictEqual(ha.path, hb.path);
      assert.strictEqual(fs.readFileSync(ha.path)[0], 1);
      assert.strictEqual(fs.readFileSync(hb.path)[0], 2);
      ha.release(); hb.release();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('stored media stage — bounded', () => {
  it('refuses an object larger than the budget before reading it', async () => {
    const root = tmpRoot('budget');
    try {
      const storage = memoryStorage(new Map([['k/big.mp4', Buffer.alloc(5000)]]));
      const stage = new StoredMediaStage({ root, maxBytes: 4096 });
      await assert.rejects(stage.acquire({ backend: storage, key: 'k/big.mp4', size: 5000 }),
        (err) => err.code === 'STAGE_FULL');
      assert.deepStrictEqual(storage.reads, [], 'nothing fetched');
      assert.strictEqual(stage.bytesInUse(), 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('counts held copies against the budget', async () => {
    const root = tmpRoot('held');
    try {
      const storage = memoryStorage(new Map([['k/a.mp4', Buffer.alloc(3000)], ['k/b.mp4', Buffer.alloc(3000)]]));
      const stage = new StoredMediaStage({ root, maxBytes: 4096 });
      const a = await stage.acquire({ backend: storage, key: 'k/a.mp4', size: 3000 });
      await assert.rejects(stage.acquire({ backend: storage, key: 'k/b.mp4', size: 3000 }),
        (err) => err.code === 'STAGE_FULL');
      a.release();
      const b = await stage.acquire({ backend: storage, key: 'k/b.mp4', size: 3000 });
      b.release();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('aborts a download that grows past the budget and leaves no partial file', async () => {
    const root = tmpRoot('grow');
    try {
      // The record says 100 bytes; storage sends 9000.
      const storage = memoryStorage(new Map([['k/liar.mp4', Buffer.alloc(9000)]]));
      const stage = new StoredMediaStage({ root, maxBytes: 4096 });
      await assert.rejects(stage.acquire({ backend: storage, key: 'k/liar.mp4', size: 100 }),
        (err) => err.code === 'STAGE_FULL');
      assert.deepStrictEqual(listStage(root), []);
      assert.strictEqual(stage.bytesInUse(), 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('stored media stage — failures and restarts', () => {
  it('a failed download leaves nothing behind, every waiter sees the error, and the next reader retries', async () => {
    const root = tmpRoot('fail');
    try {
      const storage = memoryStorage(new Map([['k/a.mp4', Buffer.alloc(4096, 3)]]), { failFirst: 1 });
      const stage = new StoredMediaStage({ root });
      const results = await Promise.allSettled([
        stage.acquire({ backend: storage, key: 'k/a.mp4', size: 4096 }),
        stage.acquire({ backend: storage, key: 'k/a.mp4', size: 4096 }),
      ]);
      assert.deepStrictEqual(results.map((r) => r.status), ['rejected', 'rejected']);
      assert.deepStrictEqual(listStage(root), [], 'partial file removed');
      assert.strictEqual(stage.bytesInUse(), 0);
      const h = await stage.acquire({ backend: storage, key: 'k/a.mp4', size: 4096 });
      assert.strictEqual(fs.statSync(h.path).size, 4096);
      h.release();
      assert.strictEqual(storage.reads.length, 2);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('a missing object rejects without leaving a directory', async () => {
    const root = tmpRoot('missing');
    try {
      const stage = new StoredMediaStage({ root });
      await assert.rejects(stage.acquire({ backend: memoryStorage(new Map()), key: 'k/none.mp4' }), /NoSuchKey/);
      assert.deepStrictEqual(fs.readdirSync(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('removes scratch of processes that are gone, and keeps that of running ones', async () => {
    const root = tmpRoot('sweep');
    try {
      // A pid that is not running: spawn a process and wait for it to exit.
      const { spawnSync } = require('child_process');
      const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
      const deadPid = Number(dead.stdout);
      const goneDir = path.join(root, `lvs-stage-${deadPid}-1700000000000-abc123`);
      fs.mkdirSync(path.join(goneDir, 'x'), { recursive: true });
      fs.writeFileSync(path.join(goneDir, 'x', 'peer_leg-001.mp4'), 'stale');
      // This process, an earlier start time: a previous container whose pid was reused.
      const reusedDir = path.join(root, `lvs-stage-${process.pid}-1-abc123`);
      fs.mkdirSync(reusedDir);
      // A live process (the parent of this one).
      const liveDir = path.join(root, `lvs-stage-${process.ppid}-1700000000000-abc123`);
      fs.mkdirSync(liveDir);
      const other = path.join(root, 'not-ours');
      fs.mkdirSync(other);

      const first = new StoredMediaStage({ root });
      // A second stage in the same process must not remove the first one's work.
      const work = await first.workDir('clip');
      fs.writeFileSync(path.join(work.path, 'clip.mp4'), 'x');
      new StoredMediaStage({ root }); // eslint-disable-line no-new

      const left = fs.readdirSync(root).sort();
      assert.ok(!left.includes(path.basename(goneDir)), 'dead process scratch removed');
      assert.ok(!left.includes(path.basename(reusedDir)), 'earlier start of this pid removed');
      assert.ok(left.includes(path.basename(liveDir)), 'running process scratch kept');
      assert.ok(left.includes('not-ours'), 'unrelated directories untouched');
      assert.ok(fs.existsSync(path.join(work.path, 'clip.mp4')), 'this process\'s scratch kept');
      await work.release();
      assert.ok(!fs.existsSync(work.path));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('local media pins', () => {
  it('a recording is pinned until every reader unpins', () => {
    const u1 = pinRecording('rec-pin');
    const u2 = pinRecording('rec-pin');
    assert.strictEqual(isRecordingPinned('rec-pin'), true);
    u1();
    u1();
    assert.strictEqual(isRecordingPinned('rec-pin'), true, 'one reader still holds it');
    u2();
    assert.strictEqual(isRecordingPinned('rec-pin'), false);
  });
});
