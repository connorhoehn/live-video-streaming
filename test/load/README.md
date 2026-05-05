# Sustained Load Test Harness

HTTP-level load test for WHIP/WHEP signaling endpoints. Validates server capacity
at 50 publishers × 500 viewers (IVS-parity target) without browser overhead.

## Usage

```bash
# Default: 5 publishers × 50 viewers (quick smoke test)
node test/load/run.js

# Full IVS-parity target
LOAD_PUBLISHERS=50 LOAD_VIEWERS=500 node test/load/run.js

# Against remote cluster
BASE_URL=https://sfu.example.com node test/load/run.js

# Custom soak duration (default 60s)
SOAK_DURATION_S=600 node test/load/run.js
```

## What it measures

- **WHIP signaling latency** (time to 201 response with SDP answer)
- **WHEP signaling latency** (time to 201 response with SDP answer)
- **Time-to-first-frame proxy** (transport creation + consumer binding)
- **Memory & connection pressure** via /api/health polling
- **Error rate** under load (4xx, 5xx, timeouts)
- **P50/P95/P99** latency percentiles

## Architecture

Pure Node.js HTTP — no browser, no WebRTC data plane. Tests the signaling
and transport creation path which is the server-side bottleneck. Real media
delivery is validated separately by the Playwright E2E test.
