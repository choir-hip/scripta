#!/usr/bin/env bash
# Run the live GoTrue converted-session stack test on a disposable Compose
# project (Postgres + GoTrue + Mailpit); no development/staging data is used.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
project="${MISSION22_STACK_PROJECT:-mission22-stack-test}"
export DB_PORT="${MISSION22_STACK_DB_PORT:-22322}"
export AUTH_PORT="${MISSION22_STACK_AUTH_PORT:-22321}"
export MAILPIT_PORT="${MISSION22_STACK_MAILPIT_PORT:-22325}"
export MAILPIT_SMTP_PORT="${MISSION22_STACK_MAILPIT_SMTP_PORT:-22326}"
export AUTH_PUBLIC_URL="http://127.0.0.1:$AUTH_PORT"

compose() { docker compose -p "$project" -f "$root/docker-compose.yml" "$@"; }
cleanup() { compose down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

compose up -d --wait db auth
PROJECTS_TABLE="$(compose exec -T db psql -U postgres -XAtq -c "select to_regclass('public.projects');")"
if [[ "$PROJECTS_TABLE" != "projects" ]]; then
  echo "Loading Scripta schema into isolated stack database"
  compose exec -T db psql -U postgres -X --set ON_ERROR_STOP=1 -q <"$root/backend/schema.sql" >/dev/null
fi

export DATABASE_TEST_URL="postgres://postgres:postgres@127.0.0.1:$DB_PORT/postgres"
export AUTH_TEST_URL="http://127.0.0.1:$AUTH_PORT"
export AUTH_TEST_SERVICE_KEY="${AUTH_TEST_SERVICE_KEY:-eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJtaWtlLWxvY2FsIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.uD8koYAMq_1hAlVmm1t5PYasyb98YME7G_UYVa5ME1Y}"

cd "$root/backend"
npx vitest run src/__tests__/integration/choirConversion.stack.test.ts
