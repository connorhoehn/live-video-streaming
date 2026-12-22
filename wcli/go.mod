module github.com/local/wcli

go 1.24.0

require github.com/pion/webrtc/v4 v4.2.30

require (
	github.com/google/uuid v1.6.0 // indirect
	github.com/pion/datachannel v1.6.4 // indirect
	github.com/pion/dtls/v3 v3.1.16 // indirect
	github.com/pion/ice/v4 v4.4.10 // indirect
	github.com/pion/interceptor v0.1.53 // indirect
	github.com/pion/logging v0.2.4 // indirect
	github.com/pion/mdns/v2 v2.2.2 // indirect
	github.com/pion/randutil v0.1.0 // indirect
	github.com/pion/rtcp v1.2.21 // indirect
	github.com/pion/rtp v1.10.6 // indirect
	github.com/pion/sctp v1.12.3 // indirect
	github.com/pion/sdp/v3 v3.0.20 // indirect
	github.com/pion/srtp/v3 v3.1.3 // indirect
	github.com/pion/stun/v4 v4.0.1 // indirect
	github.com/pion/transport/v4 v4.0.1 // indirect
	github.com/pion/transport/v5 v5.1.7 // indirect
	github.com/pion/turn/v5 v5.1.4 // indirect
	github.com/wlynxg/anet v0.0.5 // indirect
	golang.org/x/crypto v0.48.0 // indirect
	golang.org/x/net v0.50.0 // indirect
	golang.org/x/sys v0.41.0 // indirect
	golang.org/x/time v0.14.0 // indirect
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
