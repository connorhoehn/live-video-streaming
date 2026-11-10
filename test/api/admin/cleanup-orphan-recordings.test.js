'use strict';
/**
 * pruneOrphanRecordings (src/api/admin/cleanup.js): a recording whose media
 * is in storage is not an orphan just because this pod's disk has no
 * `recording_N.mp4` for it.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pruneOrphanRecordings } = require('../../../src/api/admin/cleanup');

function makeDeps(arn, records) {
  let list = records.map((r) => JSON.stringify(r));
  const client = {
    keys: async () => [`recordings:${arn}`],
    lRange: async () => list.slice(),
    del: async () => { list = []; },
    rPush: async (_key, items) => { list.push(...items); },
  };
  return {
    deps: { nodeId: 'pod-a', config: { nodeId: 'pod-a' }, recordingManager: {}, channelStore: { redis: { connected: true, client } } },
    remaining: () => list.map((raw) => JSON.parse(raw).recordingId),
  };
}

test('keeps stored recordings whose local files are gone and removes true orphans', async () => {
  const arn = 'arn:lvs:channel:cleanup';
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-orphans-'));
  fs.writeFileSync(path.join(localDir, 'recording_1.mp4'), 'x');
  const previousNodeId = process.env.NODE_ID;
  process.env.NODE_ID = 'pod-a';
  try {
    const { deps, remaining } = makeDeps(arn, [
      { recordingId: 'local-present', nodeId: 'pod-a', path: localDir },
      { recordingId: 'released-single-file', nodeId: 'pod-a', path: '/nonexistent/a',
        segments: [{ key: 'p/recording_1.mp4', url: 's3://bucket/p/recording_1.mp4', size: 10 }] },
      { recordingId: 'per-peer-legs', nodeId: 'pod-a', path: '/nonexistent/b',
        tracks: [{ key: 'p/peer_alice-001.mp4', url: 'https://bucket.example/p/peer_alice-001.mp4', size: 10 }] },
      { recordingId: 'upload-never-landed', nodeId: 'pod-a', path: '/nonexistent/c',
        segments: [{ key: 'p/recording_1.mp4', url: 's3://bucket/p/recording_1.mp4', uploadStatus: 'failed' }] },
      { recordingId: 'local-only-gone', nodeId: 'pod-a', path: '/nonexistent/d',
        segments: [{ key: 'recording_1.mp4', url: 'file:///nonexistent/d/recording_1.mp4' }] },
      { recordingId: 'other-pod', nodeId: 'pod-b', path: '/nonexistent/e' },
    ]);
    const result = await pruneOrphanRecordings(deps, { arns: [arn] });
    assert.deepStrictEqual(
      result.removed.map((r) => r.recordingId).sort(),
      ['local-only-gone', 'upload-never-landed'],
    );
    assert.deepStrictEqual(
      remaining().sort(),
      ['local-present', 'other-pod', 'per-peer-legs', 'released-single-file'],
    );
  } finally {
    if (previousNodeId === undefined) delete process.env.NODE_ID; else process.env.NODE_ID = previousNodeId;
    fs.rmSync(localDir, { recursive: true, force: true });
  }
});
