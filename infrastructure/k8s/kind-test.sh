#!/bin/bash
# ═══════════════════════════════════════════════════════════════════════════════
# kind-test.sh — Build, deploy to Kind, verify, and cleanup
#
# This script is fully self-contained. Your friend just needs:
#   - Docker running
#   - kind installed  (https://kind.sigs.k8s.io/docs/user/quick-start/#installation)
#   - kubectl installed
#   - The .env files in place (root .env + apps/*/.env)
#
# Usage:
#   chmod +x infrastructure/k8s/kind-test.sh
#   ./infrastructure/k8s/kind-test.sh
#
# What it does:
#   1. Reads secrets from .env files (never from YAML — those are placeholders)
#   2. Builds Docker images for all 7 app services
#   3. Creates a Kind cluster called "talkie-test"
#   4. Loads images into the Kind cluster
#   5. Applies all K8s manifests + creates secrets from .env values
#   6. Waits for everything to be healthy
#   7. Runs health checks via port-forward
#   8. Prints a summary
#   9. Tears down the Kind cluster and removes all built images
# ═══════════════════════════════════════════════════════════════════════════════
set -uo pipefail

# ── Config ────────────────────────────────────────────────────────────────────
CLUSTER_NAME="talkie-test"
NAMESPACE="talkie"
DOCKERHUB_USER="deepsayan1415x"
IMAGE_TAG="latest"

SERVICES=(
  "api-gateway:3000"
  "auth-service:3001"
  "user-service:3002"
  "chat-service:3003"
  "file-service:3004"
  "notification-service:3005"
  "key-service:3006"
)

# Resolve paths relative to this script
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
K8S_DIR="$SCRIPT_DIR"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

BUILT_IMAGES=()
PASS_COUNT=0
FAIL_COUNT=0
FAILED_SERVICES=()

# ── Colors ────────────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

log_header()  { echo -e "\n${CYAN}══════════════════════════════════════════${NC}"; echo -e "${BOLD}$1${NC}"; echo -e "${CYAN}══════════════════════════════════════════${NC}"; }
log_success() { echo -e "${GREEN}✓${NC} $1"; }
log_fail()    { echo -e "${RED}✗${NC} $1"; }
log_info()    { echo -e "${YELLOW}→${NC} $1"; }

# ── Helper: read a value from a .env file ─────────────────────────────────────
# Usage: read_env "/path/to/.env" "KEY_NAME"
# Returns the value, stripping quotes and carriage returns.
read_env() {
  local file="$1" key="$2"
  if [ ! -f "$file" ]; then
    echo ""
    return
  fi
  grep "^${key}=" "$file" | head -1 | cut -d'=' -f2- | tr -d '\r' | sed "s/^['\"]//;s/['\"]$//"
}

