# ── Stage 1: build the React client ──────────────────────────────────────────
FROM node:20-alpine AS builder
WORKDIR /app

# Root package.json is required — server has a "file:.." workspace dep on it
COPY package.json package-lock.json* ./

COPY client/package.json client/package-lock.json* ./client/
RUN npm ci --prefix client

COPY client/ ./client/

# Optional: override the WebSocket URL baked into the client bundle.
# Defaults to window.location.hostname:8080 at runtime (no arg needed for standard setups).
ARG VITE_WS_URL
ENV VITE_WS_URL=$VITE_WS_URL

RUN npm run build --prefix client

# ── Stage 2: production server ────────────────────────────────────────────────
FROM node:20-alpine AS production
WORKDIR /app

COPY package.json ./
COPY server/package.json server/package-lock.json* ./server/
RUN npm install --prefix server --omit=dev

COPY server/ ./server/
COPY --from=builder /app/client/dist ./client/dist

ENV NODE_ENV=production \
    WS_PORT=8080 \
    WS_HOST=0.0.0.0 \
    CONFIG_PATH=/data/config.json

# Persisted settings (GUI-saved mixer host). Created here and owned by the unprivileged
# `node` user so a fresh named volume mounted at /data inherits that ownership.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

# All ports are > 1024, so no root privileges are needed
USER node

# Run with: -p 5004:5004/udp -p 5005:5005/udp so the X-Touch can reach us
EXPOSE 8080
EXPOSE 5004/udp
EXPOSE 5005/udp

# Alpine has busybox wget, not curl
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${WS_PORT}/health" || exit 1

CMD ["node", "server/index.js"]
