#!/bin/bash
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LOGFILE="${SCRIPT_DIR}/buildImgOutput.log"

main() {

# ── Detect the correct Docker binary ────────────────────────
# In WSL with Docker Desktop, "docker" and "docker.exe" point to
# different daemons with separate networks/images.  We must use
# the same binary for compose AND for build/run so everything
# lands on the same daemon and the talkie-net network is shared.
# Note: docker.exe version/info can hang in WSL, so we detect
# WSL via /proc/version and just check the binary exists.
if grep -qi microsoft /proc/version 2>/dev/null && command -v docker.exe &>/dev/null; then
  DOCKER="docker.exe"
  COMPOSE="docker.exe compose"
elif command -v docker &>/dev/null; then
  DOCKER="docker"
  COMPOSE="docker compose"
else
  echo "✗ No working Docker found"; exit 1
fi
echo "Using Docker binary: ${DOCKER}"

# Service name : port
SERVICES=(
  "api-gateway:3000"
  "auth-service:3001"
  "user-service:3002"
  "chat-service:3003"
  "file-service:3004"
  "notification-service:3005"
  "key-service:3006"
)

DOCKERHUB_USER="deepsayan1415x"
PASS_COUNT=0
FAIL_COUNT=0
FAILED_SERVICES=()

export BUILDKIT_PROGRESS=plain

echo ""
echo "══════════════════════════════════════════"
echo "→ Spinning up infrastructure..."
echo "══════════════════════════════════════════"
# Start dependencies and wait for them to be healthy before proceeding
$COMPOSE up -d --quiet-pull --wait || { echo "✗ Failed to start infrastructure"; exit 1; }
echo "✓ Infrastructure containers are ready and healthy:"
$COMPOSE ps


for entry in "${SERVICES[@]}"; do
  SERVICE="${entry%%:*}"
  PORT="${entry##*:}"
  IMAGE="${DOCKERHUB_USER}/talkie-${SERVICE}:test"
  DOCKERFILE="apps/${SERVICE}/Dockerfile"
  ENVFILE="apps/${SERVICE}/.env"
  CONTAINER="talkie-${SERVICE}-test"

  echo ""
  echo "══════════════════════════════════════════"
  echo "▶ ${SERVICE}"
  echo "══════════════════════════════════════════"

  if [ ! -f "$DOCKERFILE" ]; then
    echo "✗ SKIP — Dockerfile not found at ${DOCKERFILE}"
    FAIL_COUNT=$((FAIL_COUNT+1))
    FAILED_SERVICES+=("${SERVICE} (no Dockerfile)")
    continue
  fi

  # ── Build ──────────────────────────────────────────
  echo "→ Building..."
  if ! $DOCKER build --progress=plain -t "$IMAGE" -f "$DOCKERFILE" . ; then
    echo "✗ FAIL — build error"
    FAIL_COUNT=$((FAIL_COUNT+1))
    FAILED_SERVICES+=("${SERVICE} (build failed)")
    continue
  fi

  # ── Run (detached) ────────────────────────────────
  echo "→ Starting container on port ${PORT}..."

  # Convert CRLF → LF in .env files to avoid trailing \r in values
  # Use a project-local temp dir (docker.exe can't access /tmp on WSL)
  ENV_ARGS=()
  if [ -f "$ENVFILE" ]; then
    mkdir -p .tmp-env
    ENVFILE_CLEAN=".tmp-env/.env.${SERVICE}"
    sed 's/\r$//' "$ENVFILE" > "$ENVFILE_CLEAN"
    ENV_ARGS=(--env-file "$ENVFILE_CLEAN")
  else
    echo "  (no .env found at ${ENVFILE}, running without it)"
  fi

  # Service-specific network overrides for Docker container-to-container communication
  OVERRIDE_ARGS=(
    --network talkie-net
    -e REDIS_HOST=redis_c
    -e REDIS_PORT=6379
    -e MONGO_URI="mongodb://mongo_c:27017/chat-app"
    -e RABBITMQ_URL="amqp://talkie-admin:admin%40rabbitmq@rabbitmq_c:5672"
  )

  if [ "$SERVICE" = "key-service" ]; then
    OVERRIDE_ARGS+=(-e DB_HOST=keys_postgres_c -e DB_PORT=5432)
  else
    OVERRIDE_ARGS+=(-e DB_HOST=postgres_c -e DB_PORT=5432)
  fi

  if [ "$SERVICE" = "file-service" ]; then
    OVERRIDE_ARGS+=(-e MINIO_ENDPOINT=minio-c -e MINIO_PORT=9000)
  fi

  $DOCKER rm -f "$CONTAINER" >/dev/null 2>&1  # clean up any leftover from a previous failed run

  # Note: --rm is removed so we can always capture logs from crashed containers
  $DOCKER run -d \
    -p "${PORT}:${PORT}" \
    --name "$CONTAINER" \
    "${ENV_ARGS[@]}" \
    "${OVERRIDE_ARGS[@]}" \
    "$IMAGE" >/dev/null

  # ── Health check ───────────────────────────────────
  echo "→ Checking http://localhost:${PORT}/healthcheck ..."
  HEALTHY=false
  for i in {1..20}; do
    if curl -sf "http://localhost:${PORT}/healthcheck" > /dev/null 2>&1; then
      HEALTHY=true
      break
    fi
    sleep 1
  done

  if [ "$HEALTHY" = true ]; then
    echo "✓ PASS — ${SERVICE} responded healthy"
    PASS_COUNT=$((PASS_COUNT+1))
  else
    echo "✗ FAIL — no healthy response (check logs below)"
    $DOCKER logs "$CONTAINER" --tail 30
    FAIL_COUNT=$((FAIL_COUNT+1))
    FAILED_SERVICES+=("${SERVICE} (health check failed)")
  fi

  # ── Cleanup: stop & remove container, remove image to save disk ─
  echo "→ Cleaning up..."
  $DOCKER stop "$CONTAINER" >/dev/null 2>&1
  $DOCKER rm -f "$CONTAINER" >/dev/null 2>&1
  $DOCKER rmi "$IMAGE" >/dev/null 2>&1
done

echo ""
echo "══════════════════════════════════════════"
echo "SUMMARY: ${PASS_COUNT} passed, ${FAIL_COUNT} failed"
if [ ${#FAILED_SERVICES[@]} -gt 0 ]; then
  echo "Failed services:"
  for f in "${FAILED_SERVICES[@]}"; do
    echo "  - ${f}"
  done
fi
echo "══════════════════════════════════════════"

# Final safety net: clean any dangling layers left behind
$DOCKER image prune -f >/dev/null 2>&1

# Clean temp env files
rm -rf .tmp-env 2>/dev/null

echo ""
echo "══════════════════════════════════════════"
echo "→ Shutting down infrastructure..."
echo "══════════════════════════════════════════"
$COMPOSE down

}

# Run main and redirect clean output to log file
main 2>&1 | tr -d '\r' | tee "$LOGFILE"