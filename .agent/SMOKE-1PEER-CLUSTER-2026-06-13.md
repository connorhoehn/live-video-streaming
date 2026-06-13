# 1-Peer Cluster Smoke — Wiring + Findings (2026-06-13)

Task #48: "End-to-end smoke: 1-peer hangout against cluster NLB"

## Smoke harness (works, reproducible)

```bash
WCLI=$(kubectl get pods -n live-streaming -l app=wcli -o jsonpath='{.items[0].metadata.name}')
TOKEN=$(kubectl get secret admin-token -n live-streaming -o jsonpath='{.data.token}' | base64 -d)

# 1. Generate a 60s VP8 IVF in the wcli pod
kubectl exec -n live-streaming $WCLI -- ffmpeg -f lavfi \
  -i "testsrc=size=320x240:rate=15:duration=60" \
  -c:v libvpx -b:v 200k -deadline realtime -y /tmp/smoke60.ivf

# 2. Create channel via NLB
RESP=$(curl -sSk -X POST "https://sfu-dev.connorhoehn.com/api/channels" \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"name":"smoke","latencyMode":"LOW","type":"STANDARD"}')
CHARN=$(echo "$RESP" | python3 -c "import sys,json; print(json.load(sys.stdin)['arn'])")
SK=$(echo "$RESP"    | python3 -c "import sys,json; print(json.load(sys.stdin)['streamKey'])")
ARN_ENC=$(python3 -c "import urllib.parse; print(urllib.parse.quote('$CHARN', safe=''))")

# 3. WHIP publish (Pion-based wcli)
WHIP="https://sfu-dev.connorhoehn.com/api/channels/$ARN_ENC/whip"
kubectl exec -n live-streaming $WCLI -- /usr/local/bin/wcli publish \
  --url "$WHIP" --stream-key "$SK" --file /tmp/smoke60.ivf &

# 4. WHEP subscribe (after ICE connected)
WHEP="https://sfu-dev.connorhoehn.com/api/channels/$ARN_ENC/whep"
kubectl exec -n live-streaming $WCLI -- /usr/local/bin/wcli subscribe \
  --url "$WHEP" --kinds video --duration 15s
```

This wiring exercises: NLB ingress → ACME-signed TLS → `/api/channels` create →
WHIP signaling → mediasoup transport on cluster pod → ICE → DTLS → produce.

## What works

- Channel-create via NLB returns valid arn + streamKey
- WHIP exchange: client offer SDP → cluster pod accepts → returns answer with
  per-pod EIP candidates
- ICE: `ice: checking → ice: connected` (Pion in wcli pod can reach SFU's
  advertised EIP candidates via the NAT path)
- Producer registered on the owner pod (`producer registered to participant`)
- Mesh fan-out: producer pushed to sibling pods (`fanned out producer to sfu-X`)
- WHEP cross-pod 307 redirect with correct headers
  (`location: /api/proxy/sfu-X/api/channels/.../whep`, `x-sfu-owner: sfu-X`,
  CORS exposed-headers includes `Location`, `X-SFU-Node`)

## What blocks the green light

### Blocker A — DTLS handshake fails ~220ms after ICE connected

Repro every run, both via NLB and via in-cluster `http://sfu-0.sfu:3001`:

```
t=987034  transport "b37c4b3a" created
t=987035  transport connected (dtlsRole=server)
t=987039  producer "4d1c71a2" created
t=987252  dtlsState=failed, "DTLS handshake failed"
t=987253  transport auto-closed (reason: dtls-failed)
t=987253  producer closed (reason: transport-closed)
```

The Pion side reports `ice: closed` ~the same window — consistent with
peer-detected DTLS failure tearing down the ICE session.

**Hypotheses** (untested):
1. SFU advertises per-pod EIP candidates only. The wcli pod can reach the EIP
   via NAT for ICE STUN binding, but the asymmetric routing breaks DTLS path MTU
   discovery — fragmented DTLS records lost.
2. MTU mismatch between NLB → ingress-nginx → pod CNI → mediasoup UDP.
3. DTLS fingerprint mismatch — Pion's cert doesn't match what the SFU expects.

**Next steps to triage** (deferred):
- Compare `iceCandidates` in the WHIP answer against what's actually routable
  from the wcli pod's POV.
- Capture mediasoup transport diagnostics on the receiving side
  (`transport.getStats()`).
- Try a real browser publisher (Playwright + Chromium) — if browser works but
  Pion fails, it's a Pion-vs-mediasoup DTLS quirk, not cluster routing.
- Try MTU 1280 on the wcli pod's veth.

### Blocker B — Node ephemeral-storage pressure

EKS spot nodes hit disk-pressure during the smoke window. `sfu-2` evicted:

```
Warning  Evicted   pod/sfu-2
  The node was low on resource: ephemeral-storage.
  Threshold quantity: 2139512454, available: 1139068Ki.
```

Sources of disk growth: `/tmp/recordings/<arn>/<id>/recording_NNN.mp4`,
`/tmp/recordings/<arn>/<id>/ffmpeg.stderr.log`, `/tmp/thumbnails/<arn>.jpg`,
HLS segment dirs. Recording-GC runs (RECORDING_GC_ENABLED=true), but
ephemeral-storage budget per node is exhausted before GC fires.

**Next steps** (deferred):
- Raise node ephemeral-storage budget OR move recordings to a PVC.
- Add `ephemeral-storage` requests + limits to the sfu pod spec so kubelet
  schedules with disk awareness.
- Lower recording retention default in cluster (env: `LVS_RECORDING_LIST_MAX_ENTRIES`
  already capped, but on-disk recordings need a separate sweeper budget).

## Conclusion

Smoke harness is wired and reproducible. The data plane reaches DTLS but fails
the handshake — symptom consistent in two independent runs against two
different ingress paths. Disk pressure is a secondary blocker.

Filed as separate follow-up tasks to keep #48 closure honest: smoke is wired,
green-light is gated on Blocker A.
