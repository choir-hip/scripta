#!/usr/bin/env bash
# Build the native JSON-RPC sidecar binary (hybrid-crypto-host) into the
# shared cargo target directory configured by ../lib.sh.
#
#   native-host/build.sh             release build (default)
#   native-host/build.sh --dev       debug build (faster)
set -euo pipefail
host_dir=$(cd "$(dirname "$0")" && pwd)
. "$host_dir/../lib.sh"

profile=release
cargo_args=(--release)
while [ $# -gt 0 ]; do
	case $1 in
	--dev)
		profile=debug
		cargo_args=()
		;;
	--release)
		profile=release
		cargo_args=(--release)
		;;
	*)
		die "unknown argument $1 (--dev, --release)"
		;;
	esac
	shift
done

sdk_clone=$(repo_dir sdk)
[ -f "$sdk_clone/Cargo.toml" ] || die "no patched SDK at $sdk_clone; run apply.sh first"
command -v cargo >/dev/null || die "cargo is not on PATH"

export CARGO_TARGET_DIR="$build_root"
cargo build --manifest-path "$host_dir/Cargo.toml" "${cargo_args[@]}"
bin_path="$CARGO_TARGET_DIR/$profile/hybrid-crypto-host"
[ -x "$bin_path" ] || die "expected built binary at $bin_path"
printf '%s\n' "$bin_path"
