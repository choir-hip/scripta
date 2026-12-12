#!/usr/bin/env bash
# The one entry point that checks packages/matrix-crypto end to end: apply the
# series to the pinned upstream commits, enforce the containment tripwires,
# build every crate that matters with and without the x-hybrid-olm feature,
# run upstream's own matrix-sdk-crypto unit tests with the feature off and
# on, run the series' own tests (series-tests/) both ways, and build and
# test the browser binding (wasm-binding/). Run it from anywhere; it stops
# at the first failure and exits non-zero.
#
#   packages/matrix-crypto/verify.sh       everything
#   npm run verify -- matrix-crypto        the same, from the repository root
#
# Needs: git, rustup (the toolchain is pinned in rust-toolchain.toml and
# installed on first use, with the wasm32 target), and network access to
# github.com (apply.sh clones upstream anonymously over https) and crates.io.
# The IndexedDB tests need wasm-pack and Google Chrome (wasm-pack fetches the
# matching chromedriver). The browser binding (wasm-binding/) needs wasm-pack,
# binaryen's wasm-opt version 133, Node 22 with npm (its build installs Babel
# from wasm-binding/package-lock.json), clang with the wasm32 target, and
# Chrome for its browser test (see wasm-binding/build.sh). Without wasm-pack
# or Chrome this script fails, unless MATRIX_CRYPTO_SKIP_BROWSER=1
# acknowledges that the tests run in Chrome are skipped; the skip is then
# printed in the result. The skip never covers the binding's build, export
# check or Node tests: without wasm-pack or wasm-opt those fail.
# Build output goes to target/ in this directory; the clones to .upstream/.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"
cd "$here"

# ---- Tripwires. The series stops being "contained" (and this script fails)
# past these limits; see README.md "Containment".
max_upstream_lines=2000
# Store schema migrations in upstream. A patch that touches any of these, or
# changes a schema version or migration list line in the stores, is a schema
# change: rebases would collide with upstream's numbering every release.
schema_paths=(
	crates/matrix-sdk-indexeddb/src/crypto_store/migrations/
	crates/matrix-sdk-indexeddb/src/state_store/migrations.rs
	crates/matrix-sdk-indexeddb/src/event_cache_store/migrations.rs
	crates/matrix-sdk-indexeddb/src/media_store/migrations.rs
	crates/matrix-sdk-sqlite/migrations/
	crates/matrix-sdk-base/src/store/migration_helpers.rs
)
# Lines that set a schema version or wire a migration, in store files that
# also hold code later patches must change (crypto_store.rs and friends).
schema_line_pattern='DATABASE_VERSION|SCHEMA_VERSION|set_db_version|include_str!\("\.\./migrations/'
schema_line_files=(crates/matrix-sdk-sqlite/src/ crates/matrix-sdk-indexeddb/src/)

started=$SECONDS
step=0
summary=()

run() {
	local label=$1 t0=$SECONDS
	shift
	step=$((step + 1))
	printf '\n▶ [%s] %s\n' "$step" "$label" >&2
	"$@"
	summary+=("$(printf '%4ss  %s' $((SECONDS - t0)) "$label")")
}

command -v git >/dev/null || die "git is not on PATH"
command -v cargo >/dev/null || die "cargo is not on PATH (install rustup: https://rustup.rs)"
# rustup installs the pinned toolchain on first use; resolve it from here.
echo "rust: $(rustc --version)  $(git --version)"

# ---- 1. Apply the series.
run "apply.sh: clone the pins and apply the series" ./apply.sh

sdk=$(repo_dir sdk)
tests_crate="$here/series-tests"
wasm=$(repo_dir wasm)

# ---- 2. Containment counter and tripwires (no compiling).
# Lines of the series inside upstream test code: whole files under tests/
# directories or named *tests.rs / test_helpers.rs, plus the attributes that
# ignore an upstream test with the feature on. Everything else counts as
# production code.
test_paths=('*/tests/*' '*tests.rs' '*test_helpers.rs')
test_lines() {
	local dir=$1 sha=$2 in_files attrs
	in_files=$(git -C "$dir" diff --numstat "$sha" HEAD -- "${test_paths[@]}" | awk '{s += $1 + $2} END {print s + 0}')
	attrs=$(git -C "$dir" diff -U0 "$sha" HEAD -- . "${test_paths[@]/#/:!}" |
		grep -cE '^[+-][^+-].*cfg_attr\(feature = "x-hybrid-olm", ignore' || true)
	echo $((in_files + attrs))
}
containment() {
	local total=0 tests=0 name dir sha stat ins del tst
	for name in $repos; do
		dir=$(repo_dir "$name")
		sha=$(repo_sha "$name")
		# The committed series only: Cargo.lock is copied in from locks/
		# and is not part of any patch.
		stat=$(git -C "$dir" diff --shortstat "$sha" HEAD)
		ins=$(echo "$stat" | sed -n 's/.* \([0-9][0-9]*\) insertion.*/\1/p')
		del=$(echo "$stat" | sed -n 's/.* \([0-9][0-9]*\) deletion.*/\1/p')
		ins=${ins:-0}
		del=${del:-0}
		tst=$(test_lines "$dir" "$sha")
		echo "  $name: ${stat:- no changes} → $((ins + del)) lines ($((ins + del - tst)) production, $tst test)"
		total=$((total + ins + del))
		tests=$((tests + tst))
	done
	echo "containment counter: $total lines added+removed inside upstream files (limit $max_upstream_lines): $((total - tests)) production, $tests test"
	echo "  outside upstream, not counted: the series' glue crate, $(cat "$here"/glue/src/*.rs | wc -l | tr -d ' ') lines (glue/src)"
	[ "$total" -le "$max_upstream_lines" ] ||
		die "the series changes $total lines inside upstream files, over the $max_upstream_lines-line tripwire: not contained, escalate (README.md)"

	local touched
	touched=$(git -C "$sdk" diff --name-only "$SDK_SHA" HEAD -- "${schema_paths[@]}")
	[ -z "$touched" ] || die "the series touches upstream store schema migrations (tripwire):
$touched"
	touched=$(git -C "$sdk" diff -U0 "$SDK_SHA" HEAD -- "${schema_line_files[@]}" |
		grep -E '^[+-][^+-]' | grep -E "$schema_line_pattern" || true)
	[ -z "$touched" ] || die "the series changes a store schema version or migration line (tripwire):
$touched"
	echo "store schema: untouched (${#schema_paths[@]} migration paths and the version lines checked)"
}
run "containment counter and store-schema tripwire" containment

