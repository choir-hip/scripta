#!/usr/bin/env bash
# Build hybrid-crypto-ffi and generate Swift/Kotlin bindings + xcframework / Android .so.
#
#   ffi-binding/build.sh --host [--dev|--release]
#   ffi-binding/build.sh --ios [--dev|--release]
#   ffi-binding/build.sh --android [--dev|--release]
#   ffi-binding/build.sh --all [--dev|--release]
#
# All cargo build artifacts and packaged outputs go under $build_root
# (never inside the worktree).
set -euo pipefail
ffi_dir=$(cd "$(dirname "$0")" && pwd)
. "$ffi_dir/../lib.sh"

sdk_clone=$(repo_dir sdk)
[ -f "$sdk_clone/Cargo.toml" ] || die "no patched SDK at $sdk_clone; run apply.sh first"
command -v cargo >/dev/null || die "cargo is not on PATH"

export CARGO_TARGET_DIR="$build_root"
dist_root="$CARGO_TARGET_DIR/hybrid-crypto-ffi-dist"

mode=""
profile="release"
cargo_profile_args=(--release)

while [ $# -gt 0 ]; do
	case $1 in
	--host | --ios | --android | --all)
		mode=$1
		;;
	--dev | --debug)
		profile="debug"
		cargo_profile_args=()
		;;
	--release)
		profile="release"
		cargo_profile_args=(--release)
		;;
	*)
		die "unknown argument $1 (--host | --ios | --android | --all, --dev | --release)"
		;;
	esac
	shift
done

[ -n "$mode" ] || die "specify one of --host, --ios, --android, --all"

run_bindgen() {
	local lib_path=$1 lang=$2 out_dir=$3
	rm -rf "$out_dir"
	mkdir -p "$out_dir"
	cargo run --locked --manifest-path "$ffi_dir/Cargo.toml" --bin uniffi-bindgen -- \
		generate --library "$lib_path" --language "$lang" --out-dir "$out_dir"
}

