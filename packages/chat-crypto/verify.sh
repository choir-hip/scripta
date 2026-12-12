#!/usr/bin/env bash
# Everything that checks packages/chat-crypto: that the binding build is
# not stale, that the checked-in release matches its manifest and is not
# stale, its wording, types, the Node tests (the driver's rules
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

# The binding's build, checked to be built from this checkout's sources
# (binding.sh --check: the crate's and the patch series' hashes in its
# BUILD-INFO; HYBRID_BINDING_PKG_ANY=1 skips that for a build from
# elsewhere). The Node and Chrome tests run the same check.
echo "== the binding build matches the binding's sources"
pkg="$(bash "$here/binding.sh" --check)"
export HYBRID_BINDING_PKG="$pkg"

echo "== the checked-in release (release/) matches its manifest and this checkout's sources"
# No build: every file's sha256 and size against release-manifest.json, and
# the manifest's recorded inputs (sources, lockfiles, pins, patch series,
# the build container's Dockerfile) recomputed from this checkout. A stale
# release says how to regenerate it. A failure here is reported again at
# the end, and fails the script there: the other checks still run, so a
# stale release (expected between a source change and its regeneration)
# hides none of them.
release_stale=0
if ! node "$here/../matrix-crypto/wasm-binding/release-manifest.mjs" check "$here/release"; then
	release_stale=1
	echo "!! the checked-in release is stale or does not match its manifest: the other checks run; this fails at the end"
fi

echo "== wording"
# Identifiers and text stay free of the product's name and of any claim the
# audit has not cleared (the same guard as packages/matrix-crypto/verify.sh).
# The brand's name, slug, URL scheme and former names, as brand.json has them now.
names=$(node -e 'const b = require(process.argv[1]); console.log([b.name, b.slug, b.urlScheme, ...(b.formerNames ?? [])].filter(Boolean).map((n) => n.replace(/[^A-Za-z0-9-]/g, ".")).join("|"))' "$here/../brand/brand.json")
# Not release/: it is generated from the sources scanned here and the
# upstream and third-party files named in its notice, whose text (licences,
# authors) is not ours to word.
files=$(git ls-files --cached --others --exclude-standard . | grep -v -e '^package-lock.json$' -e '^release/')
# The fixed words are split here so this file, which is scanned too, does
# not name them itself.
forbidden="${names:+$names|}mi""ke|ch""oir|post-quan""tum|quan""tum"
# shellcheck disable=SC2086
if grep -n -i -w -E "$forbidden" $files; then
	echo "✗ the package names the product or makes a claim it must not (lines above)" >&2
	exit 1
fi
# The release's file names, though, are ours.
if git ls-files --cached --others --exclude-standard release | grep -i -w -E "$forbidden"; then
	echo "✗ a file name in release/ names the product or makes a claim it must not (above)" >&2
	exit 1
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
if [ "$release_stale" = "1" ]; then
	echo "✗ every other check passed, but the checked-in release (release/) is stale or does not match its manifest (see the release check above for how to regenerate it)" >&2
	exit 1
fi
echo "✓ packages/chat-crypto"
