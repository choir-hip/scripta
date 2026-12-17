#!/usr/bin/env bash
# Disposable local E2 probe: two git checkouts (scripta, go-choir), a fake gh
# CLI, and no network/GitHub mutation. Writes the evidence JSON.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
evidence="${1:-$root/docs/reports/mission-22/evidence/e2-code-orchestration.json}"
mkdir -p "$(dirname "$evidence")"
cd "$root/backend"
MISSION22_E2_EVIDENCE_FILE="$evidence" npx vitest run src/modules/code/__tests__/code.pullRequest.test.ts
