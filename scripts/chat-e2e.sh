#!/usr/bin/env bash
# Opt-in two-home, real-crypto Playwright acceptance suite (Mission 21 S5 C7b).
#
# Boots:
#   1. infra/matrix-local (Synapse on home-a.test and home-b.test + Postgres each)
#   2. Postgres + GoTrue from docker-compose.yml (project: mike-chat-e2e) + db-init
#   3. Two production-built backend identity-bridge instances (one for home A, one for home B)
#   4. Two production-built Next.js web servers (`next start`, CHAT_CLIENT_ENABLED=true)
#   5. Runs Playwright (`playwright.chat.config.ts`) and tears everything down on EXIT.
#
# Usage:
#   npm run test:chat-e2e
#   CHAT_E2E_BROWSER=firefox CHAT_E2E_SKIP_BUILD=1 npm run test:chat-e2e
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_DIR="$ROOT/backend"
FRONTEND_DIR="$ROOT/frontend"
MATRIX_DIR="$ROOT/infra/matrix-local"

if ! docker info >/dev/null 2>&1; then
    echo "Docker is not running — start it first and retry." >&2
    exit 1
fi

export DB_PORT="${CHAT_E2E_DB_PORT:-22422}"
export AUTH_PORT="${CHAT_E2E_AUTH_PORT:-22421}"
export MAILPIT_PORT="${CHAT_E2E_MAILPIT_PORT:-22425}"
export MAILPIT_SMTP_PORT="${CHAT_E2E_MAILPIT_SMTP_PORT:-22426}"
export AUTH_PUBLIC_URL="http://localhost:$AUTH_PORT"

export HOME_A_WEB_PORT="${CHAT_E2E_HOME_A_WEB_PORT:-3100}"
export HOME_A_API_PORT="${CHAT_E2E_HOME_A_API_PORT:-3101}"
export HOME_B_WEB_PORT="${CHAT_E2E_HOME_B_WEB_PORT:-3102}"
export HOME_B_API_PORT="${CHAT_E2E_HOME_B_API_PORT:-3103}"

export MATRIX_LOCAL_HOME_B=synapse
# shellcheck source=../infra/matrix-local/lib.sh
source "$MATRIX_DIR/lib.sh"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mike-chat-e2e.XXXXXX")"
PIDS=()

cleanup() {
    local code=$?
    for pid in "${PIDS[@]:-}"; do
        kill "$pid" 2>/dev/null || true
    done
    wait "${PIDS[@]:-}" 2>/dev/null || true
    "$MATRIX_DIR/down.sh" >/dev/null 2>&1 || true
    docker compose -p mike-chat-e2e -f "$ROOT/docker-compose.yml" down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1 || true
    rm -rf "$WORK_DIR"
    exit "$code"
}
trap cleanup EXIT INT TERM

"$ROOT/scripts/one-stack.sh" mike-chat-e2e

echo "• Starting two-home Matrix stack (infra/matrix-local)…"
"$MATRIX_DIR/up.sh"

echo "• Starting app Postgres and GoTrue (mike-chat-e2e)…"
docker compose -p mike-chat-e2e -f "$ROOT/docker-compose.yml" up -d --wait db auth mailpit
if ! docker compose -p mike-chat-e2e -f "$ROOT/docker-compose.yml" run --rm db-init >"$WORK_DIR/db-init.log" 2>&1; then
    tail -n 40 "$WORK_DIR/db-init.log" >&2
    echo "db-init failed; see log above" >&2
    exit 1
fi

if [ "${CHAT_E2E_SKIP_BUILD:-0}" != "1" ]; then
    echo "• Building backend…"
    npm run build --prefix "$BACKEND_DIR"

    echo "• Building frontend (production, with real chat-crypto WASM & bundle guard)…"
    SENTRY_DISABLED=true NEXT_PUBLIC_SENTRY_DISABLED=true \
        npm run build --prefix "$FRONTEND_DIR"
fi

