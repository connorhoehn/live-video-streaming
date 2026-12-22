/**
 * Timed metadata reaches the live HLS playlist as EXT-X-DATERANGE.
 *
 * Covers the queue → playlist half of IVS PutMetadata with real playlist
 * text: where the tag goes, that it is rendered once per playlist and on
 * every refresh while its segment is listed, that it ages out with the
 * sliding window, the IVS limits (1 KB payload, 5 requests/s per channel),
 * that the muxer asks ffmpeg for PROGRAM-DATE-TIME when a queue is wired,
 * and (when ffmpeg is on PATH) a playlist written by ffmpeg itself.
 *
 * Run: node --test test/hls/timed-metadata-playlist.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  TimedMetadataQueue,
  injectDateranges,
  playlistWindow,
  MAX_PAYLOAD_BYTES,
} = require('../../src/hls/TimedMetadata');
const HlsMuxer = require('../../src/hls/HlsMuxer');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/meta';
const T0 = Date.parse('2026-11-09T10:00:00.000Z');

// What ffmpeg's hls muxer writes with
// -hls_time 2 -hls_list_size 6 -hls_flags delete_segments+independent_segments+program_date_time
function tsPlaylist(firstSeq, count, firstStartMs) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    `#EXT-X-MEDIA-SEQUENCE:${firstSeq}`,
    '#EXT-X-INDEPENDENT-SEGMENTS',
  ];
  for (let i = 0; i < count; i++) {
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(firstStartMs + i * 2000).toISOString()}`);
    lines.push('#EXTINF:2.000000,');
    lines.push(`seg_${String(firstSeq + i).padStart(5, '0')}.ts`);
  }
  return lines.join('\n') + '\n';
}

function dateranges(text) {
  return text.split('\n').filter((l) => l.startsWith('#EXT-X-DATERANGE:'));
}

function attr(line, name) {
  const m = line.match(new RegExp(`${name}="([^"]*)"`));
  return m ? m[1] : null;
}

describe('timed metadata in the live playlist', () => {
  it('renders one DATERANGE after the header, before the first segment, with IVS-style attributes', () => {
    const q = new TimedMetadataQueue();
    const now = T0 + 11_000; // inside the 6th segment of a 0..12 s window
    q.enqueue(ARN, { payload: '{"poll":"Who wins?"}', id: 'poll-1' }, now);

    const out = injectDateranges(tsPlaylist(100, 6, T0), q.active(ARN, now));
    const tags = dateranges(out);
    assert.strictEqual(tags.length, 1);
    assert.strictEqual(attr(tags[0], 'ID'), 'poll-1');
    assert.strictEqual(attr(tags[0], 'START-DATE'), new Date(now).toISOString());
    assert.strictEqual(decodeURIComponent(attr(tags[0], 'X-COM-LIVE-VIDEO-PAYLOAD')), '{"poll":"Who wins?"}');

    const lines = out.split('\n');
    const at = lines.findIndex((l) => l.startsWith('#EXT-X-DATERANGE'));
    assert.strictEqual(lines[at - 1], '#EXT-X-INDEPENDENT-SEGMENTS', 'after the header tags');
    assert.ok(lines[at + 1].startsWith('#EXT-X-PROGRAM-DATE-TIME'), 'before the first segment');
    // Nothing else moved.
    assert.strictEqual(out.replace(tags[0] + '\n', ''), tsPlaylist(100, 6, T0));
  });

  it('is rendered on every refresh while listed, and ages out with its segment', () => {
    const q = new TimedMetadataQueue();
    const postedAt = T0 + 11_000;
    q.enqueue(ARN, { payload: 'score 1-0', id: 'goal-1' }, postedAt);

    // Window slides by one 2 s segment per refresh; the tag's segment
    // (starting at T0+10s) stays listed until the window starts after it.
    const seen = [];
    for (let k = 0; k < 8; k++) {
      const first = T0 + k * 2000;
      const now = first + 12_000;
      const out = injectDateranges(tsPlaylist(100 + k, 6, first), q.active(ARN, now));
      seen.push(dateranges(out).length);
      for (const t of dateranges(out)) {
        assert.strictEqual(attr(t, 'ID'), 'goal-1');
        assert.strictEqual(attr(t, 'START-DATE'), new Date(postedAt).toISOString(),
          'same ID must carry the same attributes on every refresh');
      }
    }
    // Windows start at T0, T0+2 … T0+10 (contain T0+11) then T0+12, T0+14.
    assert.deepStrictEqual(seen, [1, 1, 1, 1, 1, 1, 0, 0]);
  });

  it('renders each id once even if the same entry is passed twice', () => {
    const e = { id: 'dup', payload: 'x', startMs: T0 + 5000 };
    const out = injectDateranges(tsPlaylist(1, 6, T0), [e, { ...e }]);
    assert.strictEqual(dateranges(out).length, 1);
  });

  it('keeps an entry scheduled ahead of the live edge', () => {
    const e = { id: 'soon', payload: 'x', startMs: T0 + 20_000 };
    const out = injectDateranges(tsPlaylist(1, 6, T0), [e]);
    assert.strictEqual(dateranges(out).length, 1);
  });

  it('goes above EXT-X-MAP in an fMP4 / LL-HLS playlist', () => {
    const text = [
      '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:1', '#EXT-X-MEDIA-SEQUENCE:7',
      '#EXT-X-MAP:URI="init.mp4"',
      `#EXT-X-PROGRAM-DATE-TIME:${new Date(T0).toISOString()}`,
      '#EXT-X-PART:DURATION=0.200,URI="seg_00007.m4s"',
      '#EXTINF:1.000,', 'seg_00007.m4s', '',
    ].join('\n');
    const out = injectDateranges(text, [{ id: 'a', payload: 'p', startMs: T0 + 500 }]);
    const lines = out.split('\n');
    const at = lines.findIndex((l) => l.startsWith('#EXT-X-DATERANGE'));
    assert.strictEqual(lines[at + 1], '#EXT-X-MAP:URI="init.mp4"');
  });

  it('computes the playlist window from PROGRAM-DATE-TIME and EXTINF', () => {
    assert.deepStrictEqual(playlistWindow(tsPlaylist(1, 3, T0)), { startMs: T0, endMs: T0 + 6000 });
    assert.strictEqual(playlistWindow('#EXTM3U\n#EXTINF:2.0,\nseg.ts\n'), null);
  });
});

describe('PutMetadata limits on the queue', () => {
  it('accepts exactly 1 KB and rejects one byte more with 413', () => {
    const q = new TimedMetadataQueue();
    assert.strictEqual(MAX_PAYLOAD_BYTES, 1024);
    q.enqueue(ARN, { payload: 'a'.repeat(1024) });
    assert.throws(() => q.enqueue(ARN, { payload: 'a'.repeat(1025) }),
      (err) => err.status === 413 && err.code === 'PAYLOAD_TOO_LARGE');
    // Bytes, not characters: 342 three-byte characters are 1026 bytes.
    assert.throws(() => q.enqueue(ARN, { payload: '€'.repeat(342) }), (err) => err.status === 413);
  });

  it('allows 5 requests per second per channel, then 429, and again a second later', () => {
    const q = new TimedMetadataQueue();
    for (let i = 0; i < 5; i++) q.enqueue(ARN, { payload: `p${i}` }, T0 + i);
    assert.throws(() => q.enqueue(ARN, { payload: 'p5' }, T0 + 10),
      (err) => err.status === 429 && err.code === 'RATE_LIMITED');
    q.enqueue('arn:other', { payload: 'other channel' }, T0 + 10);
    q.enqueue(ARN, { payload: 'p6' }, T0 + 1001);
  });

  it('rejects a second entry with an id still in the queue (409)', () => {
    const q = new TimedMetadataQueue();
    q.enqueue(ARN, { payload: 'a', id: 'same' });
    assert.throws(() => q.enqueue(ARN, { payload: 'b', id: 'same' }),
      (err) => err.status === 409 && err.code === 'DUPLICATE_ID');
  });

  it('rejects ids that cannot be rendered safely', () => {
    const q = new TimedMetadataQueue();
    for (const id of ['has"quote', 'new\nline', 'x'.repeat(65), 'sp ace']) {
      assert.throws(() => q.enqueue(ARN, { payload: 'a', id }), (err) => err.status === 400);
    }
  });

  it('bounds the entries pending per channel', () => {
    const q = new TimedMetadataQueue({ maxEntriesPerChannel: 3, maxPerSecond: 100 });
    for (let i = 0; i < 3; i++) q.enqueue(ARN, { payload: String(i) });
    assert.throws(() => q.enqueue(ARN, { payload: 'x' }), (err) => err.status === 429 && err.code === 'QUEUE_FULL');
  });

  it('forgets channels whose entries expired even if nobody reads them', () => {
    const q = new TimedMetadataQueue({ retentionMs: 1000 });
    q.enqueue('arn:gone', { payload: 'x' }, T0);
    q.enqueue(ARN, { payload: 'y' }, T0 + 5000);
    assert.ok(!q._byArn.has('arn:gone'));
  });
});

// Start a channel on a real HlsMuxer whose ffmpeg is a stand-in that records
// its argv; returns that argv. `abr` turns on HLS_ABR_ENABLED (default
// ladder, which has an audio-only rendition) before the muxer is built.
async function ffmpegArgsFor({ abr = false, timedMetadataQueue = new TimedMetadataQueue() } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hls-pdt-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const argsFile = path.join(tmp, 'ffmpeg-args.txt');
  // A stand-in ffmpeg that records its argv and stays up like the real one.
  // The rename means the file is complete as soon as it exists.
  fs.writeFileSync(path.join(bin, 'ffmpeg'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}.part'\nmv '${argsFile}.part' '${argsFile}'\nexec sleep 30\n`, { mode: 0o755 });

  const router = {
    id: 'r', rtpCapabilities: { codecs: [] },
    async createPlainTransport() {
      return {
        id: 't1', closed: false, async connect() {},
        async consume({ producerId }) {
          return {
            id: `c-${producerId}`, kind: 'audio', closed: false, producerPaused: false,
            rtpParameters: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 100 }] },
            async resume() {}, requestKeyFrame() {}, close() { this.closed = true; },
          };
        },
        close() { this.closed = true; },
      };
    },
  };
  const savedAbr = process.env.HLS_ABR_ENABLED;
  const savedLadder = process.env.HLS_LADDER;
  if (abr) process.env.HLS_ABR_ENABLED = 'true'; else delete process.env.HLS_ABR_ENABLED;
  delete process.env.HLS_LADDER;
  const muxer = new HlsMuxer({
    router,
    transportManager: { transports: new Map() },
    channelStore: { async get() { return null; } },
    roomManager: { getRoom() { return null; } },
    meshPipeManager: { pipedProducers: new Map([['p-audio', { roomId: ARN, kind: 'audio' }]]) },
    timedMetadataQueue,
    outputDir: path.join(tmp, 'hls'),
  });
  if (savedAbr === undefined) delete process.env.HLS_ABR_ENABLED; else process.env.HLS_ABR_ENABLED = savedAbr;
  if (savedLadder !== undefined) process.env.HLS_LADDER = savedLadder;
  const savedPath = process.env.PATH;
  const savedLl = process.env.HLS_LOW_LATENCY;
  process.env.PATH = `${bin}:${savedPath}`;
  delete process.env.HLS_LOW_LATENCY;
  try {
    await muxer.ensureChannel(ARN);
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(argsFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    return fs.readFileSync(argsFile, 'utf8').split('\n');
  } finally {
    process.env.PATH = savedPath;
    if (savedLl !== undefined) process.env.HLS_LOW_LATENCY = savedLl;
    await muxer.stopAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Every `-hls_flags` value in an ffmpeg argv.
function hlsFlagValues(args) {
  return args.flatMap((a, i) => (a === '-hls_flags' ? [args[i + 1]] : []));
}

describe('HlsMuxer with a timed-metadata queue', () => {
  it('asks ffmpeg for PROGRAM-DATE-TIME on the single-rendition playlist', async () => {
    const flags = hlsFlagValues(await ffmpegArgsFor());
    assert.strictEqual(flags.length, 1);
    assert.ok(flags[0].split('+').includes('program_date_time'), `hls_flags was ${flags[0]}`);
  });

  it('asks ffmpeg for PROGRAM-DATE-TIME on every ABR rendition', async () => {
    const flags = hlsFlagValues(await ffmpegArgsFor({ abr: true }));
    assert.ok(flags.length >= 1, 'ABR outputs written');
    for (const f of flags) assert.ok(f.split('+').includes('program_date_time'), `hls_flags was ${f}`);
  });

  it('buildAbrOutputs adds program_date_time to video and audio renditions only when asked', () => {
    const { buildAbrOutputs } = HlsMuxer._internal;
    const ladder = [
      { name: '720p', height: 720, width: 1280, bitrate: 2500000 },
      { name: 'audio', audioOnly: true, bitrate: 96000 },
    ];
    const withPdt = hlsFlagValues(buildAbrOutputs({ ladder, dir: '/tmp/x', hasVideo: true, hasAudio: true, programDateTime: true }));
    assert.deepStrictEqual(withPdt, [
      'delete_segments+independent_segments+program_date_time',
      'delete_segments+independent_segments+program_date_time',
    ]);
    const without = hlsFlagValues(buildAbrOutputs({ ladder, dir: '/tmp/x', hasVideo: true, hasAudio: true }));
    assert.deepStrictEqual(without, ['delete_segments+independent_segments', 'delete_segments+independent_segments']);
  });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

describe('a playlist written by ffmpeg', () => {
  it('carries the tag at the time it was posted', { skip: hasFfmpeg ? false : 'ffmpeg is not on PATH' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hls-real-'));
    try {
      const startedAt = Date.now();
      const r = spawnSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=15', '-t', '8',
        '-c:v', 'libx264', '-g', '30', '-pix_fmt', 'yuv420p',
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6',
        '-hls_flags', 'delete_segments+independent_segments+program_date_time',
        '-hls_segment_filename', path.join(dir, 'seg_%05d.ts'),
        path.join(dir, 'playlist.m3u8'),
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.strictEqual(r.status, 0, r.stderr);
      const text = fs.readFileSync(path.join(dir, 'playlist.m3u8'), 'utf8');
      const win = playlistWindow(text);
      assert.ok(win, 'ffmpeg wrote PROGRAM-DATE-TIME');
      assert.ok(Math.abs(win.startMs - startedAt) < 10_000, 'PROGRAM-DATE-TIME is wall-clock time');

      const q = new TimedMetadataQueue();
      const e = q.enqueue(ARN, { payload: 'from a real playlist' });
      e.startMs = win.startMs + 1000;
      const out = injectDateranges(text, q.active(ARN, e.startMs));
      const tags = dateranges(out);
      assert.strictEqual(tags.length, 1);
      assert.strictEqual(out.split('\n').filter((l) => l.startsWith('#EXTINF')).length,
        text.split('\n').filter((l) => l.startsWith('#EXTINF')).length);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
