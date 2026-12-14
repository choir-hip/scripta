# Mission 21 / S3.9: Upstream Rebase Rehearsal & Containment Measurement

- **Date:** 2026-12-13
- **Base Commit:** `46aaab51` (`main`)
- **Station:** S3.9 (Upstream Rebase Rehearsal & Containment Measurement)
- **Reference Baseline:** [mission-21-s3-sizing-2026-12-11.md](mission-21-s3-sizing-2026-12-11.md)

## Verdict: CONTAINED — PASS (`D-CONTAINMENT` & `GC-1`)

The hybrid Olm patch series (`x-hybrid-olm`) remains **cleanly contained and smoothly rebaseable** without triggering any S3 sizing tripwire and without requiring an MLS fallback:

1. **Upstream containment line count:** **1,693 / 2,000** lines added + removed across both upstream repositories (**307 lines headroom** under `D-CONTAINMENT`):
   - `matrix-rust-sdk` (`patches/sdk/0001`–`0020`): **1,647** lines (`1,521` production, `126` test across 38 files; `+1,602 / -45`).
   - `matrix-sdk-crypto-wasm` (`patches/wasm/0001`–`0008`): **46** lines (`46` production, `0` test across 4 files; `+44 / -2`).
   - **S6 D1, S6 N1, and S3.8 `native-core` upstream cost:** **0 lines**. `packages/matrix-crypto/patches/`, `UPSTREAM`, and `locks/` are unchanged since `26874dc6` (S3.7a); `native-core` compiles directly against the patched crates and `hybrid-olm-glue`.
2. **Upstream store schema:** **0** migration files or schema/database version lines touched on the pin (`615b381`), Target A (`e80ca8e8`), or Target B (`2eebe29c`).
3. **Target A (`e80ca8e8`, 83 commits ahead of pin):** All 20 SDK patches applied with **0 conflicts** (`18` clean `git am`, `2` clean `git am -3` context shifts) and all 7 native/`wasm32`/IndexedDB/SQLite/FFI `cargo check` targets exited `0`.
4. **Target B (`2eebe29c`, `origin/main`, 95 commits ahead of pin):** `19` of `20` SDK patches applied with 0 conflicts (`17` clean `git am`, `2` clean `git am -3`); `0019` hit a single 1-hunk mechanical insertion-point conflict in `gossiping/machine.rs` (`handle_secret_push`), resolved in under a minute. All 7 `cargo check` targets exited `0`, and `matrix-sdk-crypto` unit tests reproduced the exact pinned macOS baseline (`474 passed; 0 failed; 1 ignored` with feature off; `413 passed; 56 failed; 7 ignored` with `x-hybrid-olm` on).
5. **Rebase cost vs. S3 sizing gate:** The S3 sizing tripwire triggers if a rebase onto one upstream release takes **"more than about a day."** Based on this 95-commit rehearsal (~1 week of heavy SQLite/crypto/dehydration upstream churn taking ~15 minutes to rebase and check), a full quarterly release rebase (including `regen.sh`, `locks/*.Cargo.lock` refresh, and full `verify.sh` validation) is estimated at **2–5 hours** — well under the one-day threshold.

---

## 1. Current Upstream Containment Measurement (`615b381` + `d1d03af`)

