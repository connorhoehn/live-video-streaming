#!/usr/bin/env node
/**
 * Wave 2 pre-flight verification harness for ADR-001 (recording v2).
 *
 * Empirically verifies the architecture chosen in
 * .agent/ADR-001-AMENDMENT-2026-06-08.md BEFORE Wave 2.3 begins
 * surgery on RecordingManager.js.
 *
 *   [ffmpeg-A: synthetic source]
 *     -re -f lavfi -i testsrc + sine
 *     -f rtp rtp://127.0.0.1:<src_v>
 *     -f rtp rtp://127.0.0.1:<src_a>
 *
 *          ↓ UDP loopback (mediasoup PlainTransport receives)
 *
 *   [mediasoup router]
 *     PlainTransport-V (comedia=true) → Producer-V
 *     PlainTransport-A (comedia=true) → Producer-A
 *
 *          ↓ in-process via consume() on a DirectTransport
 *
 *   [Wave 2.1+2.2 primitives — what this preflight proves]
 *     DirectTransport.consume(Producer-V) → Consumer-V → on('rtp')
 *     DirectConsumerToUdp(Consumer-V, destPort=<dst_v>) → dgram.send()
 *     (same shape for audio)
 *
 *          ↓ UDP loopback
 *
 *   [ffmpeg-B: recording sink]
 *     -protocol_whitelist file,udp,rtp
 *     -f sdp -i recv.sdp     (sdp m= lines reference <dst_v>, <dst_a>)
 *     -c copy -movflags +frag_keyframe+empty_moov  output.mp4
 *
 *          ↓
 *
 *   [ffprobe verification]
 *     - exit 0
 *     - 2 streams (video + audio)
 *     - duration > 0
 *     - video packet count > 0 AND audio packet count > 0
 *
 * PASS → unblocks Wave 2.3 RecordingManager surgery.
 * FAIL → log line names the specific boundary; do not start surgery.
 *
 * Usage:
 *   node scripts/wave2-preflight.js [--keep-output]
 *
 * Requirements:
 *   - mediasoup ≥ 3.6.13 (verified 3.20.0 in this repo)
 *   - ffmpeg ≥ 4.0 with libx264 + libopus
 *   - ffprobe on PATH
 *
 * The harness is self-contained — no Tilt, no browsers, no fixture files.
 * Synthetic media comes from ffmpeg's lavfi (testsrc + sine).
 */

'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');

const mediasoup = require(path.join(__dirname, '..', 'node_modules', 'mediasoup'));
const { DirectConsumerToUdp } = require(path.join(__dirname, '..', 'src', 'recording', 'DirectConsumerToUdp'));
const { FfmpegReadySignal } = require(path.join(__dirname, '..', 'src', 'recording', 'FfmpegReadySignal'));

const KEEP_OUTPUT = process.argv.includes('--keep-output');
const RUNTIME_SECONDS = 5;
const READY_TIMEOUT_MS = 10_000;

async function pickFreePort() {
  return new Promise((res, rej) => {
    const s = dgram.createSocket('udp4');
    s.on('error', rej);
    s.bind(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => res(port));
    });
  });
}

function fail(stage, msg) {
  console.error(`FAIL [${stage}]: ${msg}`);
  process.exit(2);
}
function log(stage, msg) {
  console.log(`[${stage}] ${msg}`);
}

const VIDEO_CODEC = {
  kind: 'video',
  mimeType: 'video/H264',
  clockRate: 90000,
  payloadType: 96,
  parameters: { 'packetization-mode': 1, 'profile-level-id': '42e01f' },
};
const AUDIO_CODEC = {
  kind: 'audio',
  mimeType: 'audio/opus',
  clockRate: 48000,
  channels: 2,
  payloadType: 97,
};

