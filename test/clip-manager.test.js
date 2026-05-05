const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const ClipManager = require('../src/clips/ClipManager');
const fs = require('fs');
const path = require('path');

// Test utilities
function makeMockChannelStore(channels = {}) {
  return {
    get: async (arn) => channels[arn] || null,
  };
}

function makeMockHlsMuxer(channelDirs = {}) {
  return {
    channelDir: (arn) => channelDirs[arn] || '/nonexistent',
  };
}

function makeMockRecordingManager(recordings = {}) {
  return {
    listRecordings: async (arn) => recordings[arn] || [],
  };
}

function makeMockStorage() {
  const uploads = {};
  const deletes = new Set();
  return {
    upload: async (key, localPath) => {
      uploads[key] = localPath;
    },
    delete: async (key) => {
      deletes.add(key);
    },
    getDownloadUrl: async (key) => `https://example.com/${key}?signed=true`,
    _uploads: uploads,
    _deletes: deletes,
  };
}

function makeMockRedis() {
  const hashes = {};
  const sets = {};
  return {
    hSet: async (key, obj) => {
      hashes[key] = { ...(hashes[key] || {}), ...obj };
    },
    hGetAll: async (key) => hashes[key] || {},
    sAdd: async (key, member) => {
      if (!sets[key]) sets[key] = new Set();
      sets[key].add(member);
    },
    sMembers: async (key) => (sets[key] ? Array.from(sets[key]) : []),
    sRem: async (key, member) => {
      if (sets[key]) sets[key].delete(member);
    },
    del: async (key) => {
      delete hashes[key];
    },
    _hashes: hashes,
    _sets: sets,
  };
}

function createTempSegments(dir, count = 3, baseTime = Date.now()) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const paths = [];
  for (let i = 0; i < count; i++) {
    const segPath = path.join(dir, `seg_${i}.ts`);
    fs.writeFileSync(segPath, `segment ${i}`);
    const mtime = new Date(baseTime + i * 2000);
    fs.utimesSync(segPath, mtime, mtime);
    paths.push(segPath);
  }
  return paths;
}

