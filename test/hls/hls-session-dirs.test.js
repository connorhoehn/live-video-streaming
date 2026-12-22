'use strict';
/**
 * HLS files on disk: one directory per session, so a restarted stream never
 * serves the previous one's playlist, and nothing stays behind. Also: a
 * transport whose setup throws is closed, HLS_TIME_SEC reaches ffmpeg, and
 * the start/stop events are emitted.
 *
 * ffmpeg is a stand-in script. Run: node --test test/hls/hls-session-dirs.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HlsMuxer = require('../../src/hls/HlsMuxer');
const { playlist, segment } = require('../../src/api/channels/hls');

const ARN = 'arn:test:channel/hls-dirs';
const OLD = '#EXTM3U\n#EXTINF:2,\nseg_00000.ts\n#EXT-X-ENDLIST\n';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(20); }
  assert.fail(`timed out waiting for ${fn}`);
}

let tmp; let root; let muxer; let transports; let consumeFails; let savedEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hls-dirs-'));
  root = path.join(tmp, 'hls');
  fs.mkdirSync(path.join(tmp, 'bin'));
  fs.writeFileSync(path.join(tmp, 'bin', 'ffmpeg'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  process.env.PATH = `${path.join(tmp, 'bin')}:${process.env.PATH}`;
  for (const k of ['HLS_ABR_ENABLED', 'HLS_LOW_LATENCY', 'HLS_TIME_SEC', 'HLS_RETENTION_MS']) delete process.env[k];
  transports = [];
  consumeFails = false;
  muxer = new HlsMuxer({
    router: {
      rtpCapabilities: { codecs: [] },
      async createPlainTransport() {
        const t = {
          id: `t${transports.length}`, closed: false, async connect() {},
          async consume({ producerId }) {
            if (consumeFails) throw new Error('producer closed');
            return {
              id: `c-${producerId}`, kind: 'audio', closed: false, producerPaused: false,
              rtpParameters: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 100 }] },
              async resume() {}, requestKeyFrame() {}, close() { this.closed = true; },
            };
          },
          close() { this.closed = true; },
        };
        transports.push(t);
        return t;
      },
    },
    transportManager: { transports: new Map() },
    roomManager: { getRoom() { return null; } },
    meshPipeManager: { pipedProducers: new Map([['p-audio', { roomId: ARN, kind: 'audio' }]]) },
    outputDir: root,
  });
});
afterEach(async () => {
  muxer.stopTickLoop();
  await muxer.stopAll();
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function call(handler, params) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200, req: { headers: {} }, headers: {},
      setHeader() {}, status(c) { this.statusCode = c; return this; }, type() { return this; },
      send(body) { resolve({ status: this.statusCode, body }); }, json(body) { this.send(body); },
    };
    handler({ params: { arn: encodeURIComponent(ARN), ...params }, query: {}, headers: {} }, res);
  });
}
const deps = () => ({ hlsMuxer: muxer, channelStore: { async get() { return { arn: ARN }; } } });

describe('HLS session directories', () => {
  it('a restarted stream does not serve the previous playlist', async () => {
    const first = await muxer.ensureChannel(ARN);
    fs.writeFileSync(path.join(first, 'playlist.m3u8'), OLD);
    await muxer.stop(ARN);

    const pending = call(playlist(deps()), {});
    await until(() => muxer.isRunning(ARN));
    const second = muxer.channelDir(ARN);
    assert.notEqual(second, first);
    fs.writeFileSync(path.join(first, 'playlist.m3u8'), OLD); // old ffmpeg's late trailer
    fs.writeFileSync(path.join(second, 'playlist.m3u8'), '#EXTM3U\nnew\n');
    assert.deepEqual(await pending, { status: 200, body: '#EXTM3U\nnew\n' });
  });

  it('files stay for the retention time after a stop, then go, channel directory included', async () => {
    muxer.retentionMs = 200;
    const dir = await muxer.ensureChannel(ARN);
    fs.writeFileSync(path.join(dir, 'seg_00001.ts'), 'x');
    await muxer.stop(ARN);
    assert.equal(muxer.channelDir(ARN), dir, 'still served');
    assert.ok(fs.existsSync(path.join(dir, 'seg_00001.ts')));
    await until(() => !fs.existsSync(path.dirname(dir)));
    assert.equal((await call(segment(deps()), { segment: 'seg_00001.ts' })).status, 404);
    assert.ok(fs.existsSync(root));
  });

  it('a session started during the delay keeps its files', async () => {
    muxer.retentionMs = 200;
    const first = await muxer.ensureChannel(ARN);
    await muxer.stop(ARN);
    const second = await muxer.ensureChannel(ARN);
    fs.writeFileSync(path.join(second, 'playlist.m3u8'), '#EXTM3U\n');
    await until(() => !fs.existsSync(first));
    await sleep(50);
    assert.ok(fs.existsSync(path.join(second, 'playlist.m3u8')));
    assert.equal(muxer.channelDir(ARN), second);
  });

  it('shutdown deletes at once', async () => {
    const dir = await muxer.ensureChannel(ARN);
    await muxer.stopAll();
    assert.equal(fs.existsSync(dir), false);
  });

  it('the boot sweep removes only old session directories', async () => {
    const old = new Date(Date.now() - 3600_000);
    const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
    const crashed = mk('arn_a', 's-abc123-00112233');
    const fresh = mk('arn_b', 's-abc123-44556677');
    const foreign = mk('arn_c', 'something-else');
    for (const d of [crashed, foreign]) fs.utimesSync(d, old, old);
    assert.equal(await muxer.sweepStaleDirs(), 1);
    assert.equal(fs.existsSync(path.dirname(crashed)), false);
    assert.ok(fs.existsSync(fresh));
    assert.ok(fs.existsSync(foreign));
  });

  it('never leaves or deletes outside the HLS root', async () => {
    for (const arn of ['..', '.', '', '../../x', 'a/../../b']) {
      const rel = path.relative(root, muxer.channelDir(arn));
      assert.ok(rel && rel !== '..' && !rel.includes(path.sep), `${arn} -> ${rel}`);
    }
    const outside = path.join(tmp, 'x', 's-abc123-00112233');
    fs.mkdirSync(outside, { recursive: true });
    for (const d of [outside, root, path.join(root, 'chan'), path.join(root, '..', 's-abc123-00112233')]) {
      assert.equal(muxer._isSessionDir(d), false);
      await muxer._removeSessionDir(ARN, d);
    }
    assert.ok(fs.existsSync(outside));
  });
});

describe('HLS session setup', () => {
  it('closes the transport and drops the directory when consume throws', async () => {
    consumeFails = true;
    await assert.rejects(muxer.ensureChannel(ARN), /producer closed/);
    assert.deepEqual(transports.map((t) => t.closed), [true]);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  it('emits hlsStarted and hlsStopped with the channel', async () => {
    const seen = [];
    muxer.on('hlsStarted', (d) => seen.push(['started', d]));
    muxer.on('hlsStopped', (d) => { seen.push(['stopped', d]); throw new Error('listener bug'); });
    await muxer.ensureChannel(ARN);
    await muxer.stop(ARN);
    assert.deepEqual(seen, [['started', { channelArn: ARN }], ['stopped', { channelArn: ARN }]]);
  });

  for (const [env, time, gop] of [[{}, '2', '60'], [{ HLS_TIME_SEC: '6' }, '6', '180'],
    [{ HLS_LOW_LATENCY: 'true' }, '1', '30'], [{ HLS_TIME_SEC: 'junk' }, '2', '60']]) {
    it(`segment duration with ${JSON.stringify(env)} is ${time} s`, async () => {
      Object.assign(process.env, env);
      const argsFile = path.join(tmp, 'args');
      fs.writeFileSync(path.join(tmp, 'bin', 'ffmpeg'),
        `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}.tmp'; mv '${argsFile}.tmp' '${argsFile}'\nexec sleep 30\n`, { mode: 0o755 });
      await muxer.ensureChannel(ARN);
      await until(() => fs.existsSync(argsFile), 15000);
      const args = fs.readFileSync(argsFile, 'utf8').split('\n');
      assert.equal(args[args.indexOf('-hls_time') + 1], time);
      assert.equal(args[args.indexOf('-g') + 1], gop);
    });
  }

  it('every ABR rendition uses the same duration', () => {
    const args = HlsMuxer._internal.buildAbrOutputs({ ladder: muxer.ladder, dir: '/d', hasVideo: true, hasAudio: true, segmentSec: 4 });
    const after = (flag) => args.filter((_, i) => args[i - 1] === flag);
    assert.deepEqual(after('-hls_time'), ['4', '4', '4', '4']);
    assert.deepEqual(after('-g'), ['120', '120', '120']);
  });
});