# ── Cleanup function (always runs, even on error/Ctrl+C) ─────────────────────
cleanup() {
  log_header "CLEANUP"

  # Kill any leftover port-forward processes
  jobs -p 2>/dev/null | xargs -r kill 2>/dev/null

  # Delete Kind cluster
  if kind get clusters 2>/dev/null | grep -q "^${CLUSTER_NAME}$"; then
    log_info "Deleting Kind cluster '${CLUSTER_NAME}'..."
    kind delete cluster --name "$CLUSTER_NAME"
    log_success "Kind cluster deleted"
  else
    log_info "Kind cluster '${CLUSTER_NAME}' not found (already deleted or never created)"
  fi

  # Remove built images
  if [ ${#BUILT_IMAGES[@]} -gt 0 ]; then
    log_info "Removing built Docker images..."
    for img in "${BUILT_IMAGES[@]}"; do
      docker rmi "$img" >/dev/null 2>&1 && log_success "Removed $img" || log_info "Image $img already removed"
    done
  fi

  # Prune dangling layers
  docker image prune -f >/dev/null 2>&1

  log_success "Cleanup complete"
}
trap cleanup EXIT

# ── Preflight checks ─────────────────────────────────────────────────────────
log_header "PREFLIGHT CHECKS"

for cmd in docker kind kubectl; do
  if ! command -v "$cmd" &>/dev/null; then
    log_fail "$cmd is not installed. Please install it first."
    exit 1
  fi
  log_success "$cmd found: $(command -v "$cmd")"
done

if ! docker info >/dev/null 2>&1; then
  log_fail "Docker daemon is not running. Please start Docker first."
  exit 1
fi
log_success "Docker daemon is running"

# ── Verify .env files exist ───────────────────────────────────────────────────
log_header "VERIFY .ENV FILES"

ROOT_ENV="${REPO_ROOT}/.env"
if [ ! -f "$ROOT_ENV" ]; then
  log_fail "Root .env file not found at ${ROOT_ENV}"
  log_fail "Copy .env.example to .env and fill in your values."
  exit 1
fi
log_success "Root .env found"

MISSING_ENV=false
for entry in "${SERVICES[@]}"; do
  SERVICE="${entry%%:*}"
  ENV_FILE="${REPO_ROOT}/apps/${SERVICE}/.env"
  if [ ! -f "$ENV_FILE" ]; then
    log_fail "Missing: apps/${SERVICE}/.env"
    MISSING_ENV=true
  else
    log_success "Found: apps/${SERVICE}/.env"
  fi
done

if [ "$MISSING_ENV" = true ]; then
  log_fail "Some .env files are missing. Copy the .env.example files and fill in values."
  exit 1
fi

# ── Read secrets from .env files ──────────────────────────────────────────────
log_header "LOADING SECRETS FROM .ENV FILES"

# Root .env — shared infra credentials
PG_USER=$(read_env "$ROOT_ENV" "POSTGRES_USER")
PG_PASS=$(read_env "$ROOT_ENV" "POSTGRES_PASSWORD")
MINIO_USER=$(read_env "$ROOT_ENV" "MINIO_ROOT_USER")
MINIO_PASS=$(read_env "$ROOT_ENV" "MINIO_ROOT_PASSWORD")
RMQ_USER=$(read_env "$ROOT_ENV" "RABBITMQ_USER")
RMQ_PASS=$(read_env "$ROOT_ENV" "RABBITMQ_PASSWORD")
GRAFANA_PASS=$(read_env "$ROOT_ENV" "GRAFANA_PASSWORD")

# Construct K8s-specific RabbitMQ URL (URL-encode @ in password)
RMQ_PASS_ENCODED=$(echo "$RMQ_PASS" | sed 's/@/%40/g')
K8S_RABBITMQ_URL="amqp://${RMQ_USER}:${RMQ_PASS_ENCODED}@rabbitmq-service:5672"

# App service secrets (read from each app's .env)
AUTH_DB_USER=$(read_env "${REPO_ROOT}/apps/auth-service/.env" "DB_USER")
AUTH_DB_PASS=$(read_env "${REPO_ROOT}/apps/auth-service/.env" "DB_PASSWORD")
AUTH_JWT=$(read_env "${REPO_ROOT}/apps/auth-service/.env" "JWT_SECRET")

GW_JWT=$(read_env "${REPO_ROOT}/apps/api-gateway/.env" "JWT_SECRET")

USER_DB_USER=$(read_env "${REPO_ROOT}/apps/user-service/.env" "DB_USER")
USER_DB_PASS=$(read_env "${REPO_ROOT}/apps/user-service/.env" "DB_PASSWORD")
USER_JWT=$(read_env "${REPO_ROOT}/apps/user-service/.env" "JWT_SECRET")

CHAT_JWT=$(read_env "${REPO_ROOT}/apps/chat-service/.env" "JWT_SECRET")
CHAT_METERED_DOMAIN=$(read_env "${REPO_ROOT}/apps/chat-service/.env" "METERED_DOMAIN")
CHAT_METERED_KEY=$(read_env "${REPO_ROOT}/apps/chat-service/.env" "METERED_SECRET_KEY")

FILE_DB_USER=$(read_env "${REPO_ROOT}/apps/file-service/.env" "DB_USER")
FILE_DB_PASS=$(read_env "${REPO_ROOT}/apps/file-service/.env" "DB_PASSWORD")
FILE_MINIO_AK=$(read_env "${REPO_ROOT}/apps/file-service/.env" "MINIO_ACCESS_KEY")
FILE_MINIO_SK=$(read_env "${REPO_ROOT}/apps/file-service/.env" "MINIO_SECRET_KEY")

NOTIF_SMTP_USER=$(read_env "${REPO_ROOT}/apps/notification-service/.env" "SMTP_USER")
NOTIF_SMTP_PASS=$(read_env "${REPO_ROOT}/apps/notification-service/.env" "SMTP_PASS")

KEY_DB_USER=$(read_env "${REPO_ROOT}/apps/key-service/.env" "DB_USER")
KEY_DB_PASS=$(read_env "${REPO_ROOT}/apps/key-service/.env" "DB_PASSWORD")
KEY_JWT=$(read_env "${REPO_ROOT}/apps/key-service/.env" "JWT_SECRET")

log_success "All secrets loaded from .env files"

# ── Step 1: Build Docker images ──────────────────────────────────────────────
log_header "STEP 1: BUILD DOCKER IMAGES"

cd "$REPO_ROOT"

for entry in "${SERVICES[@]}"; do
  SERVICE="${entry%%:*}"
  IMAGE="${DOCKERHUB_USER}/talkie-${SERVICE}:${IMAGE_TAG}"
  DOCKERFILE="apps/${SERVICE}/Dockerfile"

  if [ ! -f "$DOCKERFILE" ]; then
    log_fail "SKIP — Dockerfile not found at ${DOCKERFILE}"
    FAIL_COUNT=$((FAIL_COUNT+1))
    FAILED_SERVICES+=("${SERVICE} (no Dockerfile)")
    continue
  fi

  log_info "Building ${SERVICE}..."
  if docker build -t "$IMAGE" -f "$DOCKERFILE" . >/dev/null 2>&1; then
    log_success "Built ${IMAGE}"
    BUILT_IMAGES+=("$IMAGE")
  else
    log_fail "Build failed for ${SERVICE} — retrying with visible output..."
    echo "--- Build output for ${SERVICE} ---"
    docker build -t "$IMAGE" -f "$DOCKERFILE" .
    echo "--- End build output ---"
    FAIL_COUNT=$((FAIL_COUNT+1))
    FAILED_SERVICES+=("${SERVICE} (build failed)")
  fi
done

if [ ${#BUILT_IMAGES[@]} -eq 0 ]; then
  log_fail "No images were built. Cannot proceed."
  exit 1
fi

log_success "Built ${#BUILT_IMAGES[@]}/${#SERVICES[@]} images"

# ── Step 2: Create Kind cluster (with ingress port mappings) ──────────────────
log_header "STEP 2: CREATE KIND CLUSTER"

if kind get clusters 2>/dev/null | grep -q "^${CLUSTER_NAME}$"; then
  log_info "Deleting existing Kind cluster '${CLUSTER_NAME}'..."
  kind delete cluster --name "$CLUSTER_NAME"
fi

# Kind config: map host ports 80/443 to the node so the NGINX ingress can
# receive traffic from outside the cluster.
KIND_CONFIG=$(cat <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    kubeadmConfigPatches:
      - |
        kind: InitConfiguration
        nodeRegistration:
          kubeletExtraArgs:
            node-labels: "ingress-ready=true"
    extraPortMappings:
      - containerPort: 80
        hostPort: 80
        protocol: TCP
      - containerPort: 443
        hostPort: 443
        protocol: TCP
EOF
)

log_info "Creating Kind cluster '${CLUSTER_NAME}' with ingress port mappings..."
echo "$KIND_CONFIG" | kind create cluster --name "$CLUSTER_NAME" --wait 60s --config -
log_success "Kind cluster created (ports 80/443 mapped to host)"

kubectl cluster-info --context "kind-${CLUSTER_NAME}" >/dev/null 2>&1
log_success "kubectl connected to kind-${CLUSTER_NAME}"

# ── Step 3: Install NGINX Ingress Controller ──────────────────────────────────
log_header "STEP 3: INSTALL NGINX INGRESS CONTROLLER"

log_info "Deploying NGINX ingress controller for Kind..."
kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/main/deploy/static/provider/kind/deploy.yaml

log_info "Waiting for ingress controller to be ready (timeout: 120s)..."
kubectl wait --namespace ingress-nginx \
  --for=condition=ready pod \
  --selector=app.kubernetes.io/component=controller \
  --timeout=120s
log_success "NGINX ingress controller is ready"

# ── Step 4: Load images into Kind ────────────────────────────────────────────
log_header "STEP 4: LOAD IMAGES INTO KIND"

for img in "${BUILT_IMAGES[@]}"; do
  log_info "Loading ${img}..."
  kind load docker-image "$img" --name "$CLUSTER_NAME"
  log_success "Loaded ${img}"
done

# ── Step 5: Apply K8s manifests ───────────────────────────────────────────────
log_header "STEP 5: APPLY K8S MANIFESTS"

# 5a. Namespace
log_info "Creating namespace..."
kubectl apply -f "${K8S_DIR}/namespace.yml"
log_success "Namespace '${NAMESPACE}' created"

# 5b. Infrastructure — apply non-secret manifests from YAML,
#     then create secrets from .env values via kubectl.
INFRA_DIRS=("postgres" "keys-postgres" "mongodb" "redis" "minio" "rabbitmq" "prometheus" "grafana")

for infra in "${INFRA_DIRS[@]}"; do
  infra_path="${K8S_DIR}/${infra}"
  if [ -d "$infra_path" ]; then
    log_info "Applying ${infra} (non-secret manifests)..."
    # Apply configmaps, services, statefulsets — skip secret.yml
    for f in "${infra_path}"/*.yml; do
      [ "$(basename "$f")" = "secret.yml" ] && continue
      kubectl apply -f "$f"
    done
    log_success "Applied ${infra}"
  fi
done

# 5c. Create infra secrets from .env values (NOT from placeholder YAML files)
log_info "Creating infrastructure secrets from .env values..."

kubectl create secret generic postgres-secret -n "$NAMESPACE" \
  --from-literal=POSTGRES_USER="$PG_USER" \
  --from-literal=POSTGRES_PASSWORD="$PG_PASS" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic keys-postgres-secret -n "$NAMESPACE" \
  --from-literal=POSTGRES_USER="$PG_USER" \
  --from-literal=POSTGRES_PASSWORD="$PG_PASS" \
  --from-literal=POSTGRES_DB="keys_db" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic minio-secret -n "$NAMESPACE" \
  --from-literal=MINIO_ROOT_USER="$MINIO_USER" \
  --from-literal=MINIO_ROOT_PASSWORD="$MINIO_PASS" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic rabbitmq-secret -n "$NAMESPACE" \
  --from-literal=RABBITMQ_DEFAULT_USER="$RMQ_USER" \
  --from-literal=RABBITMQ_DEFAULT_PASS="$RMQ_PASS" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic grafana-secret -n "$NAMESPACE" \
  --from-literal=GF_SECURITY_ADMIN_PASSWORD="$GRAFANA_PASS" \
  --dry-run=client -o yaml | kubectl apply -f -

log_success "Infrastructure secrets created"

# 5d. Wait for infra to be ready
log_info "Waiting for infrastructure pods to be ready (timeout: 180s)..."
for infra in "${INFRA_DIRS[@]}"; do
  # Map directory names to actual StatefulSet names
  case "$infra" in
    postgres)      SS_NAME="postgres-main" ;;
    keys-postgres) SS_NAME="keys-postgres" ;;
    *)             SS_NAME="$infra" ;;
  esac
  if kubectl get statefulset "$SS_NAME" -n "$NAMESPACE" >/dev/null 2>&1; then
    log_info "  Waiting for ${SS_NAME}..."
    kubectl rollout status statefulset/"$SS_NAME" -n "$NAMESPACE" --timeout=180s 2>/dev/null || \
      log_fail "  ${SS_NAME} did not become ready in time"
  fi
done

log_info "Giving infrastructure 10s to fully initialize..."
sleep 10

# 5e. Create application databases in postgres
log_info "Creating application databases in postgres..."
POSTGRES_POD=$(kubectl get pod -n "$NAMESPACE" -l app=postgres-main -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
if [ -n "$POSTGRES_POD" ]; then
  for db in auth_db users_db files_db; do
    kubectl exec -n "$NAMESPACE" "$POSTGRES_POD" -- psql -U "$PG_USER" -tc \
      "SELECT 1 FROM pg_database WHERE datname='${db}'" | grep -q 1 || \
    kubectl exec -n "$NAMESPACE" "$POSTGRES_POD" -- psql -U "$PG_USER" -c \
      "CREATE DATABASE ${db};" 2>/dev/null
    log_success "  Database '${db}' ready"
  done
fi

# 5f. Application services — apply non-secret manifests, then create secrets from .env
log_info "Applying application service manifests..."
APP_DIRS=("auth-service" "api-gateway" "user-service" "chat-service" "file-service" "notification-service" "key-service")

for app in "${APP_DIRS[@]}"; do
  app_path="${K8S_DIR}/${app}"
  if [ -d "$app_path" ]; then
    log_info "Applying ${app} (non-secret manifests)..."
    for f in "${app_path}"/*.yml; do
      [ "$(basename "$f")" = "secret.yml" ] && continue
      kubectl apply -f "$f"
    done
    log_success "Applied ${app}"
  fi
done

# 5g. Create app secrets from .env values
log_info "Creating application secrets from .env values..."

kubectl create secret generic auth-service-secret -n "$NAMESPACE" \
  --from-literal=DB_USER="$AUTH_DB_USER" \
  --from-literal=DB_PASSWORD="$AUTH_DB_PASS" \
  --from-literal=JWT_SECRET="$AUTH_JWT" \
  --from-literal=RABBITMQ_URL="$K8S_RABBITMQ_URL" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic api-gateway-secret -n "$NAMESPACE" \
  --from-literal=JWT_SECRET="$GW_JWT" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic user-service-secret -n "$NAMESPACE" \
  --from-literal=DB_USER="$USER_DB_USER" \
  --from-literal=DB_PASSWORD="$USER_DB_PASS" \
  --from-literal=JWT_SECRET="$USER_JWT" \
  --from-literal=RABBITMQ_URL="$K8S_RABBITMQ_URL" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic chat-service-secret -n "$NAMESPACE" \
  --from-literal=JWT_SECRET="$CHAT_JWT" \
  --from-literal=RABBITMQ_URL="$K8S_RABBITMQ_URL" \
  --from-literal=METERED_DOMAIN="$CHAT_METERED_DOMAIN" \
  --from-literal=METERED_SECRET_KEY="$CHAT_METERED_KEY" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic file-service-secret -n "$NAMESPACE" \
  --from-literal=DB_USER="$FILE_DB_USER" \
  --from-literal=DB_PASSWORD="$FILE_DB_PASS" \
  --from-literal=MINIO_ACCESS_KEY="$FILE_MINIO_AK" \
  --from-literal=MINIO_SECRET_KEY="$FILE_MINIO_SK" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic notification-service-secret -n "$NAMESPACE" \
  --from-literal=SMTP_USER="$NOTIF_SMTP_USER" \
  --from-literal=SMTP_PASS="$NOTIF_SMTP_PASS" \
  --from-literal=RABBITMQ_URL="$K8S_RABBITMQ_URL" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic key-service-secret -n "$NAMESPACE" \
  --from-literal=DB_USER="$KEY_DB_USER" \
  --from-literal=DB_PASSWORD="$KEY_DB_PASS" \
  --from-literal=JWT_SECRET="$KEY_JWT" \
  --from-literal=RABBITMQ_URL="$K8S_RABBITMQ_URL" \
  --dry-run=client -o yaml | kubectl apply -f -

log_success "Application secrets created"

# ── Step 6: Wait for app services to be ready ─────────────────────────────────
log_header "STEP 6: WAIT FOR APP SERVICES"

for entry in "${SERVICES[@]}"; do
  SERVICE="${entry%%:*}"
  log_info "Waiting for ${SERVICE}..."
  if kubectl rollout status deployment/"$SERVICE" -n "$NAMESPACE" --timeout=120s 2>/dev/null; then
    log_success "${SERVICE} is ready"
  else
    log_fail "${SERVICE} did not become ready"
    echo "--- Pod status ---"
    kubectl get pods -n "$NAMESPACE" -l "app=${SERVICE}" -o wide
    echo "--- Pod logs ---"
    kubectl logs -n "$NAMESPACE" -l "app=${SERVICE}" --tail=30 2>/dev/null
    echo "--- End ---"
  fi
done

# ── Step 6b: Apply Ingress ────────────────────────────────────────────────────
log_info "Applying ingress manifest..."
kubectl apply -f "${K8S_DIR}/ingress.yml"
log_success "Ingress applied"
sleep 3  # Give ingress controller time to pick up the rules

# ── Step 7: Health checks via port-forward ────────────────────────────────────
log_header "STEP 7: HEALTH CHECKS (port-forward)"

PASS_COUNT=0
FAIL_COUNT=0
FAILED_SERVICES=()

for entry in "${SERVICES[@]}"; do
  SERVICE="${entry%%:*}"
  PORT="${entry##*:}"
  LOCAL_PORT=$((PORT + 10000))

  log_info "Health checking ${SERVICE} on port ${LOCAL_PORT}..."

  kubectl port-forward -n "$NAMESPACE" "svc/${SERVICE}" "${LOCAL_PORT}:${PORT}" >/dev/null 2>&1 &
  PF_PID=$!
  sleep 2

  HEALTHY=false
  for i in {1..10}; do
    if curl -sf "http://localhost:${LOCAL_PORT}/healthcheck" >/dev/null 2>&1; then
      HEALTHY=true
      break
    fi
    sleep 1
  done

  kill "$PF_PID" >/dev/null 2>&1
  wait "$PF_PID" 2>/dev/null

  if [ "$HEALTHY" = true ]; then
    log_success "PASS — ${SERVICE} responded healthy"
    PASS_COUNT=$((PASS_COUNT+1))
  else
    log_fail "FAIL — ${SERVICE} health check failed"
    FAIL_COUNT=$((FAIL_COUNT+1))
    FAILED_SERVICES+=("$SERVICE")
  fi
done

# ── Step 8: Ingress health check ──────────────────────────────────────────────
log_header "STEP 8: INGRESS HEALTH CHECK"

log_info "Testing api-gateway via ingress (http://api.talkie.local → localhost:80)..."

# curl with Host header to simulate DNS resolution to api.talkie.local
INGRESS_HEALTHY=false
for i in {1..15}; do
  if curl -sf -H "Host: api.talkie.local" "http://localhost:80/healthcheck" >/dev/null 2>&1; then
    INGRESS_HEALTHY=true
    break
  fi
  sleep 2
done

if [ "$INGRESS_HEALTHY" = true ]; then
  log_success "PASS — Ingress routing to api-gateway works!"
  PASS_COUNT=$((PASS_COUNT+1))
else
  log_fail "FAIL — Ingress health check failed (this may be a Kind/network issue, services themselves may still be fine)"
  FAIL_COUNT=$((FAIL_COUNT+1))
  FAILED_SERVICES+=("ingress")
  echo "--- Ingress status ---"
  kubectl get ingress -n "$NAMESPACE"
  echo "--- Ingress controller logs ---"
  kubectl logs -n ingress-nginx -l app.kubernetes.io/component=controller --tail=20 2>/dev/null
  echo "--- End ---"
fi

# ── Step 9: Summary ───────────────────────────────────────────────────────────
log_header "SUMMARY"

echo -e "  ${GREEN}Passed:${NC} ${PASS_COUNT}"
echo -e "  ${RED}Failed:${NC} ${FAIL_COUNT}"

if [ ${#FAILED_SERVICES[@]} -gt 0 ]; then
  echo -e "\n  ${RED}Failed services:${NC}"
  for f in "${FAILED_SERVICES[@]}"; do
    echo -e "    - ${f}"
  done
fi

echo ""
log_info "Full pod status:"
kubectl get pods -n "$NAMESPACE" -o wide
echo ""

if [ "$FAIL_COUNT" -eq 0 ]; then
  echo -e "\n${GREEN}${BOLD}🎉 ALL SERVICES PASSED! K8s manifests are working correctly.${NC}"
else
  echo -e "\n${RED}${BOLD}⚠ Some services failed. Check logs above for details.${NC}"
fi

echo ""
log_info "Cleanup will run automatically (deleting cluster + images)..."
# cleanup runs via trap EXIT
