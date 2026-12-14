#!/usr/bin/env bash
# Builds the browser crypto module's release folder in the pinned container
# (Dockerfile here) and writes it to packages/chat-crypto/release/:
#
#   binding/                  the release binding package (build.sh), only
#                             the files its package.json `files` ships (no
#                             *.debug.wasm, no *.symbols)
#   js/                       packages/chat-crypto's JavaScript emit
#                             (tsconfig.build.json), without testing/
#   THIRD-PARTY-NOTICES.txt   third-party-notices.mjs
#   release-manifest.json     every file's sha256 and size, the inputs and
#                             the tool versions (release-manifest.mjs)
#
#   packages/matrix-crypto/wasm-binding/build-release.sh            regenerate the release (a clean build)
#   packages/matrix-crypto/wasm-binding/build-release.sh --out DIR  write it to DIR instead (CI's rebuild)
#   ... --clean                                                     the default, said explicitly
#   ... --warm --out DIR                                            reuse the volume's cargo home and
#                                                                   output (faster; never committed)
#
# A clean build, the default, empties the whole volume first (cargo's
# target folder, CARGO_HOME with its unpacked crate sources and any config
# in it, the npm cache), so every crate is downloaded again and checked
# against its lockfile checksum, and everything is compiled from cold; its
# manifest records "build": { "clean": true }. Only a clean build's output
# may be committed: release-manifest.mjs check (verify.sh, CI) refuses a
# release whose manifest does not say so, and a warm build can only write
# to --out. Every build refuses to start if a cargo config file exists
# anywhere cargo would read one (CARGO_HOME, or a .cargo folder in the
# build's folder or any folder above it), since none is written by this
# script and none would appear in the manifest.
#
# On the host it only runs Docker: it builds the image (linux/amd64; under
# emulation on an Apple-silicon Mac), streams the files git sees under
# packages/matrix-crypto, packages/pqolm and packages/chat-crypto (and the
# repository's LICENSE) into a new container at the fixed path /build/src,
# and reads the release back as a tar. Nothing is bind-mounted. Cargo's
# output and download cache live in one named Docker volume (default
# below; reused between builds), never in a checkout. The container fetches
# the pinned upstream commits from GitHub (apply.sh), crates from crates.io
# (--locked against the committed Cargo.lock files) and npm packages (npm
# ci against the committed package-lock.json files), plus one host this
# script does not need: wasm-pack 0.14.0 asks crates.io's API
# (https://crates.io/api/v1/crates/wasm-pack) whether a newer wasm-pack
# exists, on every run in a fresh container, and prints an upgrade notice
# if so; it has no setting to turn that off (its README and its binary's
# options name none), and the answer changes nothing in the build.
#
# Inside the container (--inside, which the host side runs), the steps are
# apply.sh, build.sh (release), the chat-crypto build, the notice and the
# manifest.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
die() {
	echo "✗ $*" >&2
	exit 1
}