# ---- 3. The series and lockfiles say what they should.
series_guards() {
	local brand files
	brand=$(sed -n 's/^ *"name": *"\([^"]*\)".*/\1/p' "$here/../brand/brand.json")
	# The patches, and the crates of ours they build with.
	files=$(series_files sdk; series_files wasm; find "$here/glue" "$here/series-tests" "$here/idb-tests" -type f \( -name '*.rs' -o -name 'Cargo.toml' \) -not -path '*/target/*'
		find "$here/wasm-binding" -type f \( -name '*.rs' -o -name 'Cargo.toml' -o -name '*.mjs' -o -name '*.sh' -o -name '*.html' -o -name 'package.json' -o -name NOTICE \) -not -path '*/node_modules/*'
		find "$here/test-support" -type f -name '*.mjs')
	# Protocol and code identifiers stay free of the product name (and of any
	# claim the audit has not cleared).
	# shellcheck disable=SC2086
	if [ -n "$files" ] && grep -n -i -w -E "${brand:-mike}|mike|choir|post-quantum|quantum" $files; then
		die "the series names the product or makes a claim it must not (lines above)"
	fi
	local name lock count
	for name in $repos; do
		lock=$(lock_file "$name")
		[ -f "$lock" ] || die "locks/$name.Cargo.lock is missing; run regen.sh"
		count=$(grep -c '^name = "vodozemac"$' "$lock" || true)
		[ "$count" = 1 ] || die "locks/$name.Cargo.lock has $count vodozemac packages, not exactly one"
		grep -A1 '^name = "vodozemac"$' "$lock" | grep -q '^version = "0.12.0"$' ||
			die "locks/$name.Cargo.lock does not resolve vodozemac 0.12.0"
		grep -q '^name = "pqolm"$' "$lock" || die "locks/$name.Cargo.lock does not contain pqolm"
		echo "  $name: one vodozemac 0.12.0, pqolm by path"
	done
	if grep -q 'git+https://github.com/matrix-org/matrix-rust-sdk' "$(lock_file wasm)"; then
		die "locks/wasm.Cargo.lock still resolves a matrix-rust-sdk crate from git, not from the patched checkout"
	fi
	echo "  wasm: every matrix-rust-sdk crate comes from the patched checkout"
	# The series' own test crate resolves every crate it shares with the
	# patched workspace to exactly the same package as locks/sdk.Cargo.lock.
	local extra
	extra=$(comm -23 <(lock_entries "$tests_crate/Cargo.lock") <(lock_entries "$(lock_file sdk)") |
		grep -v '^name = "matrix-crypto-series-tests"' || true)
	[ -z "$extra" ] || die "series-tests/Cargo.lock resolves packages that locks/sdk.Cargo.lock does not:
$extra"
	echo "  series-tests: every package as in locks/sdk.Cargo.lock"
	extra=$(comm -23 <(lock_entries "$here/idb-tests/Cargo.lock") <(lock_entries "$(lock_file sdk)") |
		grep -v '^name = "matrix-crypto-idb-tests"' || true)
	[ -z "$extra" ] || die "idb-tests/Cargo.lock resolves packages that locks/sdk.Cargo.lock does not:
$extra"
	echo "  idb-tests: every package as in locks/sdk.Cargo.lock"
	# The browser binding's crate builds on the binding's tree: as
	# locks/wasm.Cargo.lock resolves it.
	extra=$(comm -23 <(lock_entries "$here/wasm-binding/Cargo.lock") <(lock_entries "$(lock_file wasm)") |
		grep -v '^name = "hybrid-crypto-wasm"' || true)
	[ -z "$extra" ] || die "wasm-binding/Cargo.lock resolves packages that locks/wasm.Cargo.lock does not:
$extra"
	echo "  wasm-binding: every package as in locks/wasm.Cargo.lock"
}
# One line per [[package]] entry of a lockfile: name, version and source.
lock_entries() { awk '/^\[\[package\]\]/ {if (e) print e; e = ""; p = 1; next} p && /^(name|version|source) = / {e = e $0 " "} END {if (e) print e}' "$1" | sort; }
run "series and lockfile guards" series_guards

# ---- 4. Builds. Every cargo call is --locked against the committed lockfile.
sdk_cargo() { (cd "$sdk" && CARGO_TARGET_DIR="$build_root/sdk" cargo "$@" --locked); }
wasm_cargo() { (cd "$wasm" && CARGO_TARGET_DIR="$build_root/wasm" cargo "$@" --locked); }

run "matrix-sdk-crypto native, feature off" sdk_cargo check -p matrix-sdk-crypto
run "matrix-sdk-crypto native, feature on" sdk_cargo check -p matrix-sdk-crypto --features x-hybrid-olm
run "matrix-sdk-crypto wasm32, feature on" sdk_cargo check -p matrix-sdk-crypto --target wasm32-unknown-unknown --features js,x-hybrid-olm
run "matrix-sdk-indexeddb wasm32, feature on" sdk_cargo check -p matrix-sdk-indexeddb --target wasm32-unknown-unknown --features x-hybrid-olm
run "matrix-sdk-sqlite native, feature on" sdk_cargo check -p matrix-sdk-sqlite --features x-hybrid-olm
run "matrix-sdk-crypto-ffi native, feature on" sdk_cargo check -p matrix-sdk-crypto-ffi --features x-hybrid-olm
run "matrix-sdk-crypto-wasm binding wasm32, feature off" wasm_cargo check --target wasm32-unknown-unknown
run "matrix-sdk-crypto-wasm binding wasm32, feature on" wasm_cargo check --target wasm32-unknown-unknown --features x-hybrid-olm

# ---- 4b. pqolm's wasm-bindgen exports (its own WebAssembly test surface)
# compile only with its `wasm` feature. Nothing in the binding's graph may
# turn that on, or the binding's module would export them. Checked on the
# feature graph, which needs no build; reading the built module's export
# section (packages/pqolm/wasm-tests/exports.mjs) needs a full wasm build of
# the binding and was done by hand for work package S3.1b.
pqolm_wasm_exports_off() {
	local tree
	tree=$(wasm_cargo tree --target wasm32-unknown-unknown --features x-hybrid-olm -e features -i pqolm)
	echo "$tree" | grep -q '^pqolm v' || die "pqolm is not in the binding's graph with x-hybrid-olm on"
	if echo "$tree" | grep -q 'pqolm feature "wasm"'; then
		die "the binding's graph turns on pqolm's \`wasm\` feature: its wasm-bindgen exports would land in the binding"
	fi
	echo "  pqolm in the binding: $(echo "$tree" | grep -o 'pqolm feature "[a-z]*"' | sort -u | tr '\n' ' ')(no \`wasm\`)"
}
run "pqolm's wasm exports stay out of the binding (feature graph)" pqolm_wasm_exports_off

# ---- 5. Upstream's own matrix-sdk-crypto unit tests, as the regression gate.
# Upstream's result at the pin (`cargo test -p matrix-sdk-crypto --lib`)
# depends on the platform, because upstream compiles some tests only on some
# (README.md "Upstream tests by platform"). Each platform's numbers were
# measured on it; a platform without them fails here.
#   macOS: 474 passed, 0 failed, 1 ignored (498 with the bindings' features)
#   Linux: 476 passed, 0 failed, 1 ignored (500 with the bindings' features):
#          macOS's tests and the two below
# The one ignored test is ignored by upstream itself, on every platform.
baseline_ignored=store::memorystore::integration_tests::cryptostore_integration_tests::test_save_inbound_group_session_from_old_backup
# Upstream tests compiled only on Linux (of the two platforms measured):
# `#[cfg(target_os = "linux")]` and `#[cfg(not(target_os = "macos"))]`.
linux_only_tests=(
	session_manager::sessions::tests::test_session_unwedging
	verification::machine::tests::test_timing_out
)
case $(uname -s) in
Darwin)
	platform=macOS
	baseline_passed=474
	baseline_passed_bindings=498
	platform_tests=()
	;;
Linux)
	platform=Linux
	baseline_passed=476
	baseline_passed_bindings=500
	platform_tests=("${linux_only_tests[@]}")
	;;
