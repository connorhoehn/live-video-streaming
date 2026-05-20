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

# distributed-core is a local file dep (file:../distributed-core).
# Copy it into the build context, then install the main app's deps which
# resolves the file: link. Finally symlink node_modules into distributed-core
# so its peer deps (redis) resolve from the app's install.
COPY distributed-core/ /distributed-core/

# Strip dcore's build scripts. npm v0.17.1+ runs `prepare` on file: deps
# even with --ignore-scripts; that script tries to run `tsc` which isn't
# in this slim runtime image. The pre-built dist/ ships in the rsync'd
# sibling, so we don't need (or want) `prepare` to fire here.
RUN node -e "const p=require('/distributed-core/package.json'); delete p.scripts; require('fs').writeFileSync('/distributed-core/package.json', JSON.stringify(p,null,2));"

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Symlink /app/node_modules into /distributed-core so its peer deps (redis,
# eventemitter3, etc.) resolve from the app's install tree.
RUN rm -rf /distributed-core/node_modules && ln -s /app/node_modules /distributed-core/node_modules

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