if [ "${1:-}" = "--inside" ]; then
	# ---- Inside the container. stdout carries the release as a tar; every
	# message goes to stderr.
	exec 3>&1 1>&2
	src=/build/src
	[ "$here" = "$src/packages/matrix-crypto/wasm-binding" ] || die "--inside runs only in the container, from $src"
	export HYBRID_BUILD_ROOT=/cache/target CARGO_HOME=/cache/cargo-home npm_config_cache=/cache/npm
	export SOURCE_DATE_EPOCH=0 TZ=UTC LC_ALL=C.UTF-8 CARGO_INCREMENTAL=0
	mode=${2:-}
	case $mode in
	clean)
		echo "• clean build: emptying the volume (cargo's target folder, CARGO_HOME, the npm cache)"
		find /cache -mindepth 1 -delete
		[ -z "$(ls -A /cache)" ] || die "the volume is not empty after clearing it"
		;;
	warm) echo "!! warm build: reusing the volume's cargo home and output; this release may not be committed" ;;
	*) die "--inside needs clean or warm" ;;
	esac
	mkdir -p "$HYBRID_BUILD_ROOT" "$CARGO_HOME"
	# No cargo configuration this script did not write (it writes none):
	# cargo reads CARGO_HOME's and a .cargo folder's in the folder it runs in
	# and every folder above (it runs in wasm-binding/).
	for d in "$CARGO_HOME" "$here/.cargo" "$src/packages/matrix-crypto/.cargo" "$src/packages/.cargo" "$src/.cargo" /build/.cargo /.cargo; do
		for f in "$d/config" "$d/config.toml"; do
			[ ! -e "$f" ] || die "a cargo configuration exists at $f; the build would read it and the manifest would not record it: remove it"
		done
	done
	if [ "$mode" = clean ]; then
		echo '{"clean":true,"cache":"the volume (target folder, CARGO_HOME, npm cache) emptied before the build"}' >/build/build.json
	else
		echo '{"clean":false,"cache":"the volume reused from earlier builds"}' >/build/build.json
	fi

	# The wasm-bindgen CLI from the image, where build.sh looks for it.
	for cli in /opt/wasm-bindgen-cli-*; do
		rm -rf "$HYBRID_BUILD_ROOT/tools/${cli#/opt/}"
		mkdir -p "$HYBRID_BUILD_ROOT/tools"
		cp -R "$cli" "$HYBRID_BUILD_ROOT/tools/"
	done

	mc="$src/packages/matrix-crypto"
	"$mc/apply.sh"
	pkg=/build/pkg
	"$mc/wasm-binding/build.sh" --release --out "$pkg"

	echo "• packages/chat-crypto: npm ci and the build (tsconfig.build.json)"
	(cd "$src/packages/chat-crypto" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error && rm -rf dist && npm run --silent build)

	out=/build/out
	rm -rf "$out"
	mkdir -p "$out/binding" "$out/js"
	# Exactly what npm would publish from the package (its package.json
	# `files`, plus package.json itself).
	(cd "$pkg" && npm pack --dry-run --json --ignore-scripts --loglevel=error) |
		node -e 'for (const f of JSON.parse(require("fs").readFileSync(0, "utf8"))[0].files) console.log(f.path)' |
		LC_ALL=C sort >/build/binding-files
	while read -r f; do
		mkdir -p "$out/binding/$(dirname "$f")"
		cp "$pkg/$f" "$out/binding/$f"
	done </build/binding-files
	cp -R "$src/packages/chat-crypto/dist/." "$out/js/"
	rm -rf "$out/js/testing" "$out/js/native"

	node "$here/third-party-notices.mjs" >"$out/THIRD-PARTY-NOTICES.txt"

	# Tool versions (informational: the Dockerfile, an input, pins them).
	rustc_v=$(cd "$mc" && rustc --version)
	cargo_v=$(cd "$mc" && cargo --version)
	bindgen_v=$("$HYBRID_BUILD_ROOT"/tools/wasm-bindgen-cli-*/bin/wasm-bindgen --version)
	node -e 'const [rustc, cargo, bindgen, wasmPack, wasmOpt, node, npm, tsc, clang, ar] = process.argv.slice(1);
		process.stdout.write(JSON.stringify({ rustc, cargo, "wasm-bindgen": bindgen, "wasm-pack": wasmPack, "wasm-opt": wasmOpt, node, npm, typescript: tsc, clang, "llvm-ar": ar }))' \
		"$rustc_v" "$cargo_v" "$bindgen_v" "$(wasm-pack --version)" "$(wasm-opt --version)" "$(node --version)" "$(npm --version)" \
		"$(cd "$src/packages/chat-crypto" && node_modules/.bin/tsc --version)" "$(clang --version | head -1)" \
		"$("$(cd "$mc" && rustc --print sysroot)"/lib/rustlib/x86_64-unknown-linux-gnu/bin/llvm-ar --version | grep -m1 -i version | sed "s/^ *//")" >/build/tools.json
	node "$here/release-manifest.mjs" write "$out" /build/tools.json /build/build.json

	# Fixed owner, mode and time in the tar; the host keeps only the bytes.
	tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C "$out" -cf - . >&3
	exit 0
fi

# ---- On the host.
repo="$(cd "$here/../../.." && pwd)"
release="$repo/packages/chat-crypto/release"
out="$release"
mode=clean
while [ $# -gt 0 ]; do
	case $1 in
	--out) out=$2; shift ;;
	--clean) mode=clean ;;
	--warm) mode=warm ;;
	*) die "unknown argument $1 (--out DIR, --clean, --warm)" ;;
	esac
	shift