*) die "no upstream test baseline for $(uname -s): measure one (README.md \"Upstream tests by platform\")" ;;
esac
# Upstream tests ignored with the feature on: the first four build a
# classical Olm session with a device that lists only the hybrid algorithm
# (series tests initiator::* test the hybrid equivalents);
# the fifth tests upstream's own timer rotation of the fallback key, which the
# prekey store replaces; the last expects no further upload after a key
# upload response that leaves the hybrid count out, which means none on the
# homeserver (series test prekeys::test_an_upload_response_without_the_hybrid_count_means_none).
ignored_with_feature=(
	session_manager::sessions::tests::test_session_creation
	session_manager::sessions::tests::test_session_creation_waits_for_keys_query
	session_manager::sessions::tests::test_failure_handling
	session_manager::sessions::tests::test_failed_devices_handling
	olm::account::tests::test_fallback_key_creation
	machine::tests::test_keys_for_upload
)
# Upstream tests that FAIL with the feature on, each pinned to its cause
# ("name | cause": after whitespace is collapsed, the test's output must
# contain the cause), grouped by the refusal or rule that makes them fail, and
# each group names the series tests that check the rule itself. Upstream's
# test helpers set up hybrid sessions with the feature on, and the one that
# stores two users' devices in each other's machine cross-signs them; tests
# that make their machines otherwise meet the trust gate first. Each must
# fail, and for its pinned cause: one that passes, or fails for another
# reason, fails the check.
failing_with_feature=(
	# trust (13): SPEC 1: these tests make their machines without the shared helper that cross-signs two users (two devices of one user, other helpers, fixtures), so their devices are not signed by a verified (own) or unviolated (other) identity: no session is used or made with them, nothing is sent to them, and an own-identity room share stops at CrossSigningNotSetup. Series tests trust::*.
	'gossiping::machine::tests::test_secret_broadcasting | called `Result::unwrap()` on an `Err` value: MissingSession'
	'machine::tests::send_encrypted_to_device::test_excluding_insecure_does_not_prevent_key_events_being_processed | Should have encrypted the content: MissingSession'
	'machine::tests::send_encrypted_to_device::test_excluding_insecure_means_custom_to_device_events_from_unverified_devices_are_utd | Should have encrypted the content: MissingSession'
	'machine::tests::test_missing_sessions_calculation | called `Option::unwrap()` on a `None` value'
	'session_manager::group_sessions::tests::test_changing_encryption_settings | called `Option::unwrap()` on a `None` value'
	'session_manager::group_sessions::tests::test_key_recipient_collecting | called `Option::unwrap()` on a `None` value'
	'session_manager::group_sessions::tests::test_no_olm_sent_once | called `Option::unwrap()` on a `None` value'
	'session_manager::group_sessions::tests::test_no_olm_withheld_only_sent_once | called `Result::unwrap()` on an `Err` value: SessionRecipientCollectionError(CrossSigningNotSetup)'
	'session_manager::group_sessions::tests::test_ratcheted_sharing | called `Option::unwrap()` on a `None` value'
	'session_manager::group_sessions::tests::test_resend_session_after_unwedging | assertion `left == right` failed left: 1 right: 0'
	'session_manager::group_sessions::tests::test_sharing | called `Option::unwrap()` on a `None` value'
	'session_manager::group_sessions::tests::test_sharing_withheld_only_trusted | called `Option::unwrap()` on a `None` value'
	'store::crypto_store_wrapper::test::test_cache_cleared_after_device_update | called `Result::unwrap()` on an `Err` value: MissingSession'
	# strategy (12): SPEC 1: identity-based sharing is forced whatever strategy the test asks for (so a device the test expects withheld from, cross-signed by the shared helper, gets the room key), and a pin violation stops the share (VerifiedUserChangedIdentity) until acknowledged. Series tests trust::*.
	'machine::tests::test_withheld_unverified | Deserialize should work: Error("missing field `code`", line: 1, column: 3507)'
	'session_manager::group_sessions::share_strategy::tests::dehydrated_device::test_all_devices_strategy_should_not_share_with_dehydrated_device_of_verification_violation_user | called `Result::unwrap()` on an `Err` value: SessionRecipientCollectionError(VerifiedUserChangedIdentity(["@bo'
	'session_manager::group_sessions::share_strategy::tests::dehydrated_device::test_all_devices_strategy_should_share_with_verified_device_of_pin_violation_user | called `Result::unwrap()` on an `Err` value: SessionRecipientCollectionError(VerifiedUserChangedIdentity(["@bo'
	'session_manager::group_sessions::share_strategy::tests::dehydrated_device::test_error_on_verification_problem_strategy_should_share_with_verified_device_of_pin_violation_user | called `Result::unwrap()` on an `Err` value: SessionRecipientCollectionError(VerifiedUserChangedIdentity(["@bo'
	'session_manager::group_sessions::share_strategy::tests::dehydrated_device::test_identity_based_strategy_should_share_with_verified_device_of_pin_violation_user | called `Result::unwrap()` on an `Err` value: SessionRecipientCollectionError(VerifiedUserChangedIdentity(["@bo'
	'session_manager::group_sessions::share_strategy::tests::test_error_on_unsigned_of_verified_owner_is_us | value: `Ok(CollectRecipientsResult { should_rotate: false, devices: {"@alice:localhost": [DeviceData {'
	'session_manager::group_sessions::share_strategy::tests::test_error_on_unsigned_of_verified_resolve_by_whitelisting | assertion `left == right` failed left: 2 right: 1'
	'session_manager::group_sessions::share_strategy::tests::test_error_on_unsigned_of_verified_users | value: `Ok(CollectRecipientsResult { should_rotate: false, devices: {"@bob:localhost": [DeviceData { user_id:'
	'session_manager::group_sessions::share_strategy::tests::test_own_verified_identity_changed | value: `Err(SessionRecipientCollectionError(SendingFromUnverifiedDevice))`'
	'session_manager::group_sessions::share_strategy::tests::test_share_with_only_trusted_strategy | assertion failed: good_devices_shared.unwrap().is_empty()'
	'session_manager::group_sessions::share_strategy::tests::test_share_with_per_device_strategy_to_all | assertion `left == right` failed left: 1 right: 2'
	'session_manager::group_sessions::share_strategy::tests::test_should_not_error_on_unsigned_of_signed_but_unverified | called `Result::unwrap()` on an `Err` value: SessionRecipientCollectionError(SendingFromUnverifiedDevice)'
	# backup (7): SPEC 12: no key backup; its key is neither kept, gossiped nor requested. Series tests refusals::*backup*.
	'backups::tests::test_import_backed_up_room_keys | assertion failed pattern: `Some(session)` value: `None`'
	'backups::tests::test_memory_store_backups | Created a backup request successfully'
	'gossiping::machine::tests::test_secret_share_cycle | assertion failed: !alice_machine.inner.outgoing_requests.read().is_empty()'
	'machine::tests::decryption_verification_state::test_backup_imported_session_stays_legacy_after_keys_query | Decryption did not succeed with CrossSignedOrLegacy'
	'machine::tests::test_fix_incorrect_usage_of_backup_key_causing_decryption_errors | called `Option::unwrap()` on a `None` value'
	'machine::tests::test_request_missing_secrets | assertion failed: should_query_secrets'
	'machine::tests::test_request_missing_secrets_cross_signed | assertion failed: should_query_secrets'
	# export (8): SPEC 12 (decision): room keys and secrets bundles are neither exported nor imported; an export of a hybrid session has no classical form. Series tests refusals::*export*/*import*.
	'file_encryption::key_export::tests::test_importing_better_session | assertion `left == right` failed left: RoomKeyImportResult { imported_count: 0, total_count: 1, keys: {} }'
	'file_encryption::key_export::tests::test_session_encrypt | assertion failed: !export.is_empty()'
	'olm::tests::test_group_session_export | called `Result::unwrap()` on an `Err` value: Algorithm("x.megolm.v1.aes-sha2.olm-mlkem768")'
	'store::tests::test_export_room_keys_provides_selected_keys | assertion `left == right` failed left: 0 right: 2'
	'store::tests::test_export_room_keys_stream_can_provide_a_subset_of_keys | assertion `left == right` failed left: 0 right: 1'
	'store::tests::test_export_room_keys_stream_can_provide_all_keys | assertion `left == right` failed left: 0 right: 2'
	'store::tests::test_export_secrets_bundle | We should be able to export the secrets bundle, now that we have the cross-signing keys: Store(Backend(Custom'
	'store::tests::test_import_room_keys_notifies_stream | We should have received an update of room key infos'
	# history (1): SPEC 12: no history bundles (MSC4268); every session is withheld as history not shared. Series tests refusals::*history*.
	'store::tests::test_receive_room_key_bundle | assertion `left == right` failed left: 0 right: 1'
	# requests (1): SPEC 12 (decision): no room key requests, sent (even one stored unsent) or answered, and no forwarded room keys. Series tests responder::test_no_room_key_is_requested_or_accepted_forwarded_between_own_devices, responder::test_a_room_key_request_left_unsent_by_an_older_build_is_not_sent.
	'gossiping::machine::tests::test_re_request_keys | called `Result::unwrap()` on an `Err` value: EventError(UnsupportedAlgorithm)'
	# stock (1): SPEC 12: classical Olm sessions and stock Megolm rooms are refused. Series tests classical::*, room::*.
	'olm::session::tests::test_encryption_and_decryption | called `Result::unwrap()` on an `Err` value: EventError(UnsupportedAlgorithm)'
	# signed (5): SPEC 1: the shared helper cross-signs its two users, so a test that expects their devices unsigned, or signs them itself later, finds them signed already. Series tests trust::*.
	'machine::tests::decryption_verification_state::test_decryption_trust_requirement | Decryption succeeded with CrossSignedOrLegacy'
	'machine::tests::decryption_verification_state::test_decryption_verification_state | assertion `left == right` failed left: Unverified(UnsignedDevice) right: Unverified(UnverifiedIdentity)'
	'machine::tests::megolm_sender_data::test_update_device_info_senderdata_on_keys_query | We should have received an update of room key infos'
	'machine::tests::send_encrypted_to_device::test_send_encrypted_to_device | assertion `left matches right` failed left: Unverified(UnverifiedIdentity) right:'
	'machine::tests::test_session_encryption_info_can_be_fetched | assertion `left == right` failed left: Unverified(UnverifiedIdentity) right: Unverified(UnsignedDevice)'
	# write (1): SPEC 9.1: a hybrid first message's room key is saved in the write that accepts it, so a test that saves it again sees a second update. Series tests responder::*.
	'machine::tests::test_megolm_encryption | Session stream unexpectedly returned update: Some(Ok([RoomKeyInfo { algorithm:'
	# name (1): Ruma's own event types do not know the hybrid room algorithm's name, so a test that parses a hybrid room event with them fails (README open item on ruma's types).
	'machine::tests::test_unsigned_decryption | assertion `left matches right` failed left: Err(Error("unknown variant `x.megolm.v1.aes-sha2.olm-mlkem768`,'
	# snapshot (3): The hybrid room algorithm is the default and is recorded on inbound sessions, which changes these snapshots.
	$'olm::group_sessions::inbound::tests::test_pickle_snapshot | snapshot assertion for \'InboundGroupSession__test_pickle_snapshot__regression\' failed in line 995'
	$'session_manager::group_sessions::share_strategy::tests::test_serialize_device_based_strategy | snapshot assertion for \'serialize_device_based_strategy\' failed in line 1291'
	$'store::tests::test_build_room_key_bundle | snapshot assertion for \'build_room_key_bundle\' failed in line 2498'
	# held (3): SPEC 9.1 and 1: a message from a device the store does not know, or does not trust, is held, not decrypted. Series tests responder::test_a_first_message_from_an_unknown_device_waits_for_its_keys, trust::tests::test_a_new_devices_room_key_waits_for_its_signature.
	$'machine::tests::send_encrypted_to_device::test_encrypted_to_device_from_deleted_device | Holding a hybrid message until the sender\'s device is known and trusted'
	$'machine::tests::send_encrypted_to_device::test_receive_custom_encrypted_to_device_with_no_sender_device_keys_fails_if_device_unknown | Holding a hybrid message until the sender\'s device is known and trusted'
	$'machine::tests::send_encrypted_to_device::test_send_olm_encryption_info_verification_violation | Holding a hybrid message until the sender\'s device is known and trusted'
)
# The same with the bindings' feature set: these as well.
failing_with_feature_bindings=(
	# trust (3): SPEC 1: these tests make their machines without the shared helper that cross-signs two users (two devices of one user, other helpers, fixtures), so their devices are not signed by a verified (own) or unviolated (other) identity: no session is used or made with them, nothing is sent to them, and an own-identity room share stops at CrossSigningNotSetup. Series tests trust::*.
	'gossiping::machine::tests::test_secret_push_receive | called `Result::unwrap()` on an `Err` value: MissingSession'
	'gossiping::machine::tests::test_secret_push_receive_untrusted | called `Result::unwrap()` on an `Err` value: MissingSession'
	'gossiping::machine::tests::test_secret_pushing | called `Result::unwrap()` on an `Err` value: MissingSession'
	# requests (3): SPEC 12 (decision): no room key requests, sent (even one stored unsent) or answered, and no forwarded room keys. Series tests responder::test_no_room_key_is_requested_or_accepted_forwarded_between_own_devices, responder::test_a_room_key_request_left_unsent_by_an_older_build_is_not_sent.
	'gossiping::machine::tests::test_create_key_request | assertion failed: !machine.outgoing_to_device_requests().await.unwrap().is_empty()'
	'gossiping::machine::tests::test_receive_forwarded_key | index out of bounds: the len is 0 but the index is 0'
	'machine::tests::test_query_ratcheted_key | assertion `left == right` failed left: 1 right: 0'
	# stock (3): SPEC 12: classical Olm sessions and stock Megolm rooms are refused. Series tests classical::*, room::*.
	'gossiping::machine::tests::test_key_share_cycle_megolm_v1 | called `Result::unwrap()` on an `Err` value: Algorithm("m.megolm.v1.aes-sha2")'
	'gossiping::machine::tests::test_key_share_cycle_without_session | called `Result::unwrap()` on an `Err` value: Algorithm("m.megolm.v1.aes-sha2")'
	'gossiping::machine::tests::test_reject_forward_from_another_user | called `Result::unwrap()` on an `Err` value: Algorithm("m.megolm.v1.aes-sha2")'
)
# The Linux-only tests (linux_only_tests) with the feature on, under both
# feature sets: test_timing_out passes; test_session_unwedging fails, listed
# here and added to the failing lists on Linux only.
linux_only_on=(
	'FAILED session_manager::sessions::tests::test_session_unwedging'
	'ok verification::machine::tests::test_timing_out'
)
failing_with_feature_linux=(
	# trust (1): SPEC 1: the test pairs with bob_account(), a device no identity signs, so no session is used with it: get_most_recent_session finds none and mark_device_as_wedged marks nothing. (Upstream's unwedge dummy is not sent either way: README rule 8, open item 28.) Series tests trust::*, initiator::test_a_wedged_hybrid_session_costs_one_pair_of_keys_and_is_replaced.
	'session_manager::sessions::tests::test_session_unwedging | assertion failed: manager.is_device_wedged(&bob_device)'
)
if [ "$platform" = Linux ]; then
	failing_with_feature+=("${failing_with_feature_linux[@]}")
