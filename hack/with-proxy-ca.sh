#!/bin/sh
# Run a command trusting an optional build-time proxy CA.
#
# Used only inside Dockerfile RUN steps that mount the BuildKit secret
# `proxy_ca` (docker build --secret id=proxy_ca,src=proxy-ca.pem). With no
# secret this just execs the command. With one, it builds a temporary CA
# bundle (stock CAs + proxy CA) under /tmp, points Node, OpenSSL and pip at it
# for this one command, and deletes it afterwards — nothing reaches the
# image's trust store.
set -eu
CA=/run/secrets/proxy_ca
if [ ! -s "$CA" ]; then
  exec "$@"
fi
BUNDLE="$(mktemp /tmp/ca-bundle.XXXXXX)"
trap 'rm -f "$BUNDLE"' EXIT
cat /etc/ssl/certs/ca-certificates.crt "$CA" > "$BUNDLE"
NODE_EXTRA_CA_CERTS="$CA" SSL_CERT_FILE="$BUNDLE" REQUESTS_CA_BUNDLE="$BUNDLE" PIP_CERT="$BUNDLE" "$@"
