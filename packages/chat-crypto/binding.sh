#!/usr/bin/env bash
# Prints the folder of the binding's release build: $HYBRID_BINDING_PKG,
# else binding-pkg/release in the machine's shared build folder, which
# packages/matrix-crypto/lib.sh names (it honours its override variable).
# The tests take the folder from $HYBRID_BINDING_PKG; verify.sh sets it:
#
#   HYBRID_BINDING_PKG=$(bash binding.sh) npm test
set -euo pipefail
if [ -n "${HYBRID_BINDING_PKG:-}" ]; then
	printf '%s\n' "$HYBRID_BINDING_PKG"
	exit 0
fi
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../matrix-crypto/lib.sh
. "$here/../matrix-crypto/lib.sh" >/dev/null
printf '%s\n' "$build_root/binding-pkg/release"