fi
# The bindings' feature set: both bindings build matrix-sdk-crypto with
# unstable-msc3814 (dehydrated devices), and the FFI with these two as well.
# Upstream's tests are run off and on with it too. With the feature on,
# dehydration is refused (series tests dehydration::*), so upstream's tests
# that dehydrate or rehydrate are ignored, beside the ones above.
bindings_features=unstable-msc3814,automatic-room-key-forwarding,qrcode
ignored_with_feature_bindings=(
	dehydrated_devices::tests::test_dehydrated_device_creation
	dehydrated_devices::tests::test_dehydrated_device_rehydration
	dehydrated_devices::tests::test_dehydrated_device_pickle_key_cache
	dehydrated_devices::tests::test_legacy_dehydrated_device_rehydration
)
# The series' own tests, in series-tests/, by the feature they run with.
series_tests_off=(
	algorithms::test_device_keys_list_upstreams_algorithms_without_the_feature
	room::test_a_hybrid_labelled_room_event_does_not_decrypt_with_a_stock_room_key
	room::test_a_hybrid_room_event_is_unknown_without_the_feature
	to_device::test_hybrid_content_is_unknown_without_the_feature
)
series_tests_on=(
	algorithms::test_device_keys_list_only_the_hybrid_algorithms
	classical::test_a_classical_message_is_refused_before_any_session_is_looked_up
	classical::test_a_hybrid_peer_gets_a_claim_of_each_kind_only_when_trusted
	classical::test_a_stock_peer_gets_no_claim_no_session_and_no_room_key
	dehydration::test_creating_a_dehydrated_device_is_refused
	dehydration::test_rehydrating_is_refused_before_the_data_is_read
	hybrid_room::test_a_device_joining_later_gets_the_key_and_one_leaving_rotates_it
	hybrid_room::test_a_device_not_signed_by_its_owner_gets_nothing_and_is_not_heard
	hybrid_room::test_a_new_device_of_a_member_gets_the_key_from_where_it_stands
	hybrid_room::test_a_stock_labelled_event_never_decrypts_even_with_its_hybrid_room_key
	hybrid_room::test_two_machines_talk_in_a_hybrid_room_in_all_four_flag_combinations
	initiator::test_a_classical_only_device_gets_no_claim_of_either_kind
	initiator::test_a_classical_session_is_never_chosen_for_a_hybrid_device
	initiator::test_a_device_that_keeps_failing_is_claimed_only_at_its_back_off
	initiator::test_a_device_waiting_for_its_second_answer_is_not_claimed_again
	initiator::test_a_failed_server_in_the_second_answer_drops_the_pair
	initiator::test_a_first_answer_without_the_device_drops_the_pair_and_fails_the_device
	initiator::test_a_hybrid_device_gets_a_claim_of_each_kind
	initiator::test_a_hybrid_session_that_lost_its_ct_before_a_reply_is_replaced
	initiator::test_a_new_call_supersedes_unanswered_claims
	initiator::test_a_second_answer_without_the_device_fails_the_device_in_either_order
	initiator::test_a_secret_request_from_our_own_hybrid_device_gets_one_pair_and_its_secret
	initiator::test_a_session_from_real_claimed_objects_in_all_four_flag_combinations
	initiator::test_a_wedged_hybrid_session_costs_one_pair_of_keys_and_is_replaced
	initiator::test_an_unanswered_first_claim_does_not_wedge_the_device
	initiator::test_answers_no_claim_asked_for_make_no_classical_session
	initiator::test_both_answers_pair_in_either_order
	initiator::test_calling_get_missing_sessions_until_none_claims_both_before_a_share
	initiator::test_every_refusal_makes_no_session_and_fails_the_device
	initiator::test_invalid_answers_make_no_session_and_fail_the_device
	initiator::test_repeated_and_replayed_answers_change_nothing
	initiator::test_the_claims_wait_for_a_pending_keys_query
	initiator::test_the_first_message_after_a_restart_carries_x_kem
	initiator::test_x_kem_goes_with_every_pre_key_message_across_a_restart_and_none_after_a_reply
	prekeys::test_a_classical_account_gets_its_store_when_loaded
	prekeys::test_a_count_the_homeserver_omits_is_zero
	prekeys::test_a_failed_upload_marks_nothing_and_the_next_request_resends_the_same_objects
	prekeys::test_a_migrated_account_uploads_a_new_pair_on_its_first_sync
	prekeys::test_a_sync_reporting_the_fallback_key_handed_out_rotates_the_pair
	prekeys::test_an_upload_response_without_the_hybrid_count_means_none
	prekeys::test_an_upstream_format_account_is_saved_before_its_prekeys_can_be_uploaded
	prekeys::test_counts_below_25_top_up_to_50_and_25_or_more_upload_nothing
	prekeys::test_curve25519_and_hybrid_keys_wait_for_each_other
	prekeys::test_every_pickle_is_a_prepared_write
	prekeys::test_health_counts_reports_waiting_and_a_rotation_held_back
	prekeys::test_needing_retirement_is_reported_until_retired
	prekeys::test_nothing_is_made_while_a_request_carrying_the_pair_is_in_flight
	prekeys::test_retire_after_restore_replaces_both_reusable_keys_at_once
	prekeys::test_sliding_sync_tops_up_a_supply_the_homeserver_leaves_out
	prekeys::test_the_first_upload_carries_the_signed_prekeys
	prekeys::test_the_pair_is_not_replaced_while_a_request_carrying_one_time_keys_is_in_flight
	prekeys::test_the_pair_rotates_after_7_days_and_the_previous_pair_is_erased_after_14
	prekeys::test_the_pair_rotates_after_use
	prekeys::test_the_pickle_round_trips_through_json_and_named_messagepack
	prekeys::test_the_prekeys_survive_save_and_load_on_the_memory_store
	prekeys::test_the_upload_body_has_the_shape_homeservers_accept
	refusals::test_a_backup_is_never_enabled_and_its_key_never_kept
	refusals::test_a_pushed_backup_key_is_dropped
	refusals::test_no_history_bundle_is_built_or_taken
	refusals::test_no_secrets_bundle_is_exported_or_imported
	refusals::test_room_keys_are_neither_exported_nor_imported
	refusals::test_the_backup_key_is_never_asked_of_our_other_devices
	responder::test_a_failing_store_write_never_spends_twice_or_releases_unwritten_memory
	responder::test_a_failing_store_write_never_spends_twice_or_releases_unwritten_memory_on_sqlite
	responder::test_a_first_message_failing_its_tag_spends_nothing_and_does_not_poison_the_write
	responder::test_a_first_message_from_an_unknown_device_waits_for_its_keys
	responder::test_a_first_message_is_accepted_in_all_four_flag_combinations_and_the_session_works
	responder::test_a_first_message_past_the_kept_bound_is_not_accepted_until_the_next_sync
	responder::test_a_held_first_message_asks_once_and_waits_for_its_device
	responder::test_a_held_first_message_retried_by_a_refused_write_is_retried_again
	responder::test_a_kept_message_handled_before_a_crash_is_released_again_but_not_handled_again
	responder::test_a_kept_message_is_released_once_by_a_process_while_its_forget_is_refused
	responder::test_a_kept_message_whose_save_always_fails_is_given_up_and_the_syncs_go_on
	responder::test_a_new_session_is_not_in_the_cache_before_its_write_lands
	responder::test_a_repeated_first_message_is_refused_later_after_a_restart_and_in_the_same_sync
	responder::test_a_room_key_request_left_unsent_by_an_older_build_is_not_sent
	responder::test_a_senders_events_come_out_in_the_order_they_arrived
	responder::test_an_event_and_a_secret_in_first_messages_survive_every_crash_and_writer
	responder::test_an_event_and_a_secret_in_first_messages_survive_every_crash_and_writer_on_sqlite
	responder::test_every_refused_first_message_is_undecryptable_answers_nothing_and_spends_nothing
	responder::test_first_messages_of_one_sync_share_one_write_and_later_ones_wait_for_it
	responder::test_held_first_messages_of_one_user_ask_for_their_devices_once
	responder::test_no_room_key_is_requested_or_accepted_forwarded_between_own_devices
	responder::test_prekeys_dropped_by_a_build_without_the_feature_are_replaced_at_once
	responder::test_the_memory_store_refuses_a_write_of_a_replaced_generation
	responder::test_the_sqlite_store_refuses_a_write_of_a_replaced_generation
	responder::test_the_stored_prekeys_refuse_a_repeat_where_the_session_is_gone
	responder::test_two_machines_on_one_memory_store_accept_each_first_message_once
	responder::test_two_machines_on_one_sqlite_store_accept_each_first_message_once
	responder::test_two_sqlite_instances_racing_accept_each_first_message_once
	room::hybrid::test_a_room_event_is_encrypted_under_the_hybrid_name_and_keeps_it
	room::hybrid::test_a_stock_labelled_event_does_not_decrypt_with_a_hybrid_session
	room::hybrid::test_a_withheld_notice_for_a_hybrid_room_carries_its_name
	room::hybrid::test_no_room_key_is_made_for_a_stock_room
	session_record::test_a_record_that_does_not_match_its_session_is_refused
	session_record::test_a_refused_send_leaves_the_session_unchanged
	session_record::test_a_session_without_a_record_is_never_hybrid
	session_record::test_an_old_pickle_without_the_record_member_loads
	session_record::test_record_survives_the_memory_store
	session_record::test_record_survives_the_pickle
	to_device::hybrid::test_content_with_a_malformed_x_kem_is_refused
	to_device::hybrid::test_normal_content_round_trips_against_the_session_crate
	to_device::hybrid::test_pre_key_content_round_trips_against_the_session_crate
	trust::tests::test_a_blacklisted_device_gets_no_room_key
	trust::tests::test_a_changed_identity_blocks_both_ways_until_it_is_pinned
	trust::tests::test_a_claim_answered_after_trust_is_lost_makes_no_session
	trust::tests::test_a_device_trusted_later_gets_the_room_key_from_where_it_stands
	trust::tests::test_a_new_devices_room_key_waits_for_its_signature
	trust::tests::test_a_room_key_sent_during_an_unacknowledged_change_is_taken_once_acknowledged
	trust::tests::test_a_verified_identity_that_changes_blocks_until_withdrawn
	trust::tests::test_an_own_device_our_identity_does_not_sign_gets_nothing
	trust::tests::test_own_devices_need_our_verified_identity
)
# The series' glue crate's unit tests (glue/, outside upstream), run on the
# series tests' lockfile.
glue_tests=(
	claims::tests::a_device_left_out_of_the_first_answer_drops_its_pair
	claims::tests::a_device_left_out_of_the_second_answer_fails_unless_its_server_did
	claims::tests::a_new_call_supersedes_unanswered_claims_and_not_answered_ones
	claims::tests::a_pair_whose_first_claim_was_never_answered_is_not_failed_at_the_timeout
	claims::tests::a_pair_without_its_second_answer_fails_its_device_at_the_timeout
	claims::tests::a_second_claim_is_handed_out_once
	claims::tests::both_answers_pair_in_either_order
	claims::tests::classical_devices_of_a_first_claim_pass_through
	claims::tests::nothing_is_begun_without_a_first_claim_or_devices
	claims::tests::repeated_and_replayed_answers_change_nothing
	responder::tests::a_held_message_is_retried_once_its_device_is_known_until_its_time_runs_out
	responder::tests::a_kept_content_restores_with_its_handled_mark
	responder::tests::a_kept_message_is_released_once_per_process_and_given_up_after_its_tries
	responder::tests::a_senders_later_events_are_deferred_once_one_was_kept
	responder::tests::a_user_holds_a_new_devices_burst_and_past_the_bounds_loses_its_newest
	responder::tests::a_write_must_follow_the_stored_state
	responder::tests::nothing_changes_until_the_pass_that_saw_it_committed
	responder::tests::past_a_shared_bound_the_user_holding_the_most_loses_its_newest
	responder::tests::pending_contents_and_events_are_kept_apart_and_forgotten_by_event
	responder::tests::released_events_go_back_where_they_arrived
	responder::tests::the_kept_events_are_bounded_and_a_content_is_never_refused
	responder::tests::the_sender_is_the_one_stored_device_with_its_key
	tests::test_a_hybrid_notice_reads_as_megolm_v1_and_others_are_left
)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# The pinned snapshot failures must not leave `.snap.new` files in the clone
# (apply.sh refuses a clone with changes, so the next run would stop).
export INSTA_UPDATE=no
crypto_tests() {
	local out=$1
	shift
	sdk_cargo test -p matrix-sdk-crypto --lib "$@" 2>&1 | tee "$out"
	[ "${PIPESTATUS[0]}" = 0 ]
}
# Feature on: listed tests fail, so the run's status is not the verdict; the
# by-name comparison below is. The run must still have reached its result.
crypto_tests_on() {
	local out=$1
	shift
	sdk_cargo test -p matrix-sdk-crypto --lib "$@" 2>&1 | tee "$out" || true
	grep -qE '^test result: ' "$out" || die "the upstream tests did not run to a result: $out"
}
series_tests() {
	local out=$1
	shift
	(cd "$tests_crate" && CARGO_TARGET_DIR="$build_root/tests" cargo test --lib --locked "$@") 2>&1 | tee "$out"
	[ "${PIPESTATUS[0]}" = 0 ]
}
glue_unit_tests() {
	(cd "$tests_crate" && CARGO_TARGET_DIR="$build_root/tests" cargo test --locked -p hybrid-olm-glue --lib) 2>&1 | tee "$1"
	[ "${PIPESTATUS[0]}" = 0 ]
}
counts() { grep -E '^test result: ' "$1" | tail -1 | sed -E 's/^test result: [a-zA-Z]+\. //; s/; finished.*//'; }
# Every test a run reports, one "<outcome> <name>" line each, sorted.
outcomes() { sed -nE 's/^test (.*) \.\.\. (ok|ignored|FAILED)(,.*)?$/\2 \1/p' "$1" | sort; }
# The same from names: outcome, then names.
expect() {
	local outcome=$1
	shift
	printf "$outcome %s\n" "$@"
}
same() {
	diff <(echo "$2") <(echo "$3") >"$tmp/diff" ||
		die "$1: the tests run differ from the expected ones (< expected, > run):
$(cat "$tmp/diff")"
}

