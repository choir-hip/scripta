#!/usr/bin/env bash
# Run Mission 22 E1 against a disposable local Choir fixture:
#   real go-choir auth.Store + computer-bound key + real autoputer.FilesHandler.
# It runs the gateway integration test and a real Scripta code-mode agent turn
# through the write_choir_file tool. No staging account, VM, corpus,
# publication, or index is touched.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
gochoir=${GO_CHOIR_DIR:-$(cd "$root/../go-choir" && pwd)}
work=$(mktemp -d "${TMPDIR:-/tmp}/mission22-e1.XXXXXX")
pid=""
cleanup() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

(cd "$gochoir" && nix develop -c env GOFLAGS=-mod=mod go build -o "$work/choir-fixture" ./scripts/mission-22/choir-fixture)

"$work/choir-fixture" --config-file "$work/fixture.json" > "$work/fixture.log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do
  [ -s "$work/fixture.json" ] && break
  if ! kill -0 "$pid" 2>/dev/null; then
    cat "$work/fixture.log" >&2
    exit 1
  fi
  sleep 0.1
done
[ -s "$work/fixture.json" ] || { echo "fixture did not write config" >&2; cat "$work/fixture.log" >&2; exit 1; }

node - "$work/fixture.json" "$work/link-config.json" <<'NODE'
const fs = require("node:fs");
const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
fs.writeFileSync(
  process.argv[3],
  JSON.stringify({ base_url: cfg.base_url, computer_id: cfg.computer_id, user_id: cfg.user_id, api_key: cfg.api_key }, null, 2),
  { mode: 0o600 },
);
NODE
chmod 600 "$work/link-config.json"

evidence="$root/docs/reports/mission-22/evidence/e1-local-fixture.json"
link_evidence="$root/docs/reports/mission-22/evidence/e1-local-agent-turn-link.json"
MISSION22_CHOIR_CONFIG_FILE="$work/fixture.json" \
MISSION22_EVIDENCE_FILE="$evidence" \
npm test --prefix "$root/backend" -- src/modules/choir/__tests__/choir.gateway.integration.test.ts
MISSION22_AGENT_EVIDENCE_FILE="$link_evidence" \
CHOIR_TEST_LINK_CONFIG_FILE="$work/link-config.json" \
USER_API_KEYS_ENCRYPTION_SECRET="mission22-local-fixture-envelope-secret-0123456789" \
npm test --prefix "$root/backend" -- src/modules/chat/engine/__tests__/streamingChoirWorkspace.test.ts
echo "evidence: $evidence"
cat "$evidence"
echo "link-backed agent-turn evidence: $link_evidence"
cat "$link_evidence"
