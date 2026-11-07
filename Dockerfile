# syntax=docker/dockerfile:1
FROM mwader/static-ffmpeg:7.1 AS ffmpeg

# Building behind a TLS-intercepting proxy: pass its CA as a BuildKit secret,
#   docker build --secret id=proxy_ca,src=/path/to/proxy-ca.pem .
# It is off by default. When given, only the network steps (npm, mediasoup's
# pip/meson build) see it, through a temporary bundle under /tmp; it is never
# written into a layer or the system trust store, so the shipped image trusts
# only the stock CAs. `with-proxy-ca` below is that wrapper.

# ---------------------------------------------------------------------------
# UI stage: build the React SPA (ui/) into static assets that the SFU's
# express server serves at /ui/*. Multi-stage so node_modules for the SPA
# never make it into the runtime image.
# ---------------------------------------------------------------------------
FROM node:20-bookworm AS ui-build
COPY hack/with-proxy-ca.sh /usr/local/bin/with-proxy-ca
RUN --mount=type=secret,id=proxy_ca,required=false \
    with-proxy-ca npm install -g npm@latest
# ui-components is a sibling repo; .ui-components/ is a stripped copy placed
# by the build system (Tiltfile local_resource) so the file: dep resolves.
COPY .ui-components/ /ui-components/
# Strip ui-components' prepare script — it runs `vite build && tsc`, which
# requires devDeps that aren't installed when ui-components is consumed as a
# file: dep. The rsync'd .ui-components/dist/ already contains the pre-built
# bundle, so we don't need (or want) prepare to fire. Same pattern as the
# distributed-core script-strip in stage-2 below.
RUN node -e "const p=require('/ui-components/package.json'); delete p.scripts; require('fs').writeFileSync('/ui-components/package.json', JSON.stringify(p,null,2));"
WORKDIR /ui
COPY ui/package*.json ./
# Rewrite the file: dep to point at /ui-components inside the container.
RUN --mount=type=secret,id=proxy_ca,required=false \
    sed -i 's|file:../../ui-components|file:/ui-components|' package.json \
    && rm -f package-lock.json \
    && with-proxy-ca npm install --no-audit --no-fund \
    && ln -s /ui/node_modules /ui-components/node_modules
# Now copy the rest of the SPA source and build it. vite.config.ts pins
# base: '/ui/' so all asset URLs are correctly prefixed.
COPY ui/ ./
RUN npm run build

FROM node:20-bookworm

COPY hack/with-proxy-ca.sh /usr/local/bin/with-proxy-ca

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip make g++ iptables \
  && rm -rf /var/lib/apt/lists/*

# Use static ffmpeg 7.1 instead of the bullseye 4.x package — needed for
# LL-HLS partial-segment options, modern HLS muxer flags, and ABR ladders.
COPY --from=ffmpeg /ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg /ffprobe /usr/local/bin/ffprobe

WORKDIR /app

# distributed-core installs from a github: pin in package.json (private repo).
# SSH agent forwarding (--mount=type=ssh) is required so npm can clone it.
# `git` + `openssh-client` are runtime requirements for the git+ssh: protocol;
# ssh-keyscan seeds the host key so cloning doesn't prompt for confirmation.
RUN apt-get update && apt-get install -y --no-install-recommends \
      git openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p -m 0700 /root/.ssh \
    && ssh-keyscan github.com >> /root/.ssh/known_hosts

COPY package*.json ./
# npm 10.x SIGSEGVs preparing github: pinned deps under qemu (amd64 build on
# arm64 host). Upgrading to npm 11 fixes the prepare-step crash. Safe upgrade
# — only the install tool changes; the resolved package set is identical.
RUN --mount=type=secret,id=proxy_ca,required=false \
    with-proxy-ca npm install -g npm@11
# npm normalizes `github:` deps to `git+ssh://git@github.com/...` in the
# lockfile. The dcore + event-catalog deps are private repos so the
# buildkit pod needs HTTPS + a PAT. Rewrite SSH→HTTPS at the git layer
# and use a build-time secret with a GitHub PAT (pass via
# --secret id=gh-token,env=GH_TOKEN). Local devs still get SSH because
# their git config wins there.
RUN git config --global --add url."https://github.com/".insteadOf "ssh://git@github.com/" \
 && git config --global --add url."https://github.com/".insteadOf "git@github.com:"
# Scripts run intentionally:
#  - mediasoup's postinstall builds the native worker (needs python3+g+make,
#    installed above).
#  - distributed-core's `prepare` is guarded by `test -f dist/index.js` and
#    short-circuits because the tag commits a built dist/, so no tsc needed.
RUN --mount=type=secret,id=gh-token \
    --mount=type=secret,id=proxy_ca,required=false \
    git config --global credential.helper '!f() { echo "username=x-access-token"; echo "password=$(cat /run/secrets/gh-token)"; }; f' \
 && with-proxy-ca npm ci --omit=dev --no-audit --no-fund \
 && git config --global --unset credential.helper

COPY config.json ./
COPY src ./src
RUN find src -name '*.js' -exec node --check {} +
COPY scripts ./scripts
COPY public ./public

# React SPA — built in the ui-build stage above. Served by express at /ui/*.
# EKS smoke build skips ui-build because realtime-modules sibling isn't
# staged in the build context. Restore by COPY --from=ui-build once the
# ui-build stage gets a realtime-modules rsync analogous to .ui-components/.
RUN mkdir -p ./public/ui && \
    echo '<!doctype html><html><body><h1>SFU admin UI disabled in EKS image</h1><p>Use kubectl port-forward + Prometheus.</p></body></html>' > ./public/ui/index.html

EXPOSE 3001 4000 2020 1935

ENV NODE_ENV=production

CMD ["node", "src/server.js"]
