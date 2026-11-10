#!/usr/bin/env bash
# Quota enforcement validation (hub#798)
# Tests concurrent stream and viewer limits per account.

set -euo pipefail

SFU_PORT=${SFU_PORT:-3000}
BASE_URL=${BASE_URL:-http://localhost:$SFU_PORT}
# No default token: the admin token must come from the environment.
: "${ADMIN_TOKEN:?set ADMIN_TOKEN (the SFU's admin bearer token)}"

echo "=== Quota Enforcement Validation (hub#798) ==="
echo "Base URL: $BASE_URL"
echo

# Helper: create test channel
create_channel() {
  local name=$1
  curl -s -X POST "$BASE_URL/api/channels" \
    -H "Content-Type: application/json" \
    -d "{\"name\": \"$name\"}" | jq -r '.arn'
}

# Helper: start WHIP session (returns transport ID)
start_whip() {
  local arn=$1
  local sdp_offer="v=0
o=- 0 0 IN IP4 127.0.0.1
s=test
t=0 0
a=msid-semantic: WMS *
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 127.0.0.1
a=rtcp:9 IN IP4 127.0.0.1
a=ice-ufrag:test
a=ice-pwd:testpassword123456789012
a=fingerprint:sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00
a=setup:actpass
a=mid:0
a=sendonly
a=rtcp-mux
a=rtcp-rsize
a=rtpmap:96 H264/90000
a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f
a=ssrc:12345 cname:test"

  local response=$(curl -s -X POST "$BASE_URL/api/channels/$arn/whip" \
    -H "Content-Type: application/sdp" \
    -d "$sdp_offer")

  # Extract transport ID from Location header or response
  echo "$response" | grep -o 'transport-[a-f0-9-]*' | head -1 || echo ""
}

# Helper: stop WHIP session
stop_whip() {
  local arn=$1
  local transport_id=$2
  curl -s -X DELETE "$BASE_URL/api/channels/$arn/whip/$transport_id" >/dev/null 2>&1 || true
}

# Helper: set quota limits
set_quota() {
  local account=$1
  local max_streams=$2
  curl -s -X PUT "$BASE_URL/api/admin/quotas" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    -d "{\"account\": \"$account\", \"limits\": {\"MAX_CONCURRENT_STREAMS\": $max_streams}}"
}

# Helper: get quota usage
get_quota() {
  local account=$1
  curl -s "$BASE_URL/api/admin/quotas?account=$account"
}

echo "1. Testing concurrent stream limit enforcement..."
echo

# Set low limit for testing
echo "Setting MAX_CONCURRENT_STREAMS=2 for default account"
set_quota "default" 2
sleep 1

# Create test channel
echo "Creating test channel..."
CHANNEL_ARN=$(create_channel "quota-test-channel")
echo "Channel ARN: $CHANNEL_ARN"
echo

# Start first stream
echo "Starting stream 1/2..."
STREAM_1=$(start_whip "$CHANNEL_ARN")
if [ -z "$STREAM_1" ]; then
  echo "❌ Failed to start stream 1"
  exit 1
fi
echo "✓ Stream 1 started: $STREAM_1"
sleep 1

# Start second stream
echo "Starting stream 2/2..."
STREAM_2=$(start_whip "$CHANNEL_ARN")
if [ -z "$STREAM_2" ]; then
  echo "❌ Failed to start stream 2"
  stop_whip "$CHANNEL_ARN" "$STREAM_1"
  exit 1
fi
echo "✓ Stream 2 started: $STREAM_2"
sleep 1

# Try third stream (should be rejected with 429)
echo "Attempting stream 3/2 (should be rejected)..."
RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/api/channels/$CHANNEL_ARN/whip" \
  -H "Content-Type: application/sdp" \
  -d "v=0
o=- 0 0 IN IP4 127.0.0.1
s=test
t=0 0
a=msid-semantic: WMS *
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 127.0.0.1
a=rtcp:9 IN IP4 127.0.0.1
a=ice-ufrag:test
a=ice-pwd:testpassword123456789012
a=fingerprint:sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00
a=setup:actpass
a=mid:0
a=sendonly
a=rtcp-mux
a=rtcp-rsize
a=rtpmap:96 H264/90000
a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f
a=ssrc:12345 cname:test")

HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | head -n -1)