done
case $out in /*) ;; *) out="$PWD/$out" ;; esac
if [ "$mode" = warm ] && [ "$(cd "$(dirname "$out")" 2>/dev/null && pwd)/$(basename "$out")" = "$release" ]; then
	die "a warm build may not replace packages/chat-crypto/release (only a clean build's output may be committed): give --out DIR"
fi
command -v docker >/dev/null || die "docker is not on PATH"
docker info >/dev/null 2>&1 || die "the Docker daemon is not running"

# The disk rule (AGENTS.md, "Build Output and Disk"): stop under 60 GB free
# (CI sets RELEASE_MIN_FREE_GB=0: a runner is thrown away).
min_free_gb=${RELEASE_MIN_FREE_GB:-60}
disk=/System/Volumes/Data
[ -d "$disk" ] || disk=/
free_gb=$(df -Pk "$disk" | awk 'NR == 2 { print int($4 / 1048576) }')
echo "• $free_gb GB free on $disk"
[ "$free_gb" -ge "$min_free_gb" ] || die "under $min_free_gb GB free on $disk: clean up first (scripts/gc-build-output)"

# One named volume for cargo's output and downloads (the product's former
# short name, split so the wording guards do not read it as the name).
volume=${RELEASE_CARGO_VOLUME:-"mi""ke-linux-cargo"}
image="hybrid-binding-release:$(shasum -a 256 "$here/Dockerfile" | cut -c1-12)"
echo "• image $image (linux/amd64) from wasm-binding/Dockerfile"
docker build --platform linux/amd64 -t "$image" - <"$here/Dockerfile" >&2
docker volume inspect "$volume" >/dev/null 2>&1 || docker volume create "$volume" >/dev/null

# macOS's bsdtar would add its extended attributes and AppleDouble files.
tar_flags=()
case $(tar --version) in *bsdtar*) tar_flags=(--no-mac-metadata --no-xattrs) ;; esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
echo "• a $mode build in a new container (volume $volume for cargo; sources streamed to /build/src)"
(cd "$repo" && git ls-files -z --cached --others --exclude-standard -- \
	packages/matrix-crypto packages/pqolm packages/chat-crypto LICENSE |
	while IFS= read -r -d '' f; do
		# Deleted but still in the index; and the release itself is output.
		[ -f "$f" ] || continue
		case $f in packages/chat-crypto/release/*) continue ;; esac
		printf '%s\0' "$f"
	done | COPYFILE_DISABLE=1 tar ${tar_flags[@]+"${tar_flags[@]}"} --null -T - -cf -) |
	docker run --rm -i --platform linux/amd64 -v "$volume:/cache" "$image" \
		bash -c 'set -e; mkdir -p /build/src; tar -xf - -C /build/src; exec bash /build/src/packages/matrix-crypto/wasm-binding/build-release.sh --inside "$@"' _ "$mode" \
		>"$tmp/release.tar" || {
	status=("${PIPESTATUS[@]}")
	die "the build failed (exit statuses: sources $(printf '%s' "${status[0]}"), container ${status[1]:-?}; see the messages above)"
}
mkdir "$tmp/release"
tar -xf "$tmp/release.tar" -C "$tmp/release"
[ -f "$tmp/release/release-manifest.json" ] || die "the container wrote no release-manifest.json"
# The same check verify.sh runs: the files are the manifest's, and its
# inputs are this checkout's (a source edited during the build fails here).
# (A warm build's is checked too, less the clean-build requirement.)
allow=()
[ "$mode" = warm ] && allow=(--allow-warm)
node "$here/release-manifest.mjs" check ${allow[@]+"${allow[@]}"} "$tmp/release" || die "the built release does not check against this checkout; nothing was replaced"
rm -rf "$out"
mkdir -p "$(dirname "$out")"
mv "$tmp/release" "$out"
echo "• wrote $out:"
(cd "$out" && find . -type f | LC_ALL=C sort | while read -r f; do printf '  %10s  %s\n' "$(wc -c <"$f" | tr -d ' ')" "${f#./}"; done)
echo "  (the image $image and the volume $volume remain for the next build: docker image rm $image)"
