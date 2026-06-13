# Performance Hot Loops Audit — 2026-06-13

> Audit-3 of 10. Read-only investigation, no source edits.

## TL;DR

The codebase shows **strong discipline** around hot-path allocation: Redis paths
use proper error handling, MeshPipeManager uses `Promise.allSettled`, peer-load
has memoized Set lookups, ChatHub has bounded history. Only 3 patterns surface
in tier-1 hot paths.

## Top-3 wins

### 1. Chat/WS error-response allocation (HIGH)

- **Location:** `src/chat/chatWsServer.js:90-113`
- **Pattern:** Per-message `JSON.stringify({ Type: 'ERROR', ... })` on every malformed/unauthorized message
- **Cost:** ~50-250 stringify ops/sec at 1K concurrent users with 1-5% error rate
- **Fix:** Pre-build error response templates as module-level constants. ~10 LOC.

### 2. Node alive-set linear scan back-compat fallback (MEDIUM)

- **Location:** `src/api/channels/index.js:887`
- **Pattern:** `.map(n => n.id || n.nodeId).includes(owner.nodeId)` — O(N) linear scan when the Set lookup at line 877 already exists
- **Cost:** Per WHIP request at 100-200 pods. Back-compat fallback still used in test rigs.
- **Fix:** Alias/deprecate the fallback. Low risk.

### 3. HLS sync FS polling (MEDIUM)

- **Location:** `src/api/channels/hls.js:37, 75-81`
- **Pattern:** `fs.statSync()` in 200ms polling loop per viewer + `fs.readFileSync()` on hot playlist serving path
- **Cost:** Blocking I/O per viewer waiting for segment. At 1K concurrent WHEP viewers, potential 5s+ blocking windows.
- **Fix:** Migrate to `fs.watch()` or event-driven segment-ready notification. Medium effort.

## Out of scope / already handled

- JSON.parse with try/catch — proper error handling exists in Redis paths.
- Promise.all usage — most paths already use `Promise.allSettled` correctly.
- peerLoad — Wave 7 bucket migration plan already addresses the KEYS scan.
- ChatHub history memory — bounded with eviction.
