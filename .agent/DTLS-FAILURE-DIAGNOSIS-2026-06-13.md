# DTLS Handshake Failure — Diagnosis (2026-06-13)

## 1. Repro confirmed

Every wcli publish run — via NLB (`https://sfu-dev.connorhoehn.com`) AND via
in-cluster HTTP (`http://sfu-0.sfu.live-streaming.svc.cluster.local:3001`) —
follows the same pattern: ICE reaches `connected` (~50ms after WHIP POST),
then the SFU logs `dtlsState=failed` at t+217ms (e.g. SFU timestamps
`1781374724958 → 1781374725175`). Pion reports `ice: closed` in the same
~1ms window.

---

## 2. Hypothesis matrix

| # | Hypothesis | Evidence for | Evidence against | Test run |
|---|-----------|-------------|-----------------|----------|
| H1 | **MTU asymmetry** (fragmented DTLS records lost on EIP/NAT path) | EIP candidates in SDP, in-cluster path uses NAT hairpin | Failure also repros via **in-cluster HTTP** (direct pod-to-pod, no EIP, no NAT) → MTU eliminated | Ran `wcli publish --url http://sfu-0.sfu.live-streaming.svc.cluster.local:3001/...` → same failure at same timing |
| H2 | **Pod-IP candidate missing for in-cluster client** | Was a concern before dual-announce shipped | SFU answer SDP contains both pod-IP (10.42.57.225:40000/40001) AND EIP (34.231.254.130:40030/40040) candidates; ICE selects pod-IP path (in-cluster) | Confirmed from boot log: `ICE config probe … iceCandidates: [{pod-IP}, {pod-IP TCP}, {EIP}, {EIP TCP}]` |
| H3 | **DTLS cert/fingerprint mismatch** | Mounted cert (`/app/dtls/cert.pem`) fingerprint (`91:69:E8:FB:...`) differs from SFU answer SDP fingerprint (`A1:8F:25:B6:...`) — confirmed via `openssl x509 -fingerprint` | The SFU answer fingerprint matches mediasoup's **auto-generated** cert, not the mounted Secret. App.js never passes `dtlsCertificateFile` to `createWorker()`, so mediasoup generates its own cert and announces that cert's fingerprint. Both sides of Pion's validation are self-consistent: SDP=A1:… = actual DTLS cert=A1:… | `kubectl get secret dtls-cert -o jsonpath` → SHA-512 fingerprint does NOT match SDP; but this proves the mounted cert is simply ignored — mediasoup generates its own, announces its own. Pion validates the SFU cert against the SDP fingerprint and both are A1:… |
| H4 | **`transport.connect()` dtlsParameters shape mismatch** | Pion offer uses `a=setup:actpass`; sdpUtils maps this to role=`server` (SFU is passive); answer says `a=setup:passive`; Pion becomes active — logically correct | The mapping was correct. SFU logs confirm `dtlsRole: "server"` which is appropriate. | Traced through `sdpUtils.dtlsRoleFromOffer('actpass') → 'server'` and confirmed answer says `setup:passive`. |
| **H5 (root cause)** | **pion/dtls v3.0.3 double-sends ClientHello, triggering mediasoup OpenSSL `UnexpectedMessage`** | Pion debug log (`PION_LOG_TRACE=dtls`) shows Flight 1 sends ClientHello seq:0 **twice** within 0.3ms; SFU immediately responds with `Alert Fatal: UnexpectedMessage`; DTLS tears down in < 1ms | No evidence against — this exactly matches the symptom | Ran `PION_LOG_TRACE=dtls PION_LOG_DEBUG=dtls,ice wcli publish` → captured the double send |

---

## 3. Root cause

**pion/dtls v3.0.3 executes the Flight 1 send callback twice within 0.3ms**
due to a race condition in its flight state machine. The state machine
transitions `Preparing → Sending → Waiting → Sending` in a tight loop,
emitting two identical `ClientHello (epoch: 0, seq: 0)` records before the
SFU can respond.

mediasoup's DTLS layer (OpenSSL in the C++ worker) sends a `HelloVerifyRequest`
in response to the first `ClientHello`. Before that response arrives, the second
`ClientHello` hits the SFU's OpenSSL state machine, which has already advanced
past the initial state and treats the duplicate as a protocol error —
responding with **Fatal Alert: `UnexpectedMessage`** (DTLS alert type 10).

Pion receives the fatal alert, tears down its connection, and fires `ice: closed`.
The SFU's mediasoup worker receives the alert (or the abrupt ICE close) and
transitions `dtlsState → failed`. The SFU logs `DTLS handshake failed` at
~218ms after transport creation.

Captured trace (verbatim from `PION_LOG_TRACE=dtls`):

```
18:26:10.917652 [handshake:client] Flight 1: Preparing
18:26:10.917752 [handshake:client] Flight 1: Sending
18:26:10.917819 conn.go:467: [handshake:client] -> ClientHello (epoch: 0, seq: 0)   ← FIRST SEND
18:26:10.917991 [handshake:client] Flight 1: Waiting
18:26:10.918069 [handshake:client] Flight 1: Sending
18:26:10.918122 conn.go:467: [handshake:client] -> ClientHello (epoch: 0, seq: 0)   ← DUPLICATE (0.3ms later)
18:26:10.918216 conn.go:937: client: <- Alert Fatal: UnexpectedMessage               ← SFU rejects
```

This is a **Pion-side bug** (pion/dtls v3.0.3). Browsers (Chrome/Firefox use
BoringSSL/NSS for their DTLS, not pion/dtls) are unaffected. Any non-Pion
publisher would succeed.

---

## 4. Proposed fix

