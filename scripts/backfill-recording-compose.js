#!/usr/bin/env node
'use strict';

/**
 * Backfill / repair pass for recordings whose composed.mp4 was never
 * produced. Re-runnable and idempotent — a recording that already has a
 * composed.mp4 is skipped, and one whose media is genuinely unrecoverable
 * is stamped composeStatus='failed' so repeated runs stop retrying it.
 *
 * Why recordings end up needing this:
 *
 *   skipped   Solo (one-participant) calls. Compose used to require >= 2
 *             legs, so a one-leg recording produced NOTHING that referenced
 *             its peer_leg-001.mp4 — real media on disk, unreachable.
 *             (RecordingManager now composes at >= 1 leg.)
 *
 *   queued    Compose is fire-and-forget after _persistRecord so finalize
 *             never blocks on ffmpeg. Nothing re-drove the job, so any
 *             process restart between the persist and the ffmpeg exit
 *             stranded the record at 'queued' permanently.
 *             (RecordingManager.startComposeReaper now re-drives these
 *             continuously; this script is the manual/bulk equivalent.)
 *
 *   running   Same as queued, one step later.
 *
 *   (unset)   composePerPeer was off for that session. These are legacy
 *             single-producer recordings that play from segments[0]
 *             (recording_NNNNN.mp4) and do NOT need a composed.mp4 —
 *             excluded by default, opt in with --include-unset if you
 *             want them normalized.
 *
 * Recordings with no media on disk (all-zero-byte legs, 28-byte
 * `recording_00000.mp4` stubs from the truncated-mux era) are reported as
 * `noMedia` and never touched — there is nothing to recover.
 *
 * Synthetic `smoke-*` / `arn:smoke:*` fixture rows have no media by
 * construction and are always excluded.
 *
 * Usage:
 *   node scripts/backfill-recording-compose.js [options]
 *
 *   --dir <path>        recordings root (default: $RECORDING_DIR)
 *   --dry-run           report only, run no ffmpeg
 *   --limit <n>         max recordings to compose this run (default: all)
 *   --statuses a,b,c    compose statuses to target
 *                       (default: queued,running,skipped)
 *   --include-unset     also target records with no composeStatus
 *   --json              emit the summary as JSON on stdout
 *   --verbose           print one line per recording
 *
 * Exit code is 0 unless the scan itself failed; individual compose
 * failures are reported in the summary, not thrown.
 */

const path = require('path');
const fs = require('fs');

function parseArgs(argv) {
  const out = {
    dir: process.env.RECORDING_DIR || null,
    dryRun: false,
    limit: Infinity,
    statuses: ['queued', 'running', 'skipped'],
    json: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') out.dir = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--limit') out.limit = parseInt(argv[++i], 10);
    else if (a === '--statuses') out.statuses = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--include-unset') out.includeUnset = true;
    else if (a === '--json') out.json = true;
    else if (a === '--verbose' || a === '-v') out.verbose = true;
    else if (a === '--help' || a === '-h') { out.help = true; }
    else { throw new Error(`unknown argument: ${a}`); }
  }
  if (out.includeUnset && !out.statuses.includes('(unset)')) out.statuses.push('(unset)');
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^[\s\S]*?\/\*\*/, ''));
    return 0;
  }
  if (!args.dir) {
    console.error('error: no recordings dir — pass --dir <path> or set RECORDING_DIR');
    return 2;
  }
  if (!fs.existsSync(args.dir)) {
    console.error(`error: recordings dir does not exist: ${args.dir}`);
    return 2;
  }

  const RecordingManager = require(path.join(__dirname, '..', 'src', 'recording', 'RecordingManager'));

  // Construct a bare manager: no router / transports / Redis. Everything
  // the compose path needs is filesystem + ffmpeg, and
  // updateComposedSegment falls back to rewriting record.json on disk when
  // there is no Redis. That is deliberate — the backfill must not require
  // a live cluster.
  const mgr = new RecordingManager({
    router: null,
    transportManager: null,
    channelStore: null,
    roomManager: null,
    meshPipeManager: null,
    webhookDispatcher: null,
    outputDir: args.dir,
  });

  // Drop any composed.mp4.tmp-* left by a killed run first, so a partial
  // file is never mistaken for progress.
  const tmpSweep = mgr.sweepOrphanComposeTmp(args.dir);

  const scan = mgr.findStrandedComposeJobs({ rootDir: args.dir, statuses: args.statuses });
  if (!args.json) {
    console.log(`scanned ${scan.counts.scanned} recording dirs under ${args.dir}`);
    console.log(`  already composed : ${scan.counts.alreadyComposed}`);
    console.log(`  no record.json   : ${scan.counts.noRecordJson}`);
    console.log(`  other status     : ${scan.counts.otherStatus}`);
    console.log(`  fixtures skipped : ${scan.counts.fixture}`);
    console.log(`  no media on disk : ${scan.counts.noMedia}  (unrecoverable — nothing to compose)`);
    console.log(`  recoverable      : ${scan.counts.stranded}`);
    if (tmpSweep && tmpSweep.swept) console.log(`  compose tmp swept: ${tmpSweep.swept}`);
    console.log('');
  }

  const started = Date.now();
  const { summary, results } = await mgr.resumeStrandedComposeJobs({
    rootDir: args.dir,
    statuses: args.statuses,
    limit: Number.isFinite(args.limit) ? args.limit : scan.jobs.length,
    dryRun: args.dryRun,
    onProgress: args.verbose
      ? (r, s) => console.log(`  [${s.attempted}] ${r.recordingId} (${r.was}) -> ${r.outcome}`)
      : null,
  });
  summary.wallMs = Date.now() - started;

  if (args.json) {
    console.log(JSON.stringify({ summary, results }, null, 2));
  } else {
    console.log('');
    console.log(args.dryRun ? '--- dry run, nothing composed ---' : '--- backfill complete ---');
    console.log(`  attempted        : ${summary.attempted}`);
    console.log(`  recovered (ok)   : ${summary.recovered}`);
    console.log(`  recovered (degr) : ${summary.degraded}   (composed, shorter than the recording — trimmed dead air)`);
    console.log(`  failed           : ${summary.failed}     (stamped composeStatus=failed; will not be retried)`);
    console.log(`  remaining        : ${summary.remaining}`);
    console.log(`  wall             : ${(summary.wallMs / 1000).toFixed(1)}s`);
    if (summary.failed > 0 && !args.verbose) {
      console.log('  (re-run with --verbose to see per-recording outcomes)');
    }
  }
  return 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    console.error('backfill failed:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
