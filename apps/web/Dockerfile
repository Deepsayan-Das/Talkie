# ── Stage 1: Build Stage ──────────────────────────────────────────────────────
FROM node:22-alpine AS builder

WORKDIR /app

# Copy root package manifests and all workspace package manifests for npm workspace resolution
COPY package.json package-lock.json turbo.json ./
COPY apps/shared-utils/package.json ./apps/shared-utils/
COPY apps/api-gateway/package.json ./apps/api-gateway/
COPY apps/auth-service/package.json ./apps/auth-service/
COPY apps/user-service/package.json ./apps/user-service/
COPY apps/chat-service/package.json ./apps/chat-service/
COPY apps/file-service/package.json ./apps/file-service/
COPY apps/notification-service/package.json ./apps/notification-service/
COPY apps/key-service/package.json ./apps/key-service/
COPY apps/web/package.json ./apps/web/

# Install dependencies across all workspaces
RUN npm ci

# Copy source code
COPY apps/shared-utils ./apps/shared-utils
COPY apps/web ./apps/web

# Build Next.js web application
RUN npm run build --workspace=web

# ── Stage 2: Production Runner Stage ──────────────────────────────────────────
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# Security: Run as non-root user
USER node

# Copy standalone build assets
COPY --chown=node:node --from=builder /app/apps/web/public ./public
COPY --chown=node:node --from=builder /app/apps/web/.next/standalone ./
COPY --chown=node:node --from=builder /app/apps/web/.next/static ./.next/static

EXPOSE 3000

CMD ["node", "apps/web/server.js"]
