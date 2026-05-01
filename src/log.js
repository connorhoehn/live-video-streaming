// JSON-emitting structured logger seam (hub#159 — operator picked pino).
//
// Replaces ad-hoc `console.log` in subsystems that have migrated. The
// migration is per-file so consumers swap one subsystem at a time without
// blocking the rest of the codebase.
//
// API:
//
//   const log = require('./log').child({ subsystem: 'recording-gc' });
//   log.info('tick complete', { deleted: 3, errors: 0 });
//
// Output (default level=info, prod):
//   {"level":30,"time":1730433600000,"subsystem":"recording-gc",
//    "msg":"tick complete","deleted":3,"errors":0}
//
// Operators run `kubectl logs ... | jq 'select(.subsystem == "recording-gc")'`
// to slice by subsystem.
//
// Configuration via env:
//   LOG_LEVEL - 'trace'|'debug'|'info'|'warn'|'error'|'fatal' (default 'info').
//   LOG_PRETTY - 'true' to wrap a `pino-pretty` transport for dev terminals.
//                Off in prod images so structured JSON stays clean.
//
// pino itself is the chosen lib (operator decision on blocker #17). We do
// NOT re-export every pino symbol — only the surface our subsystems need
// (info/warn/error/debug/child). If a future subsystem needs pino-specific
// features (transports, redaction), import pino directly from there;
// `./log` stays a thin façade so a future logger swap is one file.

'use strict';

const pino = require('pino');

const LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase();

let baseOpts = { level: LEVEL };
if (String(process.env.LOG_PRETTY || '').toLowerCase() === 'true') {
  baseOpts.transport = {
    target: 'pino-pretty',
    options: { colorize: true, translateTime: 'HH:MM:ss.l' },
  };
}

const root = pino(baseOpts);

// Test seam: build a fresh pino with a custom destination (a Writable or
// any object with a `write(chunk)` method). Production code never calls
// this — the singleton `root` is the only logger used at runtime.
function loggerFor(destination, opts = {}) {
  const merged = { level: opts.level || LEVEL, ...opts };
  return pino(merged, destination || pino.destination(1));
}

// Pino instances already expose `.child()`; exporting `root` directly
// gives consumers `log.child({subsystem: ...})` for free. Don't wrap it
// here — wrapping creates an infinite-recursion trap if the wrapper
// re-attaches itself to the prototype.

module.exports = root;
module.exports.LEVEL = LEVEL;
module.exports.loggerFor = loggerFor;