async function main() {
  log('preflight', `starting; runtime=${RUNTIME_SECONDS}s, keepOutput=${KEEP_OUTPUT}`);

  const srcV = await pickFreePort();
  const srcA = await pickFreePort();
  const dstV = await pickFreePort();
  const dstA = await pickFreePort();
  log('preflight', `ports: srcV=${srcV} srcA=${srcA} dstV=${dstV} dstA=${dstA}`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-preflight-'));
  const outFile = path.join(work, 'out.mp4');
  const recvSdp = path.join(work, 'recv.sdp');

  let worker, router, ptV, ptA, prodV, prodA, dt, conV, conA, bridgeV, bridgeA;
  let senderProc, receiverProc;
  let cleanupCalled = false;

  const cleanup = async () => {
    if (cleanupCalled) return;
    cleanupCalled = true;
    try { if (senderProc) senderProc.kill('SIGTERM'); } catch (_) {}
    if (bridgeV) await bridgeV.stop().catch(() => {});
    if (bridgeA) await bridgeA.stop().catch(() => {});
    if (receiverProc) {
      receiverProc.kill('SIGTERM');
      await new Promise((res) => {
        const t = setTimeout(() => {
          try { receiverProc.kill('SIGKILL'); } catch (_) {}
          res();
        }, 1500);
        receiverProc.on('exit', () => { clearTimeout(t); res(); });
      });
    }
    try { if (conV) await conV.close(); } catch (_) {}
    try { if (conA) await conA.close(); } catch (_) {}
    try { if (dt) await dt.close(); } catch (_) {}
    try { if (prodV) await prodV.close(); } catch (_) {}
    try { if (prodA) await prodA.close(); } catch (_) {}
    try { if (ptV) await ptV.close(); } catch (_) {}
    try { if (ptA) await ptA.close(); } catch (_) {}
    try { if (router) router.close(); } catch (_) {}
    try { if (worker) worker.close(); } catch (_) {}
  };

  process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

  try {
    worker = await mediasoup.createWorker({
      logLevel: 'warn',
      rtcMinPort: 40100, rtcMaxPort: 40199,
    });
    router = await worker.createRouter({
      mediaCodecs: [
        { kind: 'video', mimeType: 'video/H264', clockRate: 90000,
          parameters: { 'packetization-mode': 1, 'profile-level-id': '42e01f' } },
        { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
      ],
    });
    log('mediasoup', 'worker + router ready');

    ptV = await router.createPlainTransport({
      listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1', port: srcV },
      rtcpMux: true, comedia: true,
    });
    ptA = await router.createPlainTransport({
      listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1', port: srcA },
      rtcpMux: true, comedia: true,
    });
    log('mediasoup', `PlainTransports listening on srcV=${srcV} srcA=${srcA}`);

    prodV = await ptV.produce({
      kind: 'video',
      rtpParameters: {
        codecs: [{ mimeType: 'video/H264', clockRate: 90000, payloadType: VIDEO_CODEC.payloadType,
          parameters: VIDEO_CODEC.parameters }],
        encodings: [{ ssrc: 22222222 }],
      },
    });
    prodA = await ptA.produce({
      kind: 'audio',
      rtpParameters: {
        codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: AUDIO_CODEC.payloadType }],
        encodings: [{ ssrc: 11111111 }],
      },
    });
    log('mediasoup', `producers created: V=${prodV.id} A=${prodA.id}`);

    dt = await router.createDirectTransport();
    conV = await dt.consume({
      producerId: prodV.id,
      rtpCapabilities: router.rtpCapabilities,
      paused: true,
    });
    conA = await dt.consume({
      producerId: prodA.id,
      rtpCapabilities: router.rtpCapabilities,
      paused: true,
    });
    log('mediasoup', `DirectTransport consumers: V=${conV.id} A=${conA.id}`);

    const conVPT = conV.rtpParameters.codecs[0].payloadType;
    const conAPT = conA.rtpParameters.codecs[0].payloadType;
    const sdp = [
      'v=0',
      'o=- 0 0 IN IP4 127.0.0.1',
      's=wave2-preflight',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      `m=video ${dstV} RTP/AVP ${conVPT}`,
      `a=rtpmap:${conVPT} H264/90000`,
      `a=fmtp:${conVPT} packetization-mode=1;profile-level-id=42e01f`,
      'a=recvonly',
      `m=audio ${dstA} RTP/AVP ${conAPT}`,
      `a=rtpmap:${conAPT} opus/48000/2`,
      'a=recvonly',
      '',
    ].join('\n');
    fs.writeFileSync(recvSdp, sdp);
    log('preflight', `wrote recv SDP (conV_PT=${conVPT} conA_PT=${conAPT})`);

    receiverProc = spawn('ffmpeg', [
      '-loglevel', 'info',
      '-protocol_whitelist', 'file,udp,rtp',
      '-fflags', '+genpts',
      '-f', 'sdp', '-i', recvSdp,
      '-map', '0:v?', '-map', '0:a?',
      '-c', 'copy',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', '-y', outFile,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let receiverStderr = '';
    receiverProc.stderr.on('data', (c) => { receiverStderr += c.toString(); });

    // Watch stderr for early failure modes (address-in-use etc.) but
    // don't AWAIT a ready signal here — ffmpeg's SDP demuxer doesn't
    // emit "Input #0" until the FIRST RTP packet arrives, which is a
    // chicken-and-egg with "wait to send packets until ffmpeg is
    // ready." Production path will use FD inheritance (or this small
    // 200ms bind window) so the recording side is ready before the
    // first RTP packet arrives. For this harness we lose at most the
    // first ~200ms of media, which is fine over a 5s test.
    const ready = new FfmpegReadySignal({
      stderr: receiverProc.stderr,
      timeoutMs: READY_TIMEOUT_MS,
    });
    ready.ready().catch(() => {/* don't block — sleep below is the gate */});
    await new Promise((r) => setTimeout(r, 250));  // bind window
    log('preflight', 'receiver ffmpeg bind window elapsed; wiring bridges');

    bridgeV = new DirectConsumerToUdp({ consumer: conV, destPort: dstV });
    bridgeA = new DirectConsumerToUdp({ consumer: conA, destPort: dstA });
    bridgeV.start();
    bridgeA.start();

    await conV.resume();
    await conA.resume();
    try { await conV.requestKeyFrame(); } catch (_) {}
    log('preflight', 'consumers resumed; spawning synthetic source');

    senderProc = spawn('ffmpeg', [
      '-loglevel', 'warning',
      '-re',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-map', '0:v', '-c:v', 'libx264', '-profile:v', 'baseline', '-level', '3.0',
      '-pix_fmt', 'yuv420p', '-g', '30', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-x264-params', 'keyint=30:scenecut=0',
      '-payload_type', String(VIDEO_CODEC.payloadType),
      '-ssrc', '22222222',
      '-f', 'rtp', `rtp://127.0.0.1:${srcV}?pkt_size=1200`,
      '-map', '1:a', '-c:a', 'libopus', '-ac', '2', '-b:a', '64k',
      '-payload_type', String(AUDIO_CODEC.payloadType),
      '-ssrc', '11111111',
      '-f', 'rtp', `rtp://127.0.0.1:${srcA}?pkt_size=1200`,
      '-t', String(RUNTIME_SECONDS),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let senderStderr = '';
    senderProc.stderr.on('data', (c) => { senderStderr += c.toString(); });

    const senderExit = new Promise((res) => senderProc.on('exit', (code, sig) => res({ code, sig })));
    const senderResult = await Promise.race([
      senderExit,
      new Promise((_, rej) => setTimeout(() => rej(new Error('sender hung')), (RUNTIME_SECONDS + 5) * 1000)),
    ]).catch((err) => ({ code: 'hung', sig: err.message }));
    log('preflight', `synthetic source done: code=${senderResult.code} sig=${senderResult.sig}`);

    await new Promise((r) => setTimeout(r, 700));

    const stats = {
      bridgeV: bridgeV.stats(),
      bridgeA: bridgeA.stats(),
    };
    log('preflight', `stats: vRtp pushed=${stats.bridgeV.pushed} popped=${stats.bridgeV.popped}; aRtp pushed=${stats.bridgeA.pushed} popped=${stats.bridgeA.popped}`);

    if (stats.bridgeV.pushed === 0 && stats.bridgeA.pushed === 0) {
      console.error('--- sender stderr ---\n' + senderStderr);
      console.error('--- receiver stderr ---\n' + receiverStderr);
      fail('mediasoup-wiring', 'no RTP received on either DirectTransport consumer');
    }
    if (stats.bridgeV.pushed === 0) fail('mediasoup-wiring-video', 'no video RTP received');
    if (stats.bridgeA.pushed === 0) fail('mediasoup-wiring-audio', 'no audio RTP received');

    await cleanup();

    if (!fs.existsSync(outFile)) fail('ffmpeg-output', `output file missing: ${outFile}`);
    if (fs.statSync(outFile).size === 0) fail('ffmpeg-output', `output file is 0 bytes`);

    const probe = await new Promise((res) => {
      let out = '';
      const p = spawn('ffprobe', [
        '-v', 'error',
        '-show_entries', 'stream=index,codec_type,codec_name,nb_read_packets:format=duration,size',
        '-count_packets',
        '-of', 'json', outFile,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (c) => out += c.toString());
      p.on('exit', () => res(out));
    });

    let probeData;
    try { probeData = JSON.parse(probe); } catch (e) {
      fail('mp4-probe', `ffprobe output not JSON: ${probe.slice(0, 200)}`);
    }

    const streams = probeData.streams || [];
    const vStream = streams.find((s) => s.codec_type === 'video');
    const aStream = streams.find((s) => s.codec_type === 'audio');
    const duration = Number(probeData.format && probeData.format.duration) || 0;

    if (!vStream) fail('mp4-streams-missing', 'no video stream in output');
    if (!aStream) fail('mp4-streams-missing', 'no audio stream in output');
    if (duration === 0) fail('mp4-zero-duration', 'output duration is 0');
    if (Number(vStream.nb_read_packets || 0) === 0) fail('mp4-video-empty', 'video stream has 0 packets');
    if (Number(aStream.nb_read_packets || 0) === 0) fail('mp4-audio-empty', 'audio stream has 0 packets');

    console.log(`\nPASS — ${outFile}`);
    console.log(`  duration  : ${duration.toFixed(2)}s`);
    console.log(`  video     : ${vStream.codec_name}, ${vStream.nb_read_packets} packets`);
    console.log(`  audio     : ${aStream.codec_name}, ${aStream.nb_read_packets} packets`);
    console.log(`  bridge.V  : pushed=${stats.bridgeV.pushed} popped=${stats.bridgeV.popped} dropped=${stats.bridgeV.droppedLate + stats.bridgeV.droppedOverflow}`);
    console.log(`  bridge.A  : pushed=${stats.bridgeA.pushed} popped=${stats.bridgeA.popped} dropped=${stats.bridgeA.droppedLate + stats.bridgeA.droppedOverflow}`);

    if (!KEEP_OUTPUT) {
      try { fs.rmSync(work, { recursive: true, force: true }); } catch (_) {}
    } else {
      console.log(`  output dir: ${work}`);
    }
    process.exit(0);

  } catch (e) {
    console.error('harness threw:', e && e.message);
    if (e.stack) console.error(e.stack);
    await cleanup();
    process.exit(3);
  }
}

main();
