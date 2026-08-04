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
COPY apps/notification-service ./apps/notification-service

# Build shared utilities and notification-service
RUN npm run build --workspace=@talkie/shared-utils
RUN npm run build --workspace=@talkie/notification-service

# Prune dev dependencies for production runtime
RUN npm prune --omit=dev

# ── Stage 2: Production Runner Stage ──────────────────────────────────────────
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3005

# Security: Run as non-root user
USER node

# Copy production node_modules and compiled output from builder
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/apps/shared-utils ./apps/shared-utils
COPY --chown=node:node --from=builder /app/apps/notification-service/dist ./dist
COPY --chown=node:node --from=builder /app/apps/notification-service/package.json ./package.json

EXPOSE 3005

CMD ["node", "dist/index.js"]
