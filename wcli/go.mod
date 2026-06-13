module github.com/local/wcli

go 1.22

require (
	github.com/pion/webrtc/v4 v4.0.0
)

// Force pion/dtls/v3 above v3.0.3 — that release has a race in Flight 1 that
// emits duplicate ClientHello (epoch=0, seq=0) packets within 0.3ms, which
// mediasoup's OpenSSL DTLS server rejects with a Fatal Alert (UnexpectedMessage),
// killing 1-peer cluster smoke 100% of the time (.agent/DTLS-FAILURE-DIAGNOSIS-2026-06-13.md).
// Using `replace` instead of `require` because `go mod tidy` prunes plain
// requires when no wcli source directly imports dtls (it's transitive via
// pion/webrtc/v4 v4.0.0 → pion/dtls/v3 v3.0.3).
// (Tried v3.1.4 — requires Go 1.24+; Dockerfile.wcli uses 1.22, so pinning
// v3.0.11 — latest in v3.0.x line, still compatible with Go 1.22.)
replace github.com/pion/dtls/v3 => github.com/pion/dtls/v3 v3.0.11