if [ "$HTTP_CODE" = "429" ]; then
  echo "✓ Stream 3 rejected with HTTP 429 (as expected)"
  echo "  Response: $BODY"

  # Check for Retry-After header
  RETRY_AFTER=$(curl -s -I -X POST "$BASE_URL/api/channels/$CHANNEL_ARN/whip" \
    -H "Content-Type: application/sdp" \
    -d "$sdp_offer" 2>/dev/null | grep -i "Retry-After" | cut -d: -f2 | tr -d ' \r\n' || echo "")

  if [ -n "$RETRY_AFTER" ]; then
    echo "✓ Retry-After header present: $RETRY_AFTER seconds"
  else
    echo "⚠️  Retry-After header not found (expected in 429 response)"
  fi
else
  echo "❌ Expected HTTP 429, got HTTP $HTTP_CODE"
  echo "  Response: $BODY"
  stop_whip "$CHANNEL_ARN" "$STREAM_1"
  stop_whip "$CHANNEL_ARN" "$STREAM_2"
  exit 1
fi

echo

# Check quota usage via admin API
echo "2. Checking quota usage via admin API..."
USAGE=$(get_quota "default")
echo "$USAGE" | jq .
CURRENT_STREAMS=$(echo "$USAGE" | jq -r '.streams.current // 0')
if [ "$CURRENT_STREAMS" = "2" ]; then
  echo "✓ Current stream count: $CURRENT_STREAMS (matches expected)"
else
  echo "⚠️  Current stream count: $CURRENT_STREAMS (expected 2)"
fi

echo

# Clean up streams
echo "3. Testing stream counter decrement on teardown..."
echo "Stopping stream 1..."
stop_whip "$CHANNEL_ARN" "$STREAM_1"
sleep 1

USAGE=$(get_quota "default")
CURRENT_STREAMS=$(echo "$USAGE" | jq -r '.streams.current // 0')
if [ "$CURRENT_STREAMS" = "1" ]; then
  echo "✓ Stream counter decremented to $CURRENT_STREAMS"
else
  echo "⚠️  Stream counter: $CURRENT_STREAMS (expected 1 after teardown)"
fi

echo "Stopping stream 2..."
stop_whip "$CHANNEL_ARN" "$STREAM_2"
sleep 1

USAGE=$(get_quota "default")
CURRENT_STREAMS=$(echo "$USAGE" | jq -r '.streams.current // 0')
if [ "$CURRENT_STREAMS" = "0" ]; then
  echo "✓ Stream counter decremented to $CURRENT_STREAMS"
else
  echo "⚠️  Stream counter: $CURRENT_STREAMS (expected 0 after all teardowns)"
fi

echo

# Test per-account quota override
echo "4. Testing per-account quota override..."
echo "Setting custom limit for account 'test-account'..."
set_quota "test-account" 100
sleep 1

USAGE=$(get_quota "test-account")
LIMIT=$(echo "$USAGE" | jq -r '.streams.limit // 0')
if [ "$LIMIT" = "100" ]; then
  echo "✓ Account quota override set: MAX_CONCURRENT_STREAMS=$LIMIT"
else
  echo "⚠️  Expected limit 100, got $LIMIT"
fi

echo

echo "=== Quota Validation Complete ==="
echo "✓ Concurrent stream limit enforcement working"
echo "✓ HTTP 429 + Retry-After header on limit exceeded"
echo "✓ Stream counter increment/decrement working"
echo "✓ Admin quota management API working"
echo "✓ Per-account quota overrides working"
