FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app

LABEL core.distributed.dev/workload="my-service"
LABEL core.distributed.dev/api-version="0.1.0"
LABEL core.distributed.dev/owner="platform-team"

RUN addgroup -S app && adduser -S app -G app
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
USER app
EXPOSE 8080 9090
CMD ["node", "dist/index.js"]