Measured directly using the exact `containment()` rules in [verify.sh](../../packages/matrix-crypto/verify.sh#L79-L118):

| Upstream Repo | Pinned SHA (`UPSTREAM`) | Files | Insertions | Deletions | Total Lines | Production | Test | Limit | Headroom |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `matrix-rust-sdk` (`patches/sdk/`) | `615b381dbf0e39a0302d94133309b65dabf25f8d` | 38 | 1,602 | 45 | **1,647** | 1,521 | 126 | — | — |
| `matrix-sdk-crypto-wasm` (`patches/wasm/`) | `d1d03afa9895abe70075a575f0b50dc6302e5442` | 4 | 44 | 2 | **46** | 46 | 0 | — | — |
| **Combined Upstream Total** | — | **42** | **1,646** | **47** | **1,693** | **1,567** | **126** | **2,000** | **307** |

Note that summing raw patch file diff lines (`+2,306 / -749 = 3,055` across `patches/sdk/*.patch`) double-counts lines refactored between earlier and later patches (specifically `0009`, `0015`, and `0016` extracting glue code added by `0007` and `0013`). The authoritative `verify.sh` counter measures the net `git diff --shortstat` against `SDK_SHA` and `WASM_SHA` (**1,693 lines**).

### Net Per-File Upstream Footprint

- `matrix-rust-sdk` (`1,647` lines across `38` files):
  - `crates/matrix-sdk-crypto/src/machine/mod.rs`: `+394 / -6` (`400`)
  - `crates/matrix-sdk-crypto/src/olm/account.rs`: `+297 / -6` (`303`)
  - `crates/matrix-sdk-crypto/src/session_manager/hybrid.rs`: `+114 / -0` (`114`)
  - `crates/matrix-sdk-crypto/src/olm/session.rs`: `+106 / -0` (`106`)
  - `crates/matrix-sdk-crypto/src/session_manager/sessions.rs`: `+100 / -2` (`102`)
  - `crates/matrix-sdk-crypto/src/store/mod.rs`: `+78 / -3` (`81`)
  - `crates/matrix-sdk-crypto/src/machine/test_helpers.rs`: `+78 / -3` (`81`)
  - `crates/matrix-sdk-crypto/src/types/events/room/encrypted.rs`: `+41 / -5` (`46`)
  - `crates/matrix-sdk-indexeddb/src/crypto_store/mod.rs`: `+40 / -2` (`42`)
  - `crates/matrix-sdk-crypto/src/store/memorystore.rs`: `+34 / -4` (`38`)
  - `crates/matrix-sdk-sqlite/src/crypto_store.rs`: `+33 / -1` (`34`)
  - `crates/matrix-sdk-crypto/src/gossiping/machine.rs`: `+27 / -0` (`27`)
  - Remaining 26 files (`Cargo.toml`, `store/`, `olm/`, `identities/`, `backups/`, `dehydrated_devices.rs`, `error.rs`, `crypto-ffi/`, test annotations): `+260 / -13` (`273`)
- `matrix-sdk-crypto-wasm` (`46` lines across `4` files):
  - `Cargo.toml` (`+12 / -1`), `src/encryption.rs` (`+13 / -0`), `src/libolm_migration.rs` (`+11 / -1`), `src/machine.rs` (`+8 / -0`).

### Verification of Zero Upstream Lines for S6 D1, S6 N1, and S3.8 `native-core`

- **S6 D1 (`5ff2c561`):** Touched 39 files strictly in `packages/chat-crypto/` and `frontend/`. **0 lines** in `packages/matrix-crypto/patches/`.
- **S6 N1 / S3.8 `native-core` (`69246a7d`, `ec0806ea`, `f884d24b`):** Added `packages/matrix-crypto/native-core/` (`2,396` Rust lines in `src/*.rs`) and `packages/matrix-crypto/native-host/` (`723` Rust lines in `src/main.rs`) linking directly over the patched `.upstream/matrix-rust-sdk` crates and `hybrid-olm-glue`. **0 lines** in `packages/matrix-crypto/patches/`.
- **First-party code outside upstream (not counted against the 2,000-line ceiling):**
  - `packages/pqolm/src/*.rs`: `6,595` lines
  - `packages/matrix-crypto/glue/src/*.rs`: `2,257` lines
  - `packages/matrix-crypto/native-core/src/*.rs`: `2,396` lines
  - `packages/matrix-crypto/native-host/src/*.rs`: `723` lines
  - `packages/matrix-crypto/wasm-binding/src/*.rs`: `862` lines
  - `packages/matrix-crypto/series-tests/src/*.rs`: `7,096` lines
  - `packages/matrix-crypto/idb-tests/src/*.rs`: `2` lines

---

## 2. Upstream Targets Inspected

| Label | Repo | Commit SHA | Commit Date | Distance from Pin | Notes |
| --- | --- | --- | --- | --- | --- |
| **Pin (`SDK_SHA`)** | `matrix-rust-sdk` | `615b381dbf0e39a0302d94133309b65dabf25f8d` | `2026-12-03 12:27:48 +0000` | `0` | `Merge pull request #7581` |
| **Target A** | `matrix-rust-sdk` | `e80ca8e8f2e1d3de4908219f6a0e34d33fa3d084` | `2026-12-10 16:56:21 +0100` | `83` total (`72` first-parent) | Named in `mission-21-s3-sizing-2026-12-11.md:19` |
| **Target B (`origin/main`)** | `matrix-rust-sdk` | `2eebe29c5765827b1d02c15ec23d16c3aba10d4a` | `2026-12-11 15:32:22 +0000` | `95` total (`84` first-parent); `+12` past Target A | Latest `origin/main` at rehearsal time |
| **WASM (`origin/main`)** | `matrix-sdk-crypto-wasm` | `d1d03afa9895abe70075a575f0b50dc6302e5442` | `2026-12-07` | `0` | Exact match to `WASM_SHA`; no new upstream commits |

Notable upstream commits touching crypto, stores, or FFI between `615b381` and `2eebe29c`:

- **Between `615b381` and `e80ca8e8` (Target A):**
  - `9feff64cd`: `feat(crypto): add MSC4350 support with feature flag, persistence, and membership checks (#7251)`
  - `6350ae611`: `chore: Update our deps` (root `Cargo.toml` version bumps)
  - `c7e0d47cd`, `5898fe0b1`, `90bfc0767`, `7b3a31542`: `refactor: rename dehydrated device pickle key to dehydration key` across `crypto`, `sqlite`, `indexeddb`, and `crypto-ffi`
  - `78e69f19f`..`cdaf1c22c` (18 commits): SQLite incremental auto-vacuum, `VACUUM INTO` compaction, and WAL checkpoint refactors in `crates/matrix-sdk-sqlite`
- **Between `e80ca8e8` and `2eebe29c` (Target B):**
  - `d1cfb8170`..`afd6ce23d` (6 commits): `feat(crypto): Receive dehydration key via secret pushing` in `crates/matrix-sdk-crypto/src/gossiping/machine.rs` and tests

No new `matrix-sdk-crypto` release tag exists after `615b381` (`matrix-sdk-crypto-0.20.0` at `bc1c5da3` predates `615b381`).

---

## 3. Per-Patch Sequential Application Results (`0001`–`0020`)

Rehearsal clone: blobless clone (`--filter=blob:none`) in `packages/matrix-crypto/.upstream-rehearsal/matrix-rust-sdk` (deleted after verification), with base blobs from `615b381` available for `--3way`. Each patch was first attempted with strict `git am --committer-date-is-author-date` (no `-3`); on failure, retried with `git am --3way --committer-date-is-author-date` (matching `apply.sh`).

| Patch | Files | Hunks | Subject Summary | Target A (`e80ca8e8`) | Target B (`2eebe29c`) | Conflict / Merge Detail |
| --- | ---: | ---: | --- | --- | --- | --- |
| `0001` | 3 | 4 | `crypto: add the off-by-default x-hybrid-olm feature` | `git am -3` (clean) | `git am -3` (clean) | Mechanical context shift in root `Cargo.toml` (`pin-project-lite` `0.2.18` -> `0.2.19` from `6350ae611`) and `crates/matrix-sdk-crypto/Cargo.toml` (`+1` line offset) |
| `0002` | 3 | 3 | `stores, crypto-ffi: forward the x-hybrid-olm feature` | `git am` (clean) | `git am` (clean) | — |
| `0003` | 2 | 7 | `crypto: list only the hybrid algorithms in the device keys` | `git am` (clean) | `git am` (clean) | — |
| `0004` | 2 | 7 | `crypto: to-device content for the hybrid Olm session` | `git am` (clean) | `git am` (clean) | — |
| `0005` | 6 | 13 | `crypto: keep the hybrid session record with an Olm session` | `git am` (clean) | `git am` (clean) | — |
| `0006` | 5 | 11 | `crypto: name room events under the hybrid room algorithm` | `git am` (clean) | `git am` (clean) | — |
| `0007` | 5 | 22 | `crypto: hybrid prekeys: upload, counts and rotation thresholds` | `git am` (clean) | `git am` (clean) | — |
| `0008` | 2 | 9 | `crypto: refuse dehydrated devices with the hybrid set-up` | `git am -3` (clean) | `git am -3` (clean) | Mechanical context shift in `crates/matrix-sdk-crypto/src/dehydrated_devices.rs` and `bindings/matrix-sdk-crypto-ffi/src/dehydrated_devices.rs` (`pickle_key` renamed to `dehydration_key` in `c7e0d47cd` / `7b3a31542`) |
| `0009` | 3 | 15 | `crypto: keep the hybrid prekeys' account code in the series' glue` | `git am` (clean) | `git am` (clean) | — |
| `0010` | 5 | 7 | `crypto: send on hybrid sessions, with x.kem until a reply` | `git am` (clean) | `git am` (clean) | — |
| `0011` | 8 | 15 | `crypto: claim both keys of a hybrid device and create its session` | `git am` (clean) | `git am` (clean) | — |
| `0012` | 1 | 2 | `crypto: hand each hybrid pair's second claim out once` | `git am` (clean) | `git am` (clean) | — |
| `0013` | 12 | 50 | `crypto, stores: accept hybrid first messages in one write per sync` | `git am` (clean) | `git am` (clean) | — |
| `0014` | 4 | 11 | `crypto: test helpers set up hybrid sessions with the feature` | `git am` (clean) | `git am` (clean) | — |
| `0015` | 11 | 54 | `crypto, stores: keep a first message's contents until its write` | `git am` (clean) | `git am` (clean) | — |
| `0016` | 4 | 20 | `crypto: release a kept first message once, and bound what is held` | `git am` (clean) | `git am` (clean) | — |
| `0017` | 4 | 6 | `crypto: refuse classical Olm in and out` | `git am` (clean) | `git am` (clean) | — |
| `0018` | 5 | 21 | `crypto: encrypt and decrypt hybrid rooms only` | `git am` (clean) | `git am` (clean) | — |
| `0019` | 5 | 18 | `crypto: refuse key backup, imports, exports, history and forwarded keys` | `git am` (clean) | **CONFLICT** (`1` file, `1` hunk) | Mechanical insertion-point collision in `crates/matrix-sdk-crypto/src/gossiping/machine.rs` (`handle_secret_push` lines 392–413) with `d1cfb8170` (`DEHYDRATION_KEY_SECRET_NAME` handling inserted at same line before `changes.secrets.push(...)`). Resolved by keeping the `RecoveryKey` refusal above the new dehydration-key branch. |
| `0020` | 9 | 13 | `crypto: send to and accept from trusted devices only` | `git am` (clean) | `git am` (clean) | — |

### Post-Rebase Semantic Observation on Target B (`d1cfb8170`)

While `0019`'s textual conflict in `GossipMachine::handle_secret_push` was purely mechanical (same insertion line), `d1cfb8170` introduced a new secret-push path that imports `DEHYDRATION_KEY_SECRET_NAME` directly into `changes.dehydrated_device_pickle_key` under `#[cfg(feature = "unstable-msc3814")]` before `changes.secrets.push(...)`. Because `0008` already refuses `DehydratedDevices::create`, `rehydrate`, and `keys_for_upload`, no dehydrated device can be used; however, when formally rebasing past `2eebe29c`, `0019` (or `0008`) should also explicitly drop pushed `DEHYDRATION_KEY_SECRET_NAME` secrets under `cfg!(feature = "x-hybrid-olm")` to prevent storing an unused dehydration key in `CryptoStore`.

---

## 4. Compilation, Lockfile & Test Verification on Rebased Targets

All `cargo` runs used `CARGO_TARGET_DIR="$HOME/.cache/mike-cargo-target/..."` (no worktree `target/` created).

### Target A (`e80ca8e8f2e1d3de4908219f6a0e34d33fa3d084`)

| Check Command | Outcome | Exit Code |
| --- | --- | ---: |
| `cargo check -p matrix-sdk-crypto` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-crypto --features x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-crypto --features unstable-msc3814,automatic-room-key-forwarding,qrcode,x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-crypto --target wasm32-unknown-unknown --features js,x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-indexeddb --target wasm32-unknown-unknown --features x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-sqlite --features x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-crypto-ffi --features x-hybrid-olm` | `Finished dev profile` | `0` |
| Net diff (`git diff --shortstat e80ca8e8 rehearsal-a`) | `38 files changed, 1602 insertions(+), 45 deletions(-)` (`1,647` lines) | `0` |
| Store schema tripwire (`verify.sh` paths & version patterns) | `0` migration paths, `0` version lines touched | `0` |

### Target B (`2eebe29c5765827b1d02c15ec23d16c3aba10d4a`, `origin/main`)

| Check Command | Outcome | Exit Code |
| --- | --- | ---: |
| `cargo check -p matrix-sdk-crypto` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-crypto --features x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-crypto --features unstable-msc3814,automatic-room-key-forwarding,qrcode,x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-crypto --target wasm32-unknown-unknown --features js,x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-indexeddb --target wasm32-unknown-unknown --features x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-sqlite --features x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo check -p matrix-sdk-crypto-ffi --features x-hybrid-olm` | `Finished dev profile` | `0` |
| `cargo test -p matrix-sdk-crypto --lib --no-run` | `Finished test profile` | `0` |
| `cargo test -p matrix-sdk-crypto --lib --features x-hybrid-olm --no-run` | `Finished test profile` | `0` |
| `cargo test -p matrix-sdk-crypto --lib --quiet` (feature off) | `474 passed; 0 failed; 1 ignored` (matches pin baseline) | `0` |
| `INSTA_UPDATE=no cargo test -p matrix-sdk-crypto --lib --features x-hybrid-olm --quiet` | `413 passed; 56 failed; 7 ignored` (matches `verify.sh` pinned feature-on expectations) | `101` (expected) |
| Resolved `vodozemac` in updated `Cargo.lock` | `1` package: `vodozemac v0.12.0` | `0` |
| Net diff (`git diff --shortstat 2eebe29c rehearsal-b`) | `38 files changed, 1602 insertions(+), 45 deletions(-)` (`1,647` lines) | `0` |
| Store schema tripwire (`verify.sh` paths & version patterns) | `0` migration paths, `0` version lines touched | `0` |

---

## 5. Rebase-Cost Estimate & Final Recommendation

- **Empirical rebase cost (this window: 95 commits, ~8 days):**
  - Patch application & mechanical conflict resolution: **< 5 minutes** (`19/20` cleanly applied or 3-way merged; `1` 1-hunk insertion-point conflict).
  - Compilation & unit-test validation across native, `wasm32`, IndexedDB, SQLite, and FFI: **~10 minutes** total (mostly cold dependency build time).
- **Projected cost per quarterly upstream release (~8–12× this window, ~700–1,100 commits):**
  - Even assuming occasional non-trivial upstream edits in `machine/mod.rs` or `matrix-sdk-sqlite/src/crypto_store.rs` (note that 18 SQLite vacuum/compaction commits landed in this window with zero collision against our `crypto_store.rs` CAS hooks) plus `regen.sh`, `locks/{sdk,wasm}.Cargo.lock` regeneration, `series-tests/`/`wasm-binding/` lockfile syncing, and a full `verify.sh` run, a single-release rebase is expected to take **2–5 hours**.
- **Comparison against S3 Sizing Tripwires (`mission-21-s3-sizing-2026-12-11.md:336-341`):**
  - `> 2,000` upstream lines: **Not triggered** (`1,693 / 2,000`; `1,703 / 2,000` after S3.8 FFI's 10-line wrapper accessor).
  - Required upstream store schema migration: **Not triggered** (`0` schema changes).
  - Rebase onto one release taking `> ~1 day`: **Not triggered** (empirical ~15 minutes for 95 commits; ~2–5 hours projected per release).
  - Non-atomic IDB CAS/transaction: **Not triggered** (validated in S3.5/S3.7).

**Recommendation:** Maintain the existing thin feature-gated patch series (`D-CONTAINMENT` at 2,000 lines); **do not** pivot to an MLS fallback or fork repository. When scheduling the next routine `UPSTREAM` bump past `2eebe29c`, include a one-line follow-up in `0019` (or `0008`) to ignore incoming `DEHYDRATION_KEY_SECRET_NAME` secret pushes when `x-hybrid-olm` is enabled.
