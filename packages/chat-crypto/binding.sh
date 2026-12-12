#!/usr/bin/env bash
# Prints the folder of the binding's release build: $HYBRID_BINDING_PKG,
# else binding-pkg/release in the machine's shared build folder, which
# packages/matrix-crypto/lib.sh names (it honours its override variable).
#
#   bash binding.sh            the folder
#   bash binding.sh --check    the folder, once it is checked: built, and
#                              built from this checkout's binding sources
#                              (the crate's and the patch series' hashes in
#                              its BUILD-INFO); otherwise exits 1 saying how
#                              to rebuild. HYBRID_BINDING_PKG_ANY=1 skips the
#                              hashes (a build from elsewhere, on purpose).
#
# verify.sh, the Node tests (test/support/parties.ts) and the Chrome test
# (test/chrome/run.mjs) all run the check, so no test runs against a build
# of other sources (the shared folder is rebuilt by any checkout).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
crypto="$here/../matrix-crypto"
if [ -n "${HYBRID_BINDING_PKG:-}" ]; then
	pkg="$HYBRID_BINDING_PKG"
else
	# shellcheck source=../matrix-crypto/lib.sh
	pkg="$(bash -c '. "$1/lib.sh" >/dev/null && printf %s "$build_root"' _ "$crypto")/binding-pkg/release"
fi
if [ "${1:-}" != "--check" ]; then
	printf '%s\n' "$pkg"
	exit 0
fi

rebuild="rebuild it: bash packages/matrix-crypto/wasm-binding/build.sh (or npm run verify -- matrix-crypto)"
if [ ! -f "$pkg/node.mjs" ] || [ ! -f "$pkg/index.mjs" ] || [ ! -f "$pkg/BUILD-INFO" ]; then
	echo "✗ the binding's build is missing ($pkg): $rebuild" >&2
	exit 1
fi
if [ -n "${HYBRID_BINDING_PKG_ANY:-}" ]; then
	echo "!! HYBRID_BINDING_PKG_ANY=1: the binding build's freshness is not checked" >&2
	printf '%s\n' "$pkg"
	exit 0
fi
binding="$crypto/wasm-binding"
built=$(sed -n 's/^binding crate \([0-9a-f]*\) .*/\1/p' "$pkg/BUILD-INFO")
now=$(cat "$binding/Cargo.toml" "$binding/Cargo.lock" "$binding"/src/*.rs "$binding/build.sh" \
	"$binding/package.json" "$binding/package-lock.json" "$binding/package-json.mjs" "$binding/NOTICE" | shasum -a 256 | cut -d' ' -f1)
if [ "$built" != "$now" ]; then
	echo "✗ the binding build ($pkg) is stale or from other sources: built from crate $built, this checkout's crate is $now; $rebuild" >&2
	exit 1
fi
for series in sdk wasm; do
	case $series in
	sdk) built=$(sed -n 's/^matrix-rust-sdk .* series \([0-9a-f]*\)$/\1/p' "$pkg/BUILD-INFO") ;;
	wasm) built=$(sed -n 's/^matrix-sdk-crypto-wasm .* series \([0-9a-f]*\)$/\1/p' "$pkg/BUILD-INFO") ;;
	esac
	now=$(bash -c '. "$1/lib.sh" >/dev/null && series_hash "$2"' _ "$crypto" "$series")
	if [ -z "$built" ] || [ "$built" != "$now" ]; then
		echo "✗ the binding build ($pkg) is stale or from other sources: the $series patch series differs from this checkout's; $rebuild" >&2
		exit 1
	fi
done
printf '%s\n' "$pkg"
