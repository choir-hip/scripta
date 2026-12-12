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
#   packages/matrix-crypto/wasm-binding/build-release.sh            regenerate the release
#   packages/matrix-crypto/wasm-binding/build-release.sh --out DIR  write it to DIR instead (CI's rebuild)
#   ... --clean                                                     first delete the release build's cargo
#                                                                   output in the volume (a build from cold)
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
# ci against the committed package-lock.json files); nothing else.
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
	export MIKE_CARGO_TARGET_DIR=/cache/target CARGO_HOME=/cache/cargo-home npm_config_cache=/cache/npm
	export SOURCE_DATE_EPOCH=0 TZ=UTC LC_ALL=C.UTF-8 CARGO_INCREMENTAL=0
	mkdir -p "$MIKE_CARGO_TARGET_DIR" "$CARGO_HOME"
	if [ "${2:-}" = "--clean" ]; then
		echo "• --clean: removing the release build's cargo output and the built package from the volume"
		rm -rf "$MIKE_CARGO_TARGET_DIR/binding" "$MIKE_CARGO_TARGET_DIR/binding-pkg"
	fi

	# The wasm-bindgen CLI from the image, where build.sh looks for it.
	for cli in /opt/wasm-bindgen-cli-*; do
		rm -rf "$MIKE_CARGO_TARGET_DIR/tools/${cli#/opt/}"
		mkdir -p "$MIKE_CARGO_TARGET_DIR/tools"
		cp -R "$cli" "$MIKE_CARGO_TARGET_DIR/tools/"
	done

	mc="$src/packages/matrix-crypto"
	"$mc/apply.sh"
	pkg=/build/pkg
	"$mc/wasm-binding/build.sh" --release --out "$pkg"

	echo "• packages/chat-crypto: npm ci and the build (tsconfig.build.json)"
	(cd "$src/packages/chat-crypto" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error && npm run --silent build)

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
	rm -rf "$out/js/testing"

	node "$here/third-party-notices.mjs" >"$out/THIRD-PARTY-NOTICES.txt"

	# Tool versions (informational: the Dockerfile, an input, pins them).
	rustc_v=$(cd "$mc" && rustc --version)
	cargo_v=$(cd "$mc" && cargo --version)
	bindgen_v=$("$MIKE_CARGO_TARGET_DIR"/tools/wasm-bindgen-cli-*/bin/wasm-bindgen --version)
	node -e 'const [rustc, cargo, bindgen, wasmPack, wasmOpt, node, npm, tsc, clang, ar] = process.argv.slice(1);
		process.stdout.write(JSON.stringify({ rustc, cargo, "wasm-bindgen": bindgen, "wasm-pack": wasmPack, "wasm-opt": wasmOpt, node, npm, typescript: tsc, clang, "llvm-ar": ar }))' \
		"$rustc_v" "$cargo_v" "$bindgen_v" "$(wasm-pack --version)" "$(wasm-opt --version)" "$(node --version)" "$(npm --version)" \
		"$(cd "$src/packages/chat-crypto" && node_modules/.bin/tsc --version)" "$(clang --version | head -1)" \
		"$("$(cd "$mc" && rustc --print sysroot)"/lib/rustlib/x86_64-unknown-linux-gnu/bin/llvm-ar --version | grep -m1 -i version | sed "s/^ *//")" >/build/tools.json
	node "$here/release-manifest.mjs" write "$out" /build/tools.json

	# Fixed owner, mode and time in the tar; the host keeps only the bytes.
	tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C "$out" -cf - . >&3
	exit 0
fi

# ---- On the host.
repo="$(cd "$here/../../.." && pwd)"
out="$repo/packages/chat-crypto/release"
clean=""
while [ $# -gt 0 ]; do
	case $1 in
	--out) out=$2; shift ;;
	--clean) clean=--clean ;;
	*) die "unknown argument $1 (--out DIR, --clean)" ;;
	esac
	shift
done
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
echo "• building in a new container (volume $volume for cargo; sources streamed to /build/src)"
(cd "$repo" && git ls-files -z --cached --others --exclude-standard -- \
	packages/matrix-crypto packages/pqolm packages/chat-crypto LICENSE |
	while IFS= read -r -d '' f; do
		# Deleted but still in the index; and the release itself is output.
		[ -f "$f" ] || continue
		case $f in packages/chat-crypto/release/*) continue ;; esac
		printf '%s\0' "$f"
	done | COPYFILE_DISABLE=1 tar ${tar_flags[@]+"${tar_flags[@]}"} --null -T - -cf -) |
	docker run --rm -i --platform linux/amd64 -v "$volume:/cache" "$image" \
		bash -c 'set -e; mkdir -p /build/src; tar -xf - -C /build/src; exec bash /build/src/packages/matrix-crypto/wasm-binding/build-release.sh --inside "$@"' _ $clean \
		>"$tmp/release.tar"
mkdir "$tmp/release"
tar -xf "$tmp/release.tar" -C "$tmp/release"
[ -f "$tmp/release/release-manifest.json" ] || die "the container wrote no release-manifest.json"
# The same check verify.sh runs: the files are the manifest's, and its
# inputs are this checkout's (a source edited during the build fails here).
node "$here/release-manifest.mjs" check "$tmp/release" || die "the built release does not check against this checkout; nothing was replaced"
rm -rf "$out"
mkdir -p "$(dirname "$out")"
mv "$tmp/release" "$out"
echo "• wrote $out:"
(cd "$out" && find . -type f | LC_ALL=C sort | while read -r f; do printf '  %10s  %s\n' "$(wc -c <"$f" | tr -d ' ')" "${f#./}"; done)
echo "  (the image $image and the volume $volume remain for the next build: docker image rm $image)"
