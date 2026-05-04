FROM mwader/static-ffmpeg:7.1 AS ffmpeg

# ---------------------------------------------------------------------------
# UI stage: build the React SPA (ui/) into static assets that the SFU's
# express server serves at /ui/*. Multi-stage so node_modules for the SPA
# never make it into the runtime image.
# ---------------------------------------------------------------------------
FROM node:20-bullseye AS ui-build
WORKDIR /ui
# Copy manifests first for cache-friendly installs.
COPY ui/package*.json ./
RUN NODE_TLS_REJECT_UNAUTHORIZED=0 npm install --no-audit --no-fund
# Now copy the rest of the SPA source and build it. vite.config.ts pins
# base: '/ui/' so all asset URLs are correctly prefixed.
COPY ui/ ./
RUN npm run build

FROM node:20-bullseye

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip make g++ \
  && rm -rf /var/lib/apt/lists/*

# Use static ffmpeg 7.1 instead of the bullseye 4.x package — needed for
# LL-HLS partial-segment options, modern HLS muxer flags, and ABR ladders.
COPY --from=ffmpeg /ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg /ffprobe /usr/local/bin/ffprobe

WORKDIR /app

COPY package*.json ./
RUN NODE_TLS_REJECT_UNAUTHORIZED=0 npm install --omit=dev --no-audit --no-fund

COPY config.json ./
COPY src ./src
COPY scripts ./scripts
COPY public ./public

# React SPA — built in the ui-build stage above. Served by express at /ui/*.
COPY --from=ui-build /ui/dist ./public/ui

EXPOSE 3001 4000 2020 1935

ENV NODE_ENV=production

CMD ["node", "src/server.js"]
