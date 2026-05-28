FROM mwader/static-ffmpeg:7.1 AS ffmpeg

# ---------------------------------------------------------------------------
# UI stage: build the React SPA (ui/) into static assets that the SFU's
# express server serves at /ui/*. Multi-stage so node_modules for the SPA
# never make it into the runtime image.
# ---------------------------------------------------------------------------
FROM node:20-bookworm AS ui-build
COPY proxy-ca.pem /usr/local/share/ca-certificates/proxy-ca.crt
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
RUN npm install -g npm@latest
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
RUN sed -i 's|file:../../ui-components|file:/ui-components|' package.json \
    && rm -f package-lock.json \
    && npm install --no-audit --no-fund \
    && ln -s /ui/node_modules /ui-components/node_modules
# Now copy the rest of the SPA source and build it. vite.config.ts pins
# base: '/ui/' so all asset URLs are correctly prefixed.
COPY ui/ ./
RUN npm run build

FROM node:20-bookworm

# Trust the network's intercepting proxy CA so npm and mediasoup's
# Python/meson build can reach GitHub and PyPI.
COPY proxy-ca.pem /usr/local/share/ca-certificates/proxy-ca.crt
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
ENV REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt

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
# Scripts run intentionally:
#  - mediasoup's postinstall builds the native worker (needs python3+g+make,
#    installed above).
#  - distributed-core's `prepare` is guarded by `test -f dist/index.js` and
#    short-circuits because the tag commits a built dist/, so no tsc needed.
RUN --mount=type=ssh npm ci --omit=dev --no-audit --no-fund

COPY config.json ./
COPY src ./src
RUN find src -name '*.js' -exec node --check {} +
COPY scripts ./scripts
COPY public ./public

# React SPA — built in the ui-build stage above. Served by express at /ui/*.
COPY --from=ui-build /ui/dist ./public/ui

EXPOSE 3001 4000 2020 1935

ENV NODE_ENV=production

CMD ["node", "src/server.js"]
