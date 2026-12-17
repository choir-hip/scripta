#!/usr/bin/env bash
# Rehearse 20261217_01_choir_client_links.sql on an isolated local Postgres
# cluster, insert real link rows, and resolve them through Scripta's real
# DbClient. Temporary cluster only; no staging/production database is touched.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
pgbin=${POSTGRES_BIN:-/Applications/Postgres.app/Contents/Versions/latest/bin}
if [ ! -x "$pgbin/initdb" ]; then
  echo "Postgres binaries not found at $pgbin (set POSTGRES_BIN)" >&2
  exit 1
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/mission22-pg.XXXXXX")
port=$(python3 - <<'PY'
import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()
PY
)
cleanup() {
  "$pgbin/pg_ctl" -D "$work/data" -m fast stop >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

"$pgbin/initdb" -D "$work/data" -U postgres -A trust --locale=C >/dev/null
mkdir -p "$work/sock"
"$pgbin/pg_ctl" -D "$work/data" -l "$work/postgres.log" -w \
  -o "-p $port -k $work/sock -c listen_addresses=127.0.0.1" start >/dev/null

dburl="postgres://postgres@127.0.0.1:$port/postgres"
"$pgbin/psql" "$dburl" -v ON_ERROR_STOP=1 -q -f "$root/docker/db-init/roles.sql"
"$pgbin/psql" "$dburl" -v ON_ERROR_STOP=1 -q <<'SQL'
create extension if not exists pgcrypto;
create table auth.users (id uuid primary key, email text);
insert into auth.users (id, email)
values ('11111111-1111-4111-8111-111111111111', 'pg-rehearsal@example.invalid');
SQL
# Apply twice to prove the migration is safe to re-run.
"$pgbin/psql" "$dburl" -v ON_ERROR_STOP=1 -q -f "$root/backend/migrations/20261217_01_choir_client_links.sql"
"$pgbin/psql" "$dburl" -v ON_ERROR_STOP=1 -q -f "$root/backend/migrations/20261217_01_choir_client_links.sql"

evidence="$root/docs/reports/mission-22/evidence/e1-postgres-link-rehearsal.json"
MISSION22_LINKS_POSTGRES_URL="$dburl" \
DATABASE_URL="$dburl" \
MISSION22_POSTGRES_EVIDENCE_FILE="$evidence" \
npm test --prefix "$root/backend" -- src/modules/choir/__tests__/choir.links.postgres.integration.test.ts
echo "postgres evidence: $evidence"
cat "$evidence"