function cleanupDir(dir) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('🧪 ClipManager Tests', () => {
  const tempDir = path.join(__dirname, '../tmp/test-clips');

  beforeEach(() => {
    cleanupDir(tempDir);
  });

  afterEach(() => {
    cleanupDir(tempDir);
  });

  it('createClip rejects invalid startTime', async () => {
    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    await assert.rejects(
      () =>
        clipManager.createClip({
          arn: 'arn:test:channel:123',
          startTime: 'not-a-date',
          endTime: new Date().toISOString(),
        }),
      (err) => err.code === 'INVALID_TIME'
    );
  });

  it('createClip rejects endTime before startTime', async () => {
    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    const now = Date.now();
    await assert.rejects(
      () =>
        clipManager.createClip({
          arn: 'arn:test:channel:123',
          startTime: new Date(now + 10000).toISOString(),
          endTime: new Date(now).toISOString(),
        }),
      (err) => err.code === 'INVALID_RANGE'
    );
  });

  it('createClip rejects duration > 60s', async () => {
    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    const now = Date.now();
    await assert.rejects(
      () =>
        clipManager.createClip({
          arn: 'arn:test:channel:123',
          startTime: new Date(now).toISOString(),
          endTime: new Date(now + 61000).toISOString(),
        }),
      (err) => err.code === 'DURATION_TOO_LONG'
    );
  });

  it('createClip rejects missing channel', async () => {
    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore({}),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    const now = Date.now();
    await assert.rejects(
      () =>
        clipManager.createClip({
          arn: 'arn:test:channel:nonexistent',
          startTime: new Date(now).toISOString(),
          endTime: new Date(now + 5000).toISOString(),
        }),
      (err) => err.code === 'CHANNEL_NOT_FOUND'
    );
  });

  it('createClip rejects when no segments found', async () => {
    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore({ 'arn:test:channel:123': { arn: 'arn:test:channel:123' } }),
      hlsMuxer: makeMockHlsMuxer({}),
      recordingManager: makeMockRecordingManager({}),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    const now = Date.now();
    await assert.rejects(
      () =>
        clipManager.createClip({
          arn: 'arn:test:channel:123',
          startTime: new Date(now - 10000).toISOString(),
          endTime: new Date(now - 5000).toISOString(),
        }),
      (err) => err.code === 'NO_SEGMENTS'
    );
  });

  it('_findLiveSegments finds matching segments', async () => {
    const arn = 'arn:test:channel:123';
    const channelDir = path.join(tempDir, 'channels', arn);
    const now = Date.now();

    createTempSegments(channelDir, 5, now - 10000);

    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore({ [arn]: { arn } }),
      hlsMuxer: makeMockHlsMuxer({ [arn]: channelDir }),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    const start = new Date(now - 8000);
    const end = new Date(now - 3000);
    const segments = await clipManager._findLiveSegments(arn, start, end);

    assert.ok(segments.length > 0);
    assert.ok(segments[0].path.includes('.ts'));
    assert.ok(segments[0].startTime instanceof Date);
    assert.ok(segments[0].endTime instanceof Date);
  });

  it('_findRecordedSegments finds matching recordings', async () => {
    const arn = 'arn:test:channel:456';
    const now = Date.now();
    const recDir = path.join(tempDir, 'recordings');
    if (!fs.existsSync(recDir)) {
      fs.mkdirSync(recDir, { recursive: true });
    }
    const recPath = path.join(recDir, 'recording.mp4');
    fs.writeFileSync(recPath, 'fake-recording');

    try {
      const clipManager = new ClipManager({
        channelStore: makeMockChannelStore({ [arn]: { arn } }),
        recordingManager: makeMockRecordingManager({
          [arn]: [
            {
              arn,
              startedAt: new Date(now - 60000).toISOString(),
              endedAt: new Date(now - 10000).toISOString(),
              path: recPath,
            },
          ],
        }),
        storage: makeMockStorage(),
        redis: makeMockRedis(),
        tempDir,
      });

      const start = new Date(now - 50000);
      const end = new Date(now - 45000);
      const segments = await clipManager._findRecordedSegments(arn, start, end);

      assert.strictEqual(segments.length, 1);
      assert.strictEqual(segments[0].path, recPath);
      assert.ok(segments[0].startTime instanceof Date);
      assert.ok(segments[0].endTime instanceof Date);
    } finally {
      if (fs.existsSync(recPath)) {
        fs.unlinkSync(recPath);
      }
    }
  });

  it('_findLiveSegments returns empty for nonexistent channel', async () => {
    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      hlsMuxer: makeMockHlsMuxer({}),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    const now = Date.now();
    const segments = await clipManager._findLiveSegments('arn:nonexistent', new Date(now), new Date(now + 5000));
    assert.strictEqual(segments.length, 0);
  });

  it('listClips returns clips sorted by createdAt desc', async () => {
    const arn = 'arn:test:channel:list';
    const redis = makeMockRedis();

    await redis.hSet(`clips:${arn}:clip1`, {
      id: 'clip1',
      arn,
      createdAt: new Date(Date.now() - 10000).toISOString(),
    });
    await redis.sAdd(`clips-index:${arn}`, 'clip1');

    await redis.hSet(`clips:${arn}:clip2`, {
      id: 'clip2',
      arn,
      createdAt: new Date(Date.now() - 5000).toISOString(),
    });
    await redis.sAdd(`clips-index:${arn}`, 'clip2');

    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage: makeMockStorage(),
      redis,
      tempDir,
    });

    const clips = await clipManager.listClips(arn);
    assert.strictEqual(clips.length, 2);
    assert.strictEqual(clips[0].id, 'clip2'); // newer first
    assert.strictEqual(clips[1].id, 'clip1');
  });

  it('listClips returns empty array for channel with no clips', async () => {
    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    const clips = await clipManager.listClips('arn:test:channel:empty');
    assert.strictEqual(clips.length, 0);
  });

  it('getClip returns clip with download URL', async () => {
    const arn = 'arn:test:channel:get';
    const clipId = 'clip_abc';
    const redis = makeMockRedis();
    const storage = makeMockStorage();

    await redis.hSet(`clips:${arn}:${clipId}`, {
      id: clipId,
      arn,
      storageKey: `clips/${arn}/${clipId}.mp4`,
      createdAt: new Date().toISOString(),
    });

    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage,
      redis,
      tempDir,
    });

    const clip = await clipManager.getClip(arn, clipId);
    assert.strictEqual(clip.id, clipId);
    assert.ok(clip.downloadUrl.includes('signed=true'));
  });

  it('getClip returns local download URL when storage has no getDownloadUrl', async () => {
    const arn = 'arn:test:channel:local';
    const clipId = 'clip_local';
    const redis = makeMockRedis();
    const storage = { upload: async () => {}, delete: async () => {} }; // no getDownloadUrl

    await redis.hSet(`clips:${arn}:${clipId}`, {
      id: clipId,
      arn,
      storageKey: `clips/${arn}/${clipId}.mp4`,
    });

    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage,
      redis,
      tempDir,
    });

    const clip = await clipManager.getClip(arn, clipId);
    assert.ok(clip.downloadUrl.startsWith('/api/channels/'));
  });

  it('getClip returns null for nonexistent clip', async () => {
    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    const clip = await clipManager.getClip('arn:test:channel:missing', 'clip_missing');
    assert.strictEqual(clip, null);
  });

  it('deleteClip removes from storage and Redis', async () => {
    const arn = 'arn:test:channel:delete';
    const clipId = 'clip_delete';
    const redis = makeMockRedis();
    const storage = makeMockStorage();

    await redis.hSet(`clips:${arn}:${clipId}`, {
      id: clipId,
      arn,
      storageKey: `clips/${arn}/${clipId}.mp4`,
    });
    await redis.sAdd(`clips-index:${arn}`, clipId);

    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage,
      redis,
      tempDir,
    });

    const deleted = await clipManager.deleteClip(arn, clipId);
    assert.strictEqual(deleted, true);

    // Verify storage delete called
    assert.ok(storage._deletes.has(`clips/${arn}/${clipId}.mp4`));

    // Verify Redis cleanup
    const clipData = await redis.hGetAll(`clips:${arn}:${clipId}`);
    assert.strictEqual(Object.keys(clipData).length, 0);

    const clipIds = await redis.sMembers(`clips-index:${arn}`);
    assert.ok(!clipIds.includes(clipId));
  });

  it('deleteClip returns false for nonexistent clip', async () => {
    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage: makeMockStorage(),
      redis: makeMockRedis(),
      tempDir,
    });

    const deleted = await clipManager.deleteClip('arn:test:channel:none', 'clip_none');
    assert.strictEqual(deleted, false);
  });

  it('deleteClip continues even if storage delete fails', async () => {
    const arn = 'arn:test:channel:del-fail';
    const clipId = 'clip_del_fail';
    const redis = makeMockRedis();
    const storage = {
      delete: async () => {
        throw new Error('Storage error');
      },
    };

    await redis.hSet(`clips:${arn}:${clipId}`, {
      id: clipId,
      arn,
      storageKey: 'some-key',
    });
    await redis.sAdd(`clips-index:${arn}`, clipId);

    const clipManager = new ClipManager({
      channelStore: makeMockChannelStore(),
      storage,
      redis,
      tempDir,
    });

    const deleted = await clipManager.deleteClip(arn, clipId);
    assert.strictEqual(deleted, true);

    // Redis should still be cleaned up
    const clipData = await redis.hGetAll(`clips:${arn}:${clipId}`);
    assert.strictEqual(Object.keys(clipData).length, 0);
  });
});

console.log('🧪 ClipManager Tests\n');
