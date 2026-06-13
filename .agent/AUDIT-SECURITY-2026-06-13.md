# Wave 8 Security Surface Audit — LVS Production Hardening
**Date:** 2026-06-13 | **Scope:** Gaps beyond Wave 7 (debug endpoint auth, WHIP drain guard, OPS_TOKEN split)

---

## TL;DR — Top-3 P0/P1 Findings

| Priority | Category | Issue | Effort |
|----------|----------|-------|--------|
| **P0** | Token Handling | JWT tokens passed in URL query params on chat WebSocket and playback auth | 2h |
| **P0** | Information Disclosure | Unauthenticated /api/nodes, /api/endpoints, /api/peers/stats leak cluster topology | 4h |
| **P0** | Missing Rate Limits | POST /api/register-sfu and /api/select-sfu-node unprotected and unlimited | 3h |
| **P1** | CORS Misconfiguration | Global cors() with no allowlist equals asterisk | 1h |
| **P1** | Unauthenticated Endpoints | /api/health, /api/info, /api/stats/* expose internal metrics | 3h |

---

## Detailed Findings

### 1. JWT Tokens in Query Parameters (P0)

**Severity:** P0 (Authentication bypass risk + token exposure)  
**Location:**
- src/auth/playbackAuth.js:107 - Playback tokens via req.query.token
- src/chat/chatWsServer.js:18 - Chat tokens via query.token

**Attack Scenario:**
GET /api/channels/arn/hls/playlist.m3u8?token=eyJhbGc...
Token is exposed in browser history, server logs, HTTP Referer header, proxy logs.

**Root Cause:** Query parameters are logged by default; Bearer headers are the standard.

**Recommended Fix:**
- Migrate to Authorization: Bearer header
- Accept ?token= as fallback only with one-time-use flag
- Document chat/playback clients to use headers

**Effort:** 2h  
**Priority:** Ship immediately

---

### 2. Unauthenticated Cluster Topology Endpoints (P0)

**Severity:** P0 (Information disclosure + cluster reconnaissance)  
**Location:**
- src/handlers/api/index.js:506-546 - /api/nodes (unprotected)
- src/handlers/api/index.js:556-566 - /api/endpoints (unprotected)
- src/handlers/api/index.js:675-683 - /api/peers/stats (unprotected)

**Attack Scenario:**
An attacker enumerates the entire SFU cluster topology and pod IPs.
Enables targeted DDoS on specific pods or discovery of internal network.

**Comparison:** /api/cluster/topology is correctly gated by adminAuth (Wave 7 fix), but these were missed.

**Recommended Fix:**
- Add adminAuth middleware to /api/nodes, /api/endpoints, /api/peers, /api/peers/stats
- Or gate behind OBSERVER_TOKEN tier (read-only, no mutations)

**Effort:** 4h  
**Priority:** Ship this week

---

### 3. Unprotected SFU Registration Endpoints (P0)

**Severity:** P0 (DoS via cluster poisoning)  
**Location:**
- src/handlers/api/index.js:386-404 - POST /api/register-sfu (unprotected)
- src/handlers/api/index.js:407-429 - POST /api/select-sfu-node (unprotected)

**Attack Scenario:**
Attacker floods /api/register-sfu with 1000 fake node registrations.
Clients get routed to non-existent pods, causing connection failures.

**Root Cause:** No ADMIN_TOKEN/OPS_TOKEN required; body parsed directly.

**Recommended Fix:**
- Gate both endpoints with opsAuth or new REGISTER_TOKEN
- Validate nodeId/port against internal allowlist
- Add rate limit: max 10 register calls per pod per minute

**Effort:** 3h  
**Priority:** Ship this week

---

### 4. Global CORS Allowlist (P1)

**Severity:** P1 (Pre-flight bypass)  
**Location:** src/core/WebServer.js:20 - this.app.use(cors())

**Attack Scenario:**
Any origin can make requests. Allows scanner enumeration of API surface.

**Root Cause:** cors() with no options defaults to asterisk.

**Recommended Fix:**
```javascript
this.app.use(cors({
  origin: process.env.CORS_ALLOWED_ORIGINS ? 
    process.env.CORS_ALLOWED_ORIGINS.split(',') : 
    ['http://localhost:5199'],
  credentials: false,
}));
```

**Effort:** 1h  
**Priority:** Ship this week

---

### 5. Unprotected Internal Metrics Endpoints (P1)

**Severity:** P1 (Operational intelligence leak)  
**Location:**
- src/handlers/api/index.js:321-323 - /api/router-rtp-capabilities (no auth)
- src/handlers/api/index.js:326-383 - /api/health (detailed system info, no auth)
- src/handlers/api/index.js:464-477 - /api/stats/* (metrics, no auth)
- src/handlers/api/index.js:480-496 - /api/info (streams, memory, uptime, no auth)
- src/handlers/api/index.js:503 - /api/producers (no auth)

**Attack Scenario:**
GET /api/health returns CPU%, memory%, connection count.
Attackers learn pod capacity and tailor DDoS timing.

**Comparison:** /api/metrics is correctly gated by adminAuth, but these were not.

**Recommended Fix:**
- Gate /api/health, /api/info, /api/stats/* with adminAuth
- Keep /api/router-rtp-capabilities and /api/ice-servers public

**Effort:** 3h  
**Priority:** Ship this week

---

### 6. Chat Token in WebSocket Query String (P1)

**Severity:** P1 (Token exposure in logs)  
**Location:** src/chat/chatWsServer.js:18 - extractToken(req, query)

**Issue:** Token visible in DevTools, server logs, proxy logs during handshake.

**Note:** Already falls back to Authorization: Bearer header (safe).

**Recommended Fix:**
- Deprecate query param; make header-only
- Update clients to use Sec-WebSocket-Protocol or custom header

**Effort:** 2h  
**Priority:** Medium

---

### 7. Missing Request Body Size Caps (P1)

**Severity:** P1 (Unbounded DoS on legacy endpoints)  
**Location:** src/handlers/api/index.js - Multiple deprecated routes lack limits

**Attack Scenario:**
POST 100MB JSON body to /api/rooms; pod consumes unbounded memory.

**Recommended Fix:**
- Apply default express.json({ limit: '4kb' }) to all JSON routes
- Document which endpoints need larger bodies (WHIP/WHEP SDP = 128kb)

**Effort:** 1h  
**Priority:** Low

---

### 8. Cognito Auth Bypass Flag in Non-Prod (P1)

**Severity:** P1 (Auth bypass, dev-only but risky if leaked)  
**Location:** src/handlers/api/index.js:308

**Issue:** If LVS_AUTH_BYPASS=true, Cognito checks are skipped.

**Recommended Fix:**
- Emit loud WARN log at startup if flag is set
- Never set this in shared environments

**Effort:** 1h  
**Priority:** Medium

---

## Summary Table — All Findings

| # | Category | Finding | Severity | File:Line | Time |
|----|----------|---------|----------|-----------|------|
| 1 | Token | JWT in query params | P0 | playbackAuth.js:107 | 2h |
| 2 | Info Disc. | Cluster topology leak | P0 | api/index.js:506-546 | 4h |
| 3 | DoS | SFU registration unauth | P0 | api/index.js:386-429 | 3h |
| 4 | CORS | Global allowlist | P1 | WebServer.js:20 | 1h |
| 5 | Info Disc. | Metrics endpoints | P1 | api/index.js:464-503 | 3h |
| 6 | Token | Chat WS token query | P1 | chatWsServer.js:18 | 2h |
| 7 | DoS | Body size limits | P1 | api/index.js | 1h |
| 8 | Auth | Cognito bypass log | P1 | api/index.js:308 | 1h |

---

## Top-5 to Ship This Week

### 1. JWT in Query Params (P0, 2h) — THE ONE PRIORITY
**Why:** Tokens in browser history and logs breaks auth model fundamentally.  
**Action:** Migrate playback and chat to Bearer headers; deprecate query params.

### 2. Cluster Topology Disclosure (P0, 4h)
**Why:** Gives attackers full SFU map for reconnaissance and targeted attacks.  
**Action:** Add adminAuth to /api/nodes, /api/endpoints, /api/peers/stats.

### 3. SFU Registration DoS (P0, 3h)
**Why:** Trivial cluster poisoning vector.  
**Action:** Gate /api/register-sfu with opsAuth; validate nodeId membership.

### 4. CORS Allowlist (P1, 1h)
**Why:** Increases scanner surface and API reconnaissance.  
**Action:** Add CORS_ALLOWED_ORIGINS env var.

### 5. Metrics Leakage (P1, 3h)
**Why:** CPU/memory/connection data aids attacker planning.  
**Action:** Gate /api/health and /api/stats/* with adminAuth.

---

**Audit Date:** 2026-06-13  
**Next Review:** Wave 9 (4 weeks)
