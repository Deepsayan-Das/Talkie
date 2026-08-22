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

# Public runtime config is inlined by Next at build time, so it must be present
# as build args (see docker-compose.apps.yml).
ARG NEXT_PUBLIC_API_URL=http://localhost:3000
ARG NEXT_PUBLIC_SOCKET_URL=http://localhost:3003
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_SOCKET_URL=$NEXT_PUBLIC_SOCKET_URL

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

# Copy standalone build assets.
# In a monorepo, standalone output places the server at apps/web/server.js, and it
# resolves ./public and ./.next/static RELATIVE TO ITSELF — so both must land under
# apps/web/, not at the image root, or every asset 404s and the page renders blank.
COPY --chown=node:node --from=builder /app/apps/web/.next/standalone ./
COPY --chown=node:node --from=builder /app/apps/web/public ./apps/web/public
COPY --chown=node:node --from=builder /app/apps/web/.next/static ./apps/web/.next/static

EXPOSE 3000

CMD ["node", "apps/web/server.js"]
