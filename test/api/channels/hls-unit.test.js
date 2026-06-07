/**
 * Unit-level tests for src/api/channels/hls.js (hub#1433).
 *
 * Closes the zero-coverage gap on the HLS request-handler module. Three
 * surfaces under test:
 *
 *   1. playlistHas — LL-HLS blocking-playlist parser (#EXT-X-MEDIA-SEQUENCE
 *      + #EXTINF + #EXT-X-PART walk). Partials belong to the NEXT upcoming
 *      segment (msnOfThisPart = baseMsn + segIdx + 1) — off-by-one bait.
 *   2. Segment-name regex /^[a-zA-Z0-9._-]+\.(ts|m4s|mp4|m3u8)$/ — the
 *      path-traversal guard inside the `segment` handler. Security boundary.
 *   3. corsHeaders — hub#802 private-channel branch (must NOT emit wildcard
 *      Access-Control-Allow-Origin for PRIVATE channels; echoes whitelisted
 *      origin instead).
 *
 * Run: node --test test/api/channels/hls-unit.test.js
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { _internal, segment } = require('../../../src/api/channels/hls');
const { playlistHas, corsHeaders } = _internal;

function makeRes(reqHeaders = {}) {
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    headers: {},
    req: { headers: reqHeaders },
    setHeader(k, v) { this.headers[k] = v; return this; },
    type(t) { this.headers['Content-Type'] = t; return this; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; this.headersSent = true; return this; },
  };
  return res;
}

function makeSegmentReq(segParam, arn = 'arn:aws:ivs::chan/abc') {
  return { params: { arn: encodeURIComponent(arn), segment: segParam } };
}

// Minimal deps for segment() — none of the regex-rejection paths reach
// channelStore.get, hlsMuxer.channelDir, or fs, so stubs can throw to
// prove we never get past the regex check.
function makeSegmentDeps() {
  return {
    channelStore: { async get() { return { type: 'PUBLIC' }; } },
    hlsMuxer: { channelDir() { throw new Error('hlsMuxer.channelDir should not be reached'); } },
    clusterAdapter: null,
  };
}

describe('playlistHas — LL-HLS blocking-playlist parser', () => {
  it('returns false on empty input', () => {
    assert.equal(playlistHas('', 1, null), false);
    assert.equal(playlistHas('', 0, null), false);
  });

  it('with no #EXT-X-MEDIA-SEQUENCE, baseMsn defaults to 0', () => {
    const pl = [
      '#EXTM3U',
      '#EXTINF:2.0,',
      'seg0.ts',
      '#EXTINF:2.0,',
      'seg1.ts',
    ].join('\n');
    assert.equal(playlistHas(pl, 1, null), true);
    assert.equal(playlistHas(pl, 0, null), true);
    assert.equal(playlistHas(pl, 2, null), false);
  });

  it('honours explicit #EXT-X-MEDIA-SEQUENCE:N', () => {
    const pl = [
      '#EXTM3U',
      '#EXT-X-MEDIA-SEQUENCE:42',
      '#EXTINF:2.0,',
      'seg42.ts',
      '#EXTINF:2.0,',
      'seg43.ts',
    ].join('\n');
    assert.equal(playlistHas(pl, 42, null), true);
    assert.equal(playlistHas(pl, 43, null), true);
    assert.equal(playlistHas(pl, 44, null), false);
    assert.equal(playlistHas(pl, 41, null), true); // baseMsn+segIdx >= wantMsn
  });

  it('malformed MEDIA-SEQUENCE value falls back to 0', () => {
    const pl = [
      '#EXT-X-MEDIA-SEQUENCE:notanumber',
      '#EXTINF:2.0,',
      'seg0.ts',
    ].join('\n');
    assert.equal(playlistHas(pl, 0, null), true);
    assert.equal(playlistHas(pl, 1, null), false);
  });

  it('msn+part check: returns true on exact match (partial belongs to NEXT segment)', () => {
    // After EXTINF for seg10 lands, partials accumulate for the upcoming seg11.
    // msnOfThisPart = baseMsn(10) + segIdx(0) + 1 = 11.
    const pl = [
      '#EXT-X-MEDIA-SEQUENCE:10',
      '#EXTINF:2.0,',
      'seg10.ts',
      '#EXT-X-PART:DURATION=0.5,URI="seg11.0.m4s"',
      '#EXT-X-PART:DURATION=0.5,URI="seg11.1.m4s"',
    ].join('\n');
    assert.equal(playlistHas(pl, 11, 0), true);
    assert.equal(playlistHas(pl, 11, 1), true);
  });

  it('msn+part check: returns false when partial index not yet reached', () => {
    const pl = [
      '#EXT-X-MEDIA-SEQUENCE:10',
      '#EXTINF:2.0,',
      'seg10.ts',
      '#EXT-X-PART:DURATION=0.5,URI="seg11.0.m4s"',
    ].join('\n');
    assert.equal(playlistHas(pl, 11, 1), false);
    assert.equal(playlistHas(pl, 11, 2), false);
  });

  it('msn+part check: returns false when msn does not match the partial owner', () => {
    const pl = [
      '#EXT-X-MEDIA-SEQUENCE:10',
      '#EXTINF:2.0,',
      'seg10.ts',
      '#EXT-X-PART:DURATION=0.5,URI="seg11.0.m4s"',
    ].join('\n');
    assert.equal(playlistHas(pl, 12, 0), false);
    assert.equal(playlistHas(pl, 10, 0), false); // not the upcoming segment
  });

  it('partial index resets when next #EXTINF arrives', () => {
    // After seg11 arrives, the next partials belong to seg12.
    const pl = [
      '#EXT-X-MEDIA-SEQUENCE:10',
      '#EXTINF:2.0,',
      'seg10.ts',
      '#EXT-X-PART:DURATION=0.5,URI="seg11.0.m4s"',
      '#EXT-X-PART:DURATION=0.5,URI="seg11.1.m4s"',
      '#EXTINF:2.0,',
      'seg11.ts',
      '#EXT-X-PART:DURATION=0.5,URI="seg12.0.m4s"',
    ].join('\n');
    assert.equal(playlistHas(pl, 12, 0), true);
    assert.equal(playlistHas(pl, 12, 1), false);
  });

  it('handles indented / whitespace-leading playlist lines via trim()', () => {
    const pl = [
      '  #EXT-X-MEDIA-SEQUENCE:5',
      '\t#EXTINF:2.0,',
      'seg5.ts',
    ].join('\n');
    assert.equal(playlistHas(pl, 5, null), true);
    assert.equal(playlistHas(pl, 6, null), false);
  });

  it('msn-only check ignores partial-index entries (does not advance segIdx)', () => {
    // #EXT-X-PART must not bump segIdx; only #EXTINF does.
    const pl = [
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXTINF:2.0,',
      'seg0.ts',
      '#EXT-X-PART:DURATION=0.5,URI="seg1.0.m4s"',
      '#EXT-X-PART:DURATION=0.5,URI="seg1.1.m4s"',
    ].join('\n');
    // baseMsn(0) + segIdx(0) = 0, so msn 1 should NOT match yet.
    assert.equal(playlistHas(pl, 0, null), true);
    assert.equal(playlistHas(pl, 1, null), false);
  });

  it('multiple interleaved segments + partials: deep walk', () => {
    const pl = [
      '#EXT-X-MEDIA-SEQUENCE:100',
      '#EXTINF:2.0,',
      'seg100.ts',
      '#EXTINF:2.0,',
      'seg101.ts',
      '#EXTINF:2.0,',
      'seg102.ts',
      '#EXT-X-PART:DURATION=0.5,URI="seg103.0.m4s"',
      '#EXT-X-PART:DURATION=0.5,URI="seg103.1.m4s"',
      '#EXT-X-PART:DURATION=0.5,URI="seg103.2.m4s"',
    ].join('\n');
    assert.equal(playlistHas(pl, 102, null), true);
    assert.equal(playlistHas(pl, 103, null), false);
    assert.equal(playlistHas(pl, 103, 2), true);
    assert.equal(playlistHas(pl, 103, 3), false);
  });

  it('msn-only check with no wantMsn returns false (defensive)', () => {
    const pl = '#EXTM3U\n#EXTINF:2.0,\nseg0.ts';
    assert.equal(playlistHas(pl, null, null), false);
  });
});

describe('segment-name regex — path-traversal guard via segment() handler', () => {
  let deps;
  beforeEach(() => { deps = makeSegmentDeps(); });

  it('accepts plain .ts segment', async () => {
    const req = makeSegmentReq('seg42.ts');
    const res = makeRes();
    // segment handler will fall through to hlsMuxer.channelDir (which throws our
    // sentinel). That's fine — we only assert the regex did NOT 400.
    await segment(deps)(req, res);
    // hlsMuxer.channelDir threw → caught → 500.
    assert.equal(res.statusCode, 500);
    assert.notEqual(res.body, 'bad segment name');
  });

  it('accepts .m4s, .mp4, .m3u8 extensions', async () => {
    for (const name of ['part0.m4s', 'init.mp4', 'rendition_1080p.m3u8']) {
      const req = makeSegmentReq(name);
      const res = makeRes();
      await segment(deps)(req, res);
      assert.notEqual(res.body, 'bad segment name', `expected ${name} to pass the regex`);
    }
  });

  it('rejects relative-path traversal (..)', async () => {
    const req = makeSegmentReq('../escape.ts');
    const res = makeRes();
    await segment(deps)(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'bad segment name');
  });

  it('rejects absolute-path attempt (/)', async () => {
    const req = makeSegmentReq('/abs.ts');
    const res = makeRes();
    await segment(deps)(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'bad segment name');
  });

  it('rejects literal percent-encoded traversal (regex character class excludes %)', async () => {
    const req = makeSegmentReq('%2e%2e/x.ts');
    const res = makeRes();
    await segment(deps)(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'bad segment name');
  });

  it('rejects empty segment name', async () => {
    const req = makeSegmentReq('');
    const res = makeRes();
    await segment(deps)(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'bad segment name');
  });

  it('rejects name with no extension', async () => {
    const req = makeSegmentReq('noextension');
    const res = makeRes();
    await segment(deps)(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'bad segment name');
  });

  it('rejects disallowed extension (.exe)', async () => {
    const req = makeSegmentReq('payload.exe');
    const res = makeRes();
    await segment(deps)(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'bad segment name');
  });

  it('rejects whitespace in segment name', async () => {
    const req = makeSegmentReq('seg 0.ts');
    const res = makeRes();
    await segment(deps)(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'bad segment name');
  });

  it('rejects shell-meta characters in segment name', async () => {
    for (const name of ['seg;rm.ts', 'seg|cat.ts', 'seg`whoami`.ts']) {
      const req = makeSegmentReq(name);
      const res = makeRes();
      await segment(deps)(req, res);
      assert.equal(res.statusCode, 400, `expected ${name} to 400`);
      assert.equal(res.body, 'bad segment name');
    }
  });
});

describe('corsHeaders — hub#802 private-channel branch', () => {
  let savedAllowed;
  beforeEach(() => { savedAllowed = process.env.ALLOWED_ORIGINS; });
  afterEach(() => {
    if (savedAllowed === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = savedAllowed;
  });

  it('PUBLIC channel emits wildcard Allow-Origin', () => {
    const res = makeRes({ origin: 'https://app.example' });
    corsHeaders(res, { type: 'PUBLIC' });
    assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
    assert.equal(res.headers['Access-Control-Allow-Headers'], '*');
    assert.equal(res.headers['Access-Control-Allow-Methods'], 'GET, OPTIONS');
  });

  it('null channel emits wildcard Allow-Origin (segment-path fallback)', () => {
    const res = makeRes({ origin: 'https://app.example' });
    corsHeaders(res, null);
    assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
  });

  it('undefined channel emits wildcard Allow-Origin', () => {
    const res = makeRes({ origin: 'https://app.example' });
    corsHeaders(res, undefined);
    assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
  });

  it('PRIVATE channel + empty ALLOWED_ORIGINS → no Allow-Origin header set', () => {
    delete process.env.ALLOWED_ORIGINS;
    const res = makeRes({ origin: 'https://app.example' });
    corsHeaders(res, { type: 'PRIVATE' });
    assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
    // Other CORS headers must still be present.
    assert.equal(res.headers['Access-Control-Allow-Headers'], '*');
    assert.equal(res.headers['Access-Control-Allow-Methods'], 'GET, OPTIONS');
  });

  it('PRIVATE channel + ALLOWED_ORIGINS contains origin → echoes origin (no wildcard)', () => {
    process.env.ALLOWED_ORIGINS = 'https://app.example,https://other.example';
    const res = makeRes({ origin: 'https://app.example' });
    corsHeaders(res, { type: 'PRIVATE' });
    assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://app.example');
  });

  it('PRIVATE channel + ALLOWED_ORIGINS does NOT contain origin → no Allow-Origin header', () => {
    process.env.ALLOWED_ORIGINS = 'https://only-this.example';
    const res = makeRes({ origin: 'https://attacker.example' });
    corsHeaders(res, { type: 'PRIVATE' });
    assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  });

  it('PRIVATE channel + missing origin header → no Allow-Origin header', () => {
    process.env.ALLOWED_ORIGINS = 'https://app.example';
    const res = makeRes({}); // no origin header
    corsHeaders(res, { type: 'PRIVATE' });
    assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  });
});