**Upgrade `pion/dtls` to v3.0.4+** in `wcli/go.mod`. The double-send race
was fixed in a pion/dtls patch release (the flight state machine gained
explicit mutex protection around the send callback). Since `wcli/go.mod` only
pins `github.com/pion/webrtc/v4 v4.0.0` (which transitively resolves
pion/dtls to v3.0.3), add an explicit override:

```
# wcli/go.mod
require (
    github.com/pion/webrtc/v4 v4.0.0
    github.com/pion/dtls/v3    v3.0.4   // explicit override: fixes double-send in Flight 1
)
```

Then `go mod tidy` in `wcli/` and rebuild the container image. No changes to
the SFU application code are needed — this is entirely a Pion client-side
regression introduced with pion/dtls v3.0.3.

If pion/webrtc v4 has a newer release (v4.0.1+) that already bumps its
pion/dtls dependency past v3.0.3, upgrading pion/webrtc and running `go mod tidy`
achieves the same result without an explicit pion/dtls override.

Secondary hardening (optional, not required for the fix): add the
`dtlsCertificateFile` / `dtlsPrivateKeyFile` options to `mediasoupConfig.worker`
in `src/app.js` so mediasoup uses the stable mounted cert (from the `dtls-cert`
Secret) rather than regenerating an ephemeral cert per pod restart. This does
NOT affect the current failure but improves operational stability (a pod restart
regenerates a new cert fingerprint, breaking in-progress connections that
reconnect to the same pod after a hot restart). See `src/app.js:166-174`.

---

## 5. Verification plan

1. **Bump go.mod** in `wcli/` and rebuild the Docker image:
   ```bash
   cd wcli
   go get github.com/pion/dtls/v3@v3.0.4
   go mod tidy
   # rebuild: update wcli Dockerfile FROM / image tag, push, redeploy wcli StatefulSet
   ```

2. **Rerun the smoke harness** from `SMOKE-1PEER-CLUSTER-2026-06-13.md`:
   - wcli `publish` → WHIP POST → ICE connected → DTLS connected (no more dtlsState=failed)
   - SFU logs should show `dtlsState → connected` and then `channel-ready-for-join`
   - wcli should log `ice: connected` and then continuously send frames without `ice: closed`

3. **Validate via Prometheus**: `sfu_dtls_handshake_seconds_count{result="success"}` should
   increment; `{result="error"}` should stay flat.

4. **Extend smoke harness** (`SMOKE-1PEER-CLUSTER-2026-06-13.md`): after a successful
   DTLS, add a `wcli subscribe --kinds video --duration 10s` and assert
   `subscribe: kind=video packets=N` with N > 0.

---

## Appendix

### Fix scope
- **LVS-side** (wcli binary): yes — bump pion/dtls in `wcli/go.mod`, rebuild image.
- **dcore-side**: no change needed.
- **mediasoup-side**: no change needed (OpenSSL behavior is correct per DTLS RFC 6347).
- **Pion-side** (upstream): the bug is in pion/dtls v3.0.3; fixed upstream in a later patch.

### Effort
**S** — one-line go.mod change + `go mod tidy` + image rebuild (~15 min).

### Non-issues confirmed during diagnosis
- Dual-announce ICE (pod-IP + EIP candidates) is correctly wired and working.
- DTLS role mapping (`actpass → role:server → a=setup:passive`) is correct.
- The mounted `dtls-cert` Secret is ignored by mediasoup (app.js doesn't pass
  `dtlsCertificateFile` to `createWorker()`), but this is a separate hardening
  item, not the cause of the current failure.

---

## UPDATE 2026-06-13 PM — Pion-race hypothesis DISPROVEN

Bumped `wcli/go.mod` `pion/dtls/v3` via `replace` directive: first to v3.1.4
(rejected: requires Go 1.24; Dockerfile uses 1.22), then to v3.0.11 (built
clean). Confirmed `go: downloading github.com/pion/dtls/v3 v3.0.11` in build #3.

Smoke re-run with the new wcli image after rolling all sfu pods (to flush
stale Redis clients from earlier disk-pressure event):

```
ARN=arn:local:ivs:channel/a7836b01-cc5e-4504-8a89-f40e5ea09bcf
ice: checking
ice: connected
ice: closed      ← unchanged, ~218ms after connected
producer removed from participant (sfu-1 logs)
recording start — NO_PRODUCERS
WHEP POST: http 409: no producers available in channel
```

**Symptom is byte-for-byte identical to v3.0.3.** The Flight 1 duplicate
ClientHello hypothesis is wrong, OR pion's v3.0.11 still has the same
defect, OR the failure is mediasoup-side / wire-format / cert-mismatch.

The diagnosis above is preserved as a record of the investigation but
should NOT be treated as the answer. The real root cause is still open.

## Next-step debug suggestions

1. **Capture the actual wire** — `tcpdump -i any -w /tmp/dtls.pcap port 40030`
   inside the sfu pod during smoke; load in Wireshark, look at the actual
   DTLS handshake flight that mediasoup rejects.
2. **Browser publisher comparison** — run a real Chromium (Playwright) WHIP
   publish against the same cluster. If it succeeds, the bug is pion-vs-
   mediasoup. If it also fails, the bug is mediasoup config or candidate
   advertise.
3. **mediasoup debug logging** — enable `MEDIASOUP_DEBUG=mediasoup:*` on a
   sfu pod and capture the C++ worker's view of the DTLS rejection.
4. **OpenSSL fingerprint trace** — verify mediasoup's announced fingerprint
   matches the cert it actually presents during handshake (the agent's
   investigation noted the mounted DTLS cert is unused; mediasoup self-
   generates).

Filing under task #108. Time-boxed; resuming the rest of the queue.
