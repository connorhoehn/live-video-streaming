# Browser smokes

End-to-end checks that need a real browser — kept out of the unit-test
suite so `node --test test/*.test.js` stays fast and offline.

## inband-metadata-cue

Verifies the full path: cluster receives a timed-metadata POST →
encoder mux'es ID3 onto the next .ts segment → AWS IVS Player fires
`TEXT_METADATA_CUE` with the payload. The companion
`scripts/validate-inband-metadata.sh` covers the server side; this
one covers the player side.

### Prereqs

```sh
npm install -g playwright
playwright install chromium
```

(Not added to this repo's package.json — Playwright pulls a ~150MB
browser download that's wasted on every CI run that doesn't need it.)

### Run against a Tilt-up cluster

```sh
# 1. Make sure HLS_INBAND_METADATA_ENABLED=true on the SFU pod.
# 2. Create a channel and start broadcasting (OBS, wcli, etc.) so HLS
#    is producing segments.
# 3. Run the smoke:
node test/browser-smokes/inband-metadata-cue.mjs \
  --arn='arn:local:ivs:channel/<your-channel>' \
  --base='http://localhost:3001' \
  --admin-token=admin
```

Exit codes:
- `0` — TEXT_METADATA_CUE fired with the expected payload.
- `1` — timeout: the cue never arrived (likely an ffmpeg-recipe
  problem in `src/hls/Id3SegmentInjector.js`; iterate per
  hub#154 acceptance).
- `2` — harness setup failure (Playwright not installed, missing
  required arg, server unreachable).
