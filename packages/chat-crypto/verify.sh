#!/usr/bin/env bash
# Everything that checks packages/chat-crypto: types, the Node tests (the
# driver's rules with their controls, WasmCore over a scripted binding, the
# test double, the worker protocol, and the integration tests against the
# real built binding), the build, and the test in headless Chrome.
#
#   bash verify.sh        (npm run verify -- chat-crypto runs this)
#
# Needs Node 22.18 or newer and the binding's release build in
# ../matrix-crypto/target/binding-pkg/release (or $HYBRID_BINDING_PKG): it
# is built by `npm run verify -- matrix-crypto` (and, in CI, by the step
# before this one). Google Chrome for the browser test ($CHROME to name
# one); without it this fails, unless CHAT_CRYPTO_SKIP_BROWSER=1
# acknowledges that the test in Chrome is skipped.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here"

pkg="${HYBRID_BINDING_PKG:-$here/../matrix-crypto/target/binding-pkg/release}"
if [ ! -f "$pkg/node.mjs" ] || [ ! -f "$pkg/index.mjs" ]; then
	echo "✗ the binding's build is missing ($pkg): run \`npm run verify -- matrix-crypto\` first" >&2
	exit 1
fi
export HYBRID_BINDING_PKG="$pkg"

if [ ! -d node_modules ]; then npm ci --no-audit --no-fund; fi

echo "== typecheck"
npm run --silent typecheck
echo "== tests (Node)"
npm test
echo "== build"
npm run --silent build
if [ "${CHAT_CRYPTO_SKIP_BROWSER:-}" = "1" ]; then
	echo "!! CHAT_CRYPTO_SKIP_BROWSER=1: the test in Chrome is skipped"
else
	echo "== test in headless Chrome"
	node test/chrome/run.mjs "$pkg"
fi
echo "✓ packages/chat-crypto"