# Explicit S5 §F bundle guard: fail before launching anything if any test double leaked into .next/
node -e '
const fs = require("node:fs");
const path = require("node:path");
const nextDir = process.argv[1];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (dir === nextDir && e.name === "cache") continue;
      walk(p);
    } else if (e.isFile()) {
      const text = fs.readFileSync(p, "utf8");
      if (text.includes("chat_crypto_test_double")) {
        console.error("FAIL: chat_crypto_test_double found in", p);
        process.exit(1);
      }
    }
  }
}
walk(nextDir);
console.log("chat-e2e: verified .next/ contains zero occurrences of chat_crypto_test_double");
' "$FRONTEND_DIR/.next"

export CHAT_E2E_MATRIX_A_URL="http://127.0.0.1:$HOME_A_CLIENT_PORT"
export CHAT_E2E_MATRIX_B_URL="http://127.0.0.1:$HOME_B_CLIENT_PORT"
node "$ROOT/e2e/chat/provision-admins.mjs" "$WORK_DIR"

DB_URL="postgres://postgres:postgres@127.0.0.1:$DB_PORT/postgres"
AUTH_URL="http://127.0.0.1:$AUTH_PORT"
SERVICE_KEY="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJtaWtlLWxvY2FsIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.uD8koYAMq_1hAlVmm1t5PYasyb98YME7G_UYVa5ME1Y"
AGENT_SEAL_SECRET="${CHAT_E2E_AGENT_SEAL_SECRET:-chat-e2e-agent-seal-secret-0123456789abcdef}"
PUBLICATION_BASE_URL="${CHAT_E2E_PUBLICATION_BASE_URL:-https://pub.chat-e2e.test}"
PUBLICATION_SECRET="${CHAT_E2E_PUBLICATION_SECRET:-chat-e2e-publication-secret-0123456789abcdef}"

start_backend() {
    local home_key="$1"
    local port="$2"
    local web_port="$3"
    local log_file="$WORK_DIR/backend-${home_key}.log"

    node -e '
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const home = cfg[process.argv[2]];
const env = {
  ...process.env,
  DOTENV_CONFIG_PATH: "/dev/null",
  NODE_ENV: "development",
  PORT: process.argv[3],
  WORKERS_MODE: "none",
  FRONTEND_URL: `http://localhost:${process.argv[4]}`,
  API_PUBLIC_URL: `http://localhost:${process.argv[4]}/api`,
  AUTH_URL: process.argv[5],
  AUTH_PUBLIC_URL: process.argv[6],
  AUTH_SERVICE_KEY: process.argv[7],
  DATABASE_URL: process.argv[8],
  SENTRY_DISABLED: "true",
  DOWNLOAD_SIGNING_SECRET: "chat-e2e-download-signing-secret-0123456789abcdef",
  USER_API_KEYS_ENCRYPTION_SECRET: "chat-e2e-user-api-keys-encryption-0123456789abcdef",
  RATE_LIMIT_AUTH_LOGIN_MAX: "100000",
  RATE_LIMIT_AUTH_ACCOUNT_MAX: "100000",
  RATE_LIMIT_MATRIX_SESSION_MAX: "1000",
  MATRIX_IDENTITY_ENABLED: "true",
  MATRIX_SERVER_NAME: home.serverName,
  MATRIX_HOMESERVER_URL: home.url,
  MATRIX_HOMESERVER_PUBLIC_URL: home.url,
  MATRIX_REGISTRATION_SHARED_SECRET: home.sharedSecret,
  MATRIX_ADMIN_ACCESS_TOKEN: home.adminAccessToken,
  MATRIX_LOGIN_JWT_PRIVATE_KEY: home.loginKey,
  MATRIX_LOGIN_JWT_ISSUER: home.issuer,
  MATRIX_REAUTH_ENCRYPTION_SECRET: cfg.reauthSecret,
  CHAT_AGENTS_ENABLED: "true",
  AGENT_DEVICE_SEAL_SECRET: process.argv[10],
  PUBLISHING: "open",
  PUBLICATION_BASE_URL: process.argv[11],
  PUBLICATION_URL_STYLE: "subdomain",
  PUBLICATION_SECRET: process.argv[12],
};
const child = spawn("node", ["--enable-source-maps", "dist/index.js"], {
  cwd: process.argv[9],
  env,
  stdio: "inherit",
});
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.on("SIGINT", () => child.kill("SIGINT"));
child.on("exit", (code) => process.exit(code ?? 0));
' "$WORK_DIR/matrix-admins.json" "$home_key" "$port" "$web_port" "$AUTH_URL" "$AUTH_PUBLIC_URL" "$SERVICE_KEY" "$DB_URL" "$BACKEND_DIR" "$AGENT_SEAL_SECRET" "$PUBLICATION_BASE_URL" "$PUBLICATION_SECRET" >"$log_file" 2>&1 &
    PIDS+=("$!")
}