prepare_swift_headers() {
	local swift_gen=$1 headers_dir=$2
	rm -rf "$headers_dir"
	mkdir -p "$headers_dir"
	cp "$swift_gen"/*.h "$headers_dir/"
	for mm in "$swift_gen"/*.modulemap; do
		[ -f "$mm" ] || continue
		cat "$mm"
		printf '\n'
	done >"$headers_dir/module.modulemap"
}

build_host() {
	echo "▶ Building host hybrid-crypto-ffi ($profile)..."
	cargo build --locked --manifest-path "$ffi_dir/Cargo.toml" "${cargo_profile_args[@]}"

	local host_lib=""
	if [ -f "$CARGO_TARGET_DIR/$profile/libhybrid_crypto_ffi.dylib" ]; then
		host_lib="$CARGO_TARGET_DIR/$profile/libhybrid_crypto_ffi.dylib"
	elif [ -f "$CARGO_TARGET_DIR/$profile/libhybrid_crypto_ffi.so" ]; then
		host_lib="$CARGO_TARGET_DIR/$profile/libhybrid_crypto_ffi.so"
	else
		die "expected host dylib in $CARGO_TARGET_DIR/$profile"
	fi

	local host_dist="$dist_root/host"
	local swift_out="$host_dist/swift"
	local kotlin_out="$host_dist/kotlin"
	local headers_dir="$host_dist/headers"
	rm -rf "$host_dist"
	mkdir -p "$host_dist"

	run_bindgen "$host_lib" swift "$swift_out"
	run_bindgen "$host_lib" kotlin "$kotlin_out"
	prepare_swift_headers "$swift_out" "$headers_dir"

	echo "Host library: $host_lib ($(wc -c <"$host_lib" | tr -d ' ') bytes)"
	echo "Swift files:"
	ls -lh "$swift_out"
	echo "Kotlin files:"
	find "$kotlin_out" -type f | sort

	if command -v swiftc >/dev/null; then
		echo "▶ Compiling and running Swift host probe..."
		swiftc -parse-as-library -emit-module -emit-object -module-name HybridCryptoFFI \
			-I "$headers_dir" \
			-Xcc -fmodule-map-file="$headers_dir/module.modulemap" \
			"$swift_out/HybridCryptoFFI.swift" \
			-o "$host_dist/HybridCryptoFFI.o" \
			-emit-module-path "$host_dist/HybridCryptoFFI.swiftmodule"

		swiftc "$ffi_dir/probes/swift_probe.swift" \
			"$host_dist/HybridCryptoFFI.o" \
			-I "$host_dist" \
			-I "$headers_dir" \
			-Xcc -fmodule-map-file="$headers_dir/module.modulemap" \
			-L "$CARGO_TARGET_DIR/$profile" \
			-lhybrid_crypto_ffi \
			-Xlinker -rpath -Xlinker "$CARGO_TARGET_DIR/$profile" \
			-o "$host_dist/swift_probe"

		"$host_dist/swift_probe"
	else
		die "swiftc is required to verify the host Swift probe"
	fi
}

build_ios() {
	command -v xcodebuild >/dev/null || die "xcodebuild is required for --ios"
	command -v xcrun >/dev/null || die "xcrun is required for --ios"

	export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-16.0}"
	export IOS_SDK_PATH
	IOS_SDK_PATH=$(xcrun --show-sdk-path --sdk iphoneos)

	echo "▶ Building iOS device (aarch64-apple-ios, $profile, deployment target $IPHONEOS_DEPLOYMENT_TARGET)..."
	cargo build --locked --manifest-path "$ffi_dir/Cargo.toml" --lib "${cargo_profile_args[@]}" --target aarch64-apple-ios

	echo "▶ Building iOS simulator (aarch64-apple-ios-sim, $profile, deployment target $IPHONEOS_DEPLOYMENT_TARGET)..."
	cargo build --locked --manifest-path "$ffi_dir/Cargo.toml" --lib "${cargo_profile_args[@]}" --target aarch64-apple-ios-sim

	local ios_a="$CARGO_TARGET_DIR/aarch64-apple-ios/$profile/libhybrid_crypto_ffi.a"
	local sim_a="$CARGO_TARGET_DIR/aarch64-apple-ios-sim/$profile/libhybrid_crypto_ffi.a"
	[ -f "$ios_a" ] || die "missing iOS device staticlib: $ios_a"
	[ -f "$sim_a" ] || die "missing iOS simulator staticlib: $sim_a"

	local ios_dist="$dist_root/ios"
	local gen_dir="$ios_dist/generated"
	local headers_dir="$ios_dist/headers"
	local sources_dir="$ios_dist/Sources"
	local xcf="$ios_dist/HybridCryptoFFI.xcframework"
	rm -rf "$ios_dist"
	mkdir -p "$ios_dist" "$sources_dir"

	run_bindgen "$ios_a" swift "$gen_dir"
	prepare_swift_headers "$gen_dir" "$headers_dir"
	mv "$gen_dir"/*.swift "$sources_dir/"

	xcodebuild -create-xcframework \
		-library "$ios_a" \
		-headers "$headers_dir" \
		-library "$sim_a" \
		-headers "$headers_dir" \
		-output "$xcf"

	echo "iOS device staticlib:    $ios_a ($(wc -c <"$ios_a" | tr -d ' ') bytes)"
	echo "iOS simulator staticlib: $sim_a ($(wc -c <"$sim_a" | tr -d ' ') bytes)"
	echo "XCFramework:             $xcf ($(du -sh "$xcf" | cut -f1))"
	ls -lh "$sources_dir"
}

detect_android_ndk() {
	if [ -n "${ANDROID_NDK_HOME:-}" ] && [ -d "$ANDROID_NDK_HOME" ]; then
		return 0
	fi
	local candidate=""
	for base in "$HOME/Library/Android/sdk/ndk" "${ANDROID_HOME:-}/ndk" "${ANDROID_SDK_ROOT:-}/ndk"; do
		[ -d "$base" ] || continue
		candidate=$(find "$base" -mindepth 1 -maxdepth 1 -type d | LC_ALL=C sort | tail -n 1 || true)
		if [ -n "$candidate" ]; then
			export ANDROID_NDK_HOME="$candidate"
			return 0
		fi
	done
	die "ANDROID_NDK_HOME is not set and no Android NDK was found"
}

build_android() {
	command -v cargo-ndk >/dev/null || die "cargo-ndk is required for --android"
	detect_android_ndk
	echo "▶ Using ANDROID_NDK_HOME=$ANDROID_NDK_HOME"

	local android_dist="$dist_root/android"
	local jni_dir="$android_dist/jniLibs"
	local kotlin_out="$android_dist/kotlin"
	rm -rf "$android_dist"
	mkdir -p "$jni_dir"

	echo "▶ Building Android arm64-v8a ($profile)..."
	cargo ndk -t arm64-v8a -o "$jni_dir" build --locked --manifest-path "$ffi_dir/Cargo.toml" --lib "${cargo_profile_args[@]}"

	local so_path="$jni_dir/arm64-v8a/libhybrid_crypto_ffi.so"
	[ -f "$so_path" ] || die "missing Android .so at $so_path"

	run_bindgen "$so_path" kotlin "$kotlin_out"

	echo "Android arm64-v8a .so: $so_path ($(wc -c <"$so_path" | tr -d ' ') bytes)"
	echo "Kotlin generated files:"
	find "$kotlin_out" -type f | sort
}

# Enter ffi_dir so rustup resolves ../rust-toolchain.toml regardless of caller cwd.
cd "$ffi_dir"

case $mode in
--host)
	build_host
	;;
--ios)
	build_ios
	;;
--android)
	build_android
	;;
--all)
	build_host
	build_ios
	build_android
	;;
esac
