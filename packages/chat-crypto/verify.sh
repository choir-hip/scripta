#!/usr/bin/env bash
# Everything that checks packages/chat-crypto: its wording, that the
# binding build is not stale, types, the Node tests (the driver's rules
# with their controls, WasmCore over a scripted binding, the test double
# in place and over JSON, the worker protocol, and the integration tests
# and the reviewers' probes against the real built binding), the build, a
# consumer typechecking the built package as the web app would, and the
# test in headless Chrome.
#
#   bash verify.sh        (npm run verify -- chat-crypto runs this)
#
# Needs Node 22.18 or newer and the binding's release build in the
# machine's shared build folder (binding.sh prints where; or
# $HYBRID_BINDING_PKG): it is built by `npm run verify -- matrix-crypto` (and, in CI, by the step
# before this one). Google Chrome for the browser test ($CHROME to name
# one); without it this fails, unless CHAT_CRYPTO_SKIP_BROWSER=1
# acknowledges that the test in Chrome is skipped.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here"

pkg="$(bash "$here/binding.sh")"
if [ ! -f "$pkg/node.mjs" ] || [ ! -f "$pkg/index.mjs" ]; then
	echo "✗ the binding's build is missing ($pkg): run \`npm run verify -- matrix-crypto\` first" >&2
	exit 1
fi
export HYBRID_BINDING_PKG="$pkg"

echo "== wording"
# Identifiers and text stay free of the product's name and of any claim the
# audit has not cleared (the same guard as packages/matrix-crypto/verify.sh).
brand=$(sed -n 's/^ *"name": *"\([^"]*\)".*/\1/p' "$here/../brand/brand.json")
files=$(git ls-files --cached --others --exclude-standard . | grep -v '^package-lock.json$')
# shellcheck disable=SC2086
# The words are split here so this file, which is scanned too, does not
# name them itself.
forbidden="${brand:-mi""ke}|mi""ke|ch""oir|post-quan""tum|quan""tum"
if grep -n -i -w -E "$forbidden" $files; then
	echo "✗ the package names the product or makes a claim it must not (lines above)" >&2
	exit 1
fi

echo "== the binding build matches the binding's sources"
# BUILD-INFO records a hash of the binding crate's sources; a build older
# than the sources would test something else than what is checked in.
binding="$here/../matrix-crypto/wasm-binding"
if [ -z "${HYBRID_BINDING_PKG_ANY:-}" ]; then
	built=$(sed -n 's/^binding crate \([0-9a-f]*\) .*/\1/p' "$pkg/BUILD-INFO")
	now=$(cat "$binding/Cargo.toml" "$binding/Cargo.lock" "$binding"/src/*.rs "$binding/build.sh" \
		"$binding/package.json" "$binding/package-lock.json" "$binding/package-json.mjs" "$binding/NOTICE" | shasum -a 256 | cut -d' ' -f1)
	if [ "$built" != "$now" ]; then
		echo "✗ the binding build ($pkg) is stale: built from crate $built, the sources are $now; rebuild it (npm run verify -- matrix-crypto)" >&2
		exit 1
	fi
	for series in sdk wasm; do
		case $series in
		sdk) built=$(sed -n 's/^matrix-rust-sdk .* series \([0-9a-f]*\)$/\1/p' "$pkg/BUILD-INFO") ;;
		wasm) built=$(sed -n 's/^matrix-sdk-crypto-wasm .* series \([0-9a-f]*\)$/\1/p' "$pkg/BUILD-INFO") ;;
		esac
		now=$(bash -c 'source "$1/lib.sh" && series_hash "$2"' _ "$here/../matrix-crypto" "$series")
		if [ -z "$built" ] || [ "$built" != "$now" ]; then
			echo "✗ the binding build ($pkg) is stale: the $series patch series changed since it was built; rebuild it" >&2
			exit 1
		fi
	done
else
	echo "!! HYBRID_BINDING_PKG_ANY=1: the build's freshness is not checked"
fi

if [ ! -d node_modules ]; then npm ci --no-audit --no-fund; fi

echo "== typecheck"
npm run --silent typecheck
echo "== tests (Node)"
npm test
echo "== build"
npm run --silent build
echo "== a consumer of the built package (bundler resolution, ES2017)"
node test/consumer/run.mjs
if [ "${CHAT_CRYPTO_SKIP_BROWSER:-}" = "1" ]; then
	echo "!! CHAT_CRYPTO_SKIP_BROWSER=1: the test in Chrome is skipped"
else
	echo "== test in headless Chrome"
	node test/chrome/run.mjs "$pkg"
fi
echo "✓ packages/chat-crypto"
