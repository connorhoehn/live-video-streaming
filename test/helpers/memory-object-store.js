'use strict';

// In-memory stand-in for the S3 storage backend (src/storage S3Backend):
// keys are relative to the backend and get the backend's own prefix
// prepended, deletePrefix uses the same recording-directory guard and the
// same `<prefix>/` match. Bodies are read from the local file at put time,
// so a test can check the uploader's local file still existed then.
//
// Test knobs: `failNext` (the next N puts throw), `hold()` (puts wait until
// the returned release() is called), `puts` (every key put, in order).

const fs = require('fs');
const { recordingPrefix } = require('../../src/storage');

function memoryObjectStore({ prefix = '' } = {}) {
  const objects = new Map();
  const full = (key) => {
    const k = String(key).replace(/^\/+|\/+$/g, '');
    return prefix ? `${prefix}/${k}` : k;
  };
  let gate = null;
  const store = {
    objects,
    puts: [],
    failNext: 0,
    hold() {
      let release;
      gate = new Promise((r) => { release = r; });
      return () => { gate = null; release(); };
    },
    async putFile(key, localPath) {
      store.puts.push(key);
      const body = fs.readFileSync(localPath);
      if (gate) await gate;
      if (store.failNext > 0) {
        store.failNext -= 1;
        throw new Error('simulated PutObject failure');
      }
      objects.set(full(key), body);
      return { url: `s3://memory-bucket/${full(key)}`, size: body.length };
    },
    async delete(key) {
      objects.delete(full(key));
    },
    async deletePrefix(p, { recordingId } = {}) {
      const match = `${full(recordingPrefix(p, recordingId))}/`;
      let deleted = 0;
      for (const k of [...objects.keys()]) {
        if (k.startsWith(match)) { objects.delete(k); deleted += 1; }
      }
      return { deleted };
    },
    async presignGet(key) {
      return `https://memory-bucket.example/${full(key)}?signed=1`;
    },
  };
  return store;
}

module.exports = { memoryObjectStore };
