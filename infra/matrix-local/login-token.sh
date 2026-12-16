#!/usr/bin/env bash
# Mint a short-lived login token (JWT, EdDSA) for a localpart on a running
# harness home, standing in for the identity bridge. Harness only:
#   ./login-token.sh home-a alice [ttl seconds]   -> prints the token
# Post it to /_matrix/client/v3/login as {"type": "org.matrix.login.jwt", "token": ...}.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
[ -f "$HARNESS_STATE/login-jwt/${1:-none}.key" ] || { echo "matrix-local: no login key for '${1:-}': is the harness up?" >&2; exit 1; }
exec node "$HARNESS_DIR/login-token.mjs" "$@"