run "matrix-sdk-crypto unit tests, feature off" crypto_tests "$tmp/off.log"
run "matrix-sdk-crypto unit tests, feature on" crypto_tests_on "$tmp/on.log" --features x-hybrid-olm
# Feature off: exactly upstream's own result at the pin, on this platform.
[ "$(counts "$tmp/off.log" | cut -d';' -f1-3)" = "$baseline_passed passed; 0 failed; 1 ignored" ] ||
	die "feature off: expected upstream's baseline on $platform ($baseline_passed passed, 0 failed, 1 ignored), got: $(counts "$tmp/off.log")"
[ "$(outcomes "$tmp/off.log" | grep '^ignored ')" = "ignored $baseline_ignored" ] ||
	die "feature off: the ignored test is not upstream's own $baseline_ignored"
# Feature on: exactly the same upstream tests, each with the same outcome,
# except the listed ones: those in the file named by `failing` fail, the
# rest of the arguments are ignored. A test that vanishes, appears, fails or
# is ignored without being listed, or a listed one that passes, fails here.
same_but_listed() {
	local label=$1 off=$2 on=$3 upstream_ignored=$4 failing=$5
	shift 5
	printf '%s\n' "$@" >"$tmp/listed"
	local expected nfail
	nfail=$(grep -c . "$failing" || true)
	expected=$(outcomes "$off" | awk 'FILENAME == ARGV[1] { skip[$0] = 1; next }
		FILENAME == ARGV[2] { fail[$0] = 1; next }
		{ if ($2 in skip) print "ignored " $2; else if ($2 in fail) print "FAILED " $2; else print }' \
		"$tmp/listed" "$failing" - | sort)
	expected=$( (echo "$expected"; expect ok "${added_with_feature[@]}") | sort)
	same "$label" "$expected" "$(outcomes "$on")"
	[ "$(echo "$expected" | grep -c '^ignored ')" = $((upstream_ignored + $#)) ] ||
		die "$label: an entry of the ignored list is not an upstream test that passes with the feature off"
	[ "$(echo "$expected" | grep -c '^FAILED ')" = "$nfail" ] ||
		die "$label: an entry of the failing list is not an upstream test that passes with the feature off"
	echo "$label: every upstream test accounted for; $# ignored and $nfail failing as listed"
}
# Upstream-tree tests the series adds, compiled with the feature only; each
# must run and pass with it on (both feature sets).
added_with_feature=(
	machine::tests::test_x_hybrid_olm_a_room_key_needs_a_hybrid_olm_session
)
# Each listed failure must show its pinned cause (see failing_with_feature).
pinned_causes() {
	local label=$1 log=$2
	shift 2
	local entry name cause body
	for entry in "$@"; do
		name=${entry%% | *}
		cause=${entry#* | }
		body=$(awk -v start="---- $name stdout ----" '$0 == start { on = 1; next }
			on && (/^---- / || /^failures:$/) { exit } on' "$log" | tr -s ' \t\n' ' ')
		[[ "$body" == *"$cause"* ]] ||
			die "$label: $name fails, but not for its pinned cause ($cause): $(echo "$body" | cut -c1-600)"
	done
	echo "$label: each of the $# listed failures has its pinned cause"
}
# The platform-only tests: on Linux each runs and passes with the feature off
# and has its listed outcome with it on; elsewhere none of them runs.
platform_only() {
	local label=$1 off=$2 on=$3 name got_off got_on
	for name in "${linux_only_tests[@]}"; do
		got_off=$(outcomes "$off" | awk -v n="$name" '$2 == n')
		got_on=$(outcomes "$on" | awk -v n="$name" '$2 == n')
		if [ "$platform" = Linux ]; then
			[ "$got_off" = "ok $name" ] || die "$label: the Linux-only test $name did not run and pass with the feature off (${got_off:-not run})"
			printf '%s\n' "${linux_only_on[@]}" | grep -qxF "$got_on" ||
				die "$label: the Linux-only test $name has not its listed outcome with the feature on (${got_on:-not run})"
		else
			[ -z "$got_off$got_on" ] || die "$label: the Linux-only test $name ran on $platform"
		fi
	done
	echo "$label: the ${#linux_only_tests[@]} Linux-only upstream tests $([ "$platform" = Linux ] && echo "ran as listed" || echo "did not run, as expected on $platform")"
}
printf '%s\n' "${failing_with_feature[@]%% | *}" >"$tmp/failing"
platform_only "matrix-sdk-crypto" "$tmp/off.log" "$tmp/on.log"
same_but_listed "matrix-sdk-crypto, feature on" "$tmp/off.log" "$tmp/on.log" 1 "$tmp/failing" "${ignored_with_feature[@]}"
pinned_causes "matrix-sdk-crypto, feature on" "$tmp/on.log" "${failing_with_feature[@]}"

run "matrix-sdk-crypto unit tests, bindings' features, feature off" crypto_tests "$tmp/b-off.log" --features "$bindings_features"
run "matrix-sdk-crypto unit tests, bindings' features, feature on" crypto_tests_on "$tmp/b-on.log" --features "$bindings_features,x-hybrid-olm"
# Upstream's result at the pin with the bindings' features, on this
# platform: upstream's own one ignored.
[ "$(counts "$tmp/b-off.log" | cut -d';' -f1-3)" = "$baseline_passed_bindings passed; 0 failed; 1 ignored" ] ||
	die "bindings' features, feature off: expected upstream's baseline on $platform ($baseline_passed_bindings passed, 0 failed, 1 ignored), got: $(counts "$tmp/b-off.log")"
[ "$(outcomes "$tmp/b-off.log" | grep '^ignored ')" = "ignored $baseline_ignored" ] ||
	die "bindings' features, feature off: expected only upstream's own ignored test"
printf '%s\n' "${failing_with_feature[@]%% | *}" "${failing_with_feature_bindings[@]%% | *}" >"$tmp/b-failing"
platform_only "matrix-sdk-crypto, bindings' features" "$tmp/b-off.log" "$tmp/b-on.log"
same_but_listed "matrix-sdk-crypto, bindings' features, feature on" "$tmp/b-off.log" "$tmp/b-on.log" 1 "$tmp/b-failing" \
	"${ignored_with_feature[@]}" "${ignored_with_feature_bindings[@]}"
pinned_causes "matrix-sdk-crypto, bindings' features, feature on" "$tmp/b-on.log" \
	"${failing_with_feature[@]}" "${failing_with_feature_bindings[@]}"

run "series tests, feature off" series_tests "$tmp/series-off.log"
run "series tests, feature on" series_tests "$tmp/series-on.log" --features x-hybrid-olm
# The steps of the real off-and-on sequence are ignored there, and run below.
offon_off=offon::step_2_without_the_feature
offon_on=(offon::step_1_with_the_feature offon::step_3_with_the_feature_again)
same "series tests, feature off" "$( (expect ok "${series_tests_off[@]}"; expect ignored "$offon_off") | sort)" \
	"$(outcomes "$tmp/series-off.log")"
same "series tests, feature on" "$( (expect ok "${series_tests_on[@]}"; expect ignored "${offon_on[@]}") | sort)" \
	"$(outcomes "$tmp/series-on.log")"
# A real build without the feature between two with it, on one SQLite store
# (series-tests/src/offon.rs): each step one test of its own build, in order.
offon() {
	local out=$1 step
	export MATRIX_CRYPTO_OFFON_DIR="$tmp/offon"
	mkdir -p "$MATRIX_CRYPTO_OFFON_DIR"
	for step in "${offon_on[0]} --features x-hybrid-olm" "$offon_off" "${offon_on[1]} --features x-hybrid-olm"; do
		# shellcheck disable=SC2086 # the step's name and its features
		series_tests "$out" $step -- --ignored --exact || return 1
		[ "$(outcomes "$out")" = "ok ${step%% *}" ] || die "off and on: ${step%% *} did not run and pass alone"
	done
}
run "a build without the feature between two with it (real builds, one store)" offon "$tmp/offon.log"
run "the series' glue crate's unit tests" glue_unit_tests "$tmp/glue.log"
same "glue crate tests" "$(expect ok "${glue_tests[@]}" | sort)" "$(outcomes "$tmp/glue.log")"

# ---- 7. IndexedDB in a real browser (headless Chrome, through wasm-pack):
# the series' own tests (idb-tests/: two store instances on one database, the
# account write's compare-and-swap and its single transaction), and
# upstream's matrix-sdk-indexeddb suite with the feature off and on, which
# must give the same outcome test by test. Firefox is not used: geckodriver
# could not start it on the machine these were written on (README).
idb_tests=(
	a_write_from_a_second_instance_holding_a_replaced_state_stores_nothing
	a_write_from_a_second_instance_holding_a_replaced_state_stores_nothing_with_the_cipher
	a_put_that_fails_after_the_check_stores_nothing_of_the_write
	a_request_that_fails_after_the_check_stores_nothing_of_the_write
	two_tabs_accept_two_first_messages_at_once
	two_tabs_given_the_same_first_message_at_once_accept_it_once
	a_kept_content_whose_forget_is_refused_is_released_once_and_forgotten_later
	a_kept_content_survives_a_second_tab_writing_between_the_write_and_the_forget
)
# wasm-bindgen-test's default of 20 s per test is too short for a debug build.
export WASM_BINDGEN_TEST_TIMEOUT=${WASM_BINDGEN_TEST_TIMEOUT:-900}
has_chrome() {
	command -v google-chrome >/dev/null || command -v google-chrome-stable >/dev/null ||
		command -v chromium >/dev/null || [ -d "/Applications/Google Chrome.app" ]
}
browser=skipped
if command -v wasm-pack >/dev/null && has_chrome; then
	browser=chrome
elif [ "${MATRIX_CRYPTO_SKIP_BROWSER:-}" != 1 ]; then
	die "the IndexedDB tests need wasm-pack and Google Chrome; install them, or set MATRIX_CRYPTO_SKIP_BROWSER=1 to skip these tests knowingly"
fi
# Sums every result line of a run: "<passed> passed; <failed> failed; <ignored> ignored".
totals() {
	sed -nE 's/^test result: [a-zA-Z]+\. ([0-9]+) passed; ([0-9]+) failed; ([0-9]+) ignored.*/\1 \2 \3/p' "$1" |
		awk '{p += $1; f += $2; i += $3} END {printf "%d passed; %d failed; %d ignored", p, f, i}'
}
idb_series() {
	(cd "$here/idb-tests" && CARGO_TARGET_DIR="$build_root/idb" wasm-pack test --headless --chrome -- --locked) 2>&1 | tee "$1"
	[ "${PIPESTATUS[0]}" = 0 ]
}
idb_upstream() {
	local out=$1 features=$2
	(cd "$sdk" && CARGO_TARGET_DIR="$build_root/idb-upstream" wasm-pack test --headless --chrome \
		crates/matrix-sdk-indexeddb --no-default-features --features "$features" --locked) 2>&1 | tee "$out"
	[ "${PIPESTATUS[0]}" = 0 ]
}
if [ "$browser" = chrome ]; then
	run "IndexedDB series tests in headless Chrome" idb_series "$tmp/idb.log"
	same "IndexedDB series tests" "$(expect ok "${idb_tests[@]}" | sort)" \
		"$(outcomes "$tmp/idb.log" | sed -E 's/ [a-z_]+::/ /')"
	run "matrix-sdk-indexeddb tests in headless Chrome, feature off" idb_upstream "$tmp/idb-off.log" e2e-encryption,testing
	run "matrix-sdk-indexeddb tests in headless Chrome, feature on" idb_upstream "$tmp/idb-on.log" e2e-encryption,testing,x-hybrid-olm
	# Upstream's result at the pin: 97 passed, 0 failed, 3 ignored (its own).
	[ "$(totals "$tmp/idb-off.log")" = "97 passed; 0 failed; 3 ignored" ] ||
		die "matrix-sdk-indexeddb, feature off: expected upstream's 97 passed, 0 failed, 3 ignored; got $(totals "$tmp/idb-off.log")"
	same "matrix-sdk-indexeddb, feature on" "$(outcomes "$tmp/idb-off.log")" "$(outcomes "$tmp/idb-on.log")"
fi

# ---- 8. The browser binding (wasm-binding/, outside upstream): the crate
# builds (release, as it would ship), exports exactly upstream's binding plus
# its additions, and works from JavaScript: two machines end to end in Node
# (in-memory store) and in headless Chrome (IndexedDB, with a reload).
binding_pkg="$build_root/binding-pkg/release"
binding_upstream="$build_root/binding-pkg/upstream"
binding_node_tests=28
binding_browser_checks=41
binding_build() {
	command -v node >/dev/null || die "the browser binding needs Node 22 (node is not on PATH)"
	[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || die "the browser binding needs Node 22 or newer, found $(node --version)"
	"$here/wasm-binding/build.sh" --out "$binding_pkg"
}
binding_exports() {
	"$here/wasm-binding/build.sh" --upstream "$binding_upstream"
	node "$here/wasm-binding/export-check.mjs" "$binding_upstream" "$binding_pkg"
}
binding_node() {
	(cd "$here/wasm-binding" && HYBRID_BINDING_PKG="$binding_pkg" node --test tests/binding.test.mjs) 2>&1 | tee "$1"
	[ "${PIPESTATUS[0]}" = 0 ] || return 1
	grep -q "^# pass $binding_node_tests\$" "$1" && grep -q '^# fail 0$' "$1" ||
		die "the binding's Node tests: expected $binding_node_tests passing and none failing"
}
binding_browser() {
	node "$here/wasm-binding/tests/browser.mjs" "$binding_pkg" 2>&1 | tee "$1"
	[ "${PIPESTATUS[0]}" = 0 ] || return 1
	grep -q "($binding_browser_checks checks, " "$1" ||
		die "the binding's Chrome test: expected $binding_browser_checks checks"
}
# Sizes of the shipped module (raw, gzip -9, brotli 11), recorded in README.
binding_sizes() {
	node -e '
		const { readFileSync } = require("node:fs");
		const z = require("node:zlib");
		const b = readFileSync(process.argv[1]);
		const br = z.brotliCompressSync(b, { params: { [z.constants.BROTLI_PARAM_QUALITY]: 11, [z.constants.BROTLI_PARAM_SIZE_HINT]: b.length } });
		console.log(`release module: ${b.length} bytes raw, ${z.gzipSync(b, { level: 9 }).length} gzip -9, ${br.length} brotli 11`);
	' "$binding_pkg/pkg/matrix_sdk_crypto_wasm_bg.wasm"
}
# Not covered by MATRIX_CRYPTO_SKIP_BROWSER: build.sh fails, with how to
# install it, on whatever it lacks (wasm-pack, wasm-opt 133, Node, npm).
run "browser binding: build (release)" binding_build
run "browser binding: exports are upstream's plus the additions" binding_exports
run "browser binding: two machines from JavaScript, in Node, traps in child processes" binding_node "$tmp/binding-node.log"
if [ "$browser" = chrome ]; then
	run "browser binding: IndexedDB, a reload, the gate, traps and a failing store in headless Chrome" binding_browser "$tmp/binding-browser.log"
fi
binding_size=$(binding_sizes)

echo
echo "upstream matrix-sdk-crypto tests on $platform ($([ "$platform" = Linux ] && echo "with the ${#linux_only_tests[@]} Linux-only tests" || echo "no platform-only tests")):"
echo "upstream matrix-sdk-crypto tests: feature off: $(counts "$tmp/off.log")"
echo "upstream matrix-sdk-crypto tests: feature on:  $(counts "$tmp/on.log")"
echo "  with the bindings' features ($bindings_features):"
echo "                                  feature off: $(counts "$tmp/b-off.log")"
echo "                                  feature on:  $(counts "$tmp/b-on.log")"
echo "series tests:                     feature off: $(counts "$tmp/series-off.log")"
echo "series tests:                     feature on:  $(counts "$tmp/series-on.log")"
echo "series tests, off and on (3 builds, one store): each step passed"
echo "glue crate unit tests:                         $(counts "$tmp/glue.log")"
if [ "$browser" = chrome ]; then
	echo "IndexedDB series tests (headless Chrome):       $(totals "$tmp/idb.log")"
	echo "upstream matrix-sdk-indexeddb (headless Chrome): feature off: $(totals "$tmp/idb-off.log")"
	echo "                                                 feature on:  $(totals "$tmp/idb-on.log")"
else
	echo "IndexedDB browser tests: SKIPPED (MATRIX_CRYPTO_SKIP_BROWSER=1): not verified"
fi
echo "browser binding: exports checked; Node tests: $(sed -nE 's/^# pass ([0-9]+)$/\1 passed/p' "$tmp/binding-node.log"); headless Chrome: $([ "$browser" = chrome ] && echo "$binding_browser_checks checks passed" || echo "SKIPPED (MATRIX_CRYPTO_SKIP_BROWSER=1)")"
echo "  $binding_size"
echo
echo "step times:"
printf '  %s\n' "${summary[@]}"
echo
echo "✓ packages/matrix-crypto: all $step checks passed in $((SECONDS - started))s"
