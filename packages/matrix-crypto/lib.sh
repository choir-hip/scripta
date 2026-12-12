# Shared by apply.sh, regen.sh and verify.sh. Not meant to be run directly.
#
# Each upstream repository has a short name used throughout:
#   sdk   matrix-rust-sdk        patches/sdk/   locks/sdk.Cargo.lock
#   wasm  matrix-sdk-crypto-wasm patches/wasm/  locks/wasm.Cargo.lock

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
upstream_dir="$here/.upstream"
# All of this repository's cargo build output goes to ONE folder shared by
# every checkout, worktree and agent on the machine (AGENTS.md, "Build
# output"): each private target/ folder is 5 to 30 GB, and a handful of them
# fill the disk. Builds wait on cargo's lock when two run at once. Never
# point this inside a worktree or a scratch directory.
# HYBRID_BUILD_ROOT is the same override under a name the scripts in the
# name-guarded folders (wasm-binding/ and the rest) can write.
build_root=${HYBRID_BUILD_ROOT:-${MIKE_CARGO_TARGET_DIR:-$HOME/.cache/mike-cargo-target}}
mkdir -p "$build_root"
# shellcheck source=UPSTREAM
. "$here/UPSTREAM"

repos="sdk wasm"

# The commits apply.sh makes are deterministic: the same series on the same
# pin always gives the same commit SHAs.
export GIT_COMMITTER_NAME=upstream-patches
export GIT_COMMITTER_EMAIL=upstream-patches@localhost.invalid

repo_url() { case $1 in sdk) echo "$SDK_URL" ;; wasm) echo "$WASM_URL" ;; esac; }
repo_sha() { case $1 in sdk) echo "$SDK_SHA" ;; wasm) echo "$WASM_SHA" ;; esac; }
repo_dir() { case $1 in sdk) echo "$upstream_dir/$SDK_DIR" ;; wasm) echo "$upstream_dir/$WASM_DIR" ;; esac; }
series_dir() { echo "$here/patches/$1"; }
lock_file() { echo "$here/locks/$1.Cargo.lock"; }
stamp_file() { echo "$upstream_dir/$1.applied"; }

die() {
	echo "✗ $*" >&2
	exit 1
}

# The patch files of a series, in order (may be none).
series_files() {
	find "$(series_dir "$1")" -maxdepth 1 -name '*.patch' | LC_ALL=C sort
}

# A hash of the series' contents: changes whenever a patch is added, removed
# or edited.
series_hash() {
	local files
	files=$(series_files "$1")
	{
		repo_sha "$1"
		for f in $files; do
			basename "$f"
			cat "$f"
		done
	} | shasum -a 256 | cut -d' ' -f1
}

# Working-tree changes other than Cargo.lock (which apply.sh copies in from
# locks/ and is never part of a patch).
local_changes() {
	git -C "$(repo_dir "$1")" status --porcelain --untracked-files=all | grep -v '^ M Cargo.lock$' || true
}
