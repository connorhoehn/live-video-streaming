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
WORKDIR /ui
# Copy manifests first for cache-friendly installs.
COPY ui/package*.json ./
RUN npm install --no-audit --no-fund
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
    python3 python3-pip make g++ \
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
RUN cd /distributed-core && npm install --omit=dev --no-audit --no-fund --ignore-scripts

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund
RUN ln -sf /app/node_modules /distributed-core/node_modules

# Symlink /app/node_modules into /distributed-core so it can find peer deps.
# Must use rm -rf first because ln -sf fails if the target already exists as a directory.
RUN rm -rf /distributed-core/node_modules && ln -s /app/node_modules /distributed-core/node_modules

COPY config.json ./
COPY src ./src
COPY scripts ./scripts
COPY public ./public

# React SPA — built in the ui-build stage above. Served by express at /ui/*.
COPY --from=ui-build /ui/dist ./public/ui

EXPOSE 3001 4000 2020 1935

ENV NODE_ENV=production

CMD ["node", "src/server.js"]