start_frontend() {
    local label="$1"
    local port="$2"
    local api_port="$3"
    local log_file="$WORK_DIR/frontend-${label}.log"

    (
        cd "$FRONTEND_DIR"
        export NODE_ENV=production
        export NEXT_TELEMETRY_DISABLED=1
        export SENTRY_DISABLED=true
        export NEXT_PUBLIC_SENTRY_DISABLED=true
        export CHAT_CLIENT_ENABLED=true
        export FRONTEND_URL="http://localhost:$port"
        export PUBLICATION_BASE_URL="$PUBLICATION_BASE_URL"
        export PUBLICATION_URL_STYLE="subdomain"
        export API_BASE_URL="http://127.0.0.1:$api_port"
        exec "$FRONTEND_DIR/node_modules/.bin/next" start -p "$port"
    ) >"$log_file" 2>&1 &
    PIDS+=("$!")
}

echo "• Starting backend A (:$HOME_A_API_PORT) and backend B (:$HOME_B_API_PORT)…"
start_backend homeA "$HOME_A_API_PORT" "$HOME_A_WEB_PORT"
start_backend homeB "$HOME_B_API_PORT" "$HOME_B_WEB_PORT"

echo "• Starting production Next.js servers A (:$HOME_A_WEB_PORT) and B (:$HOME_B_WEB_PORT)…"
start_frontend homeA "$HOME_A_WEB_PORT" "$HOME_A_API_PORT"
start_frontend homeB "$HOME_B_WEB_PORT" "$HOME_B_API_PORT"

wait_http() {
    local url="$1"
    for _ in $(seq 1 120); do
        if curl --fail --silent --max-time 5 "$url" >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.5
    done
    echo "Timed out waiting for $url" >&2
    return 1
}

if ! wait_http "http://127.0.0.1:$HOME_A_API_PORT/health"; then
    cat "$WORK_DIR/backend-homeA.log" >&2
    exit 1
fi
if ! wait_http "http://127.0.0.1:$HOME_B_API_PORT/health"; then
    cat "$WORK_DIR/backend-homeB.log" >&2
    exit 1
fi
if ! wait_http "http://localhost:$HOME_A_WEB_PORT/login"; then
    cat "$WORK_DIR/frontend-homeA.log" >&2
    exit 1
fi
if ! wait_http "http://localhost:$HOME_B_WEB_PORT/login"; then
    cat "$WORK_DIR/frontend-homeB.log" >&2
    exit 1
fi

export CHAT_E2E_HOME_A_URL="http://localhost:$HOME_A_WEB_PORT"
export CHAT_E2E_HOME_B_URL="http://localhost:$HOME_B_WEB_PORT"
export CHAT_E2E_MATRIX_STATE="$HARNESS_STATE"
export CHAT_E2E_MATRIX_PROJECT="$MATRIX_LOCAL_PROJECT"
export CHAT_E2E_MATRIX_DIR="$MATRIX_DIR"
export CHAT_E2E_DATABASE_URL="$DB_URL"
export CHAT_E2E_AUTH_URL="$AUTH_URL"
export CHAT_E2E_AUTH_SERVICE_KEY="$SERVICE_KEY"
export CHAT_E2E_WORK_DIR="$WORK_DIR"
export CHAT_E2E_FRONTEND_NEXT_DIR="$FRONTEND_DIR/.next"
export CHAT_E2E_AGENT_SEAL_SECRET="$AGENT_SEAL_SECRET"
export CHAT_E2E_PUBLICATION_BASE_URL="$PUBLICATION_BASE_URL"
export CHAT_E2E_PUBLICATION_SECRET="$PUBLICATION_SECRET"

echo "• Running Playwright chat E2E suite (browser: ${CHAT_E2E_BROWSER:-chromium})…"
cd "$ROOT"
npx playwright test -c "$ROOT/playwright.chat.config.ts" "$@"
