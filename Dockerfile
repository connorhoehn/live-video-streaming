FROM mwader/static-ffmpeg:7.1 AS ffmpeg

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
RUN npm install --omit=dev --no-audit --no-fund

COPY config.json ./
COPY src ./src
COPY scripts ./scripts
COPY public ./public

EXPOSE 3001 4000 2020 1935

ENV NODE_ENV=production

CMD ["node", "src/server.js"]
