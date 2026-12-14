# Mission 21 — Independent Cryptography & Key-Isolation Audit Dossier

- **Station:** Mission 21, S10 (`goals/mission-21-group-chat.md`)
- **Repository Baseline:** `fbeba94348d1a1521cdb3f52fe3fdebcd7b3f015` (`main`, 2026-12-13)
- **Status:** Pre-audit evidence assembly. **Unaudited.** User-facing `"post-quantum"` and `"quantum"` claims remain strictly forbidden until an independent cryptographic audit completes and signs off (`goals/mission-21-group-chat.md`, `must_preserve`).
- **Scope:** `packages/pqolm/`, `packages/matrix-crypto/`, `packages/chat-crypto/`, `backend/src/modules/matrix-identity/`, `backend/src/modules/agent-threads/`, and `frontend/src/app/lib/chat/`.

---

## 1. Scope & Pinned Revisions

### 1.1 Upstream Pins & Crate Dependencies

Pinned in [UPSTREAM](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/matrix-crypto/UPSTREAM) and [Cargo.toml](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/Cargo.toml):

| Component | Repository / Crate | Pinned Revision / Version | Notes |
|---|---|---|---|
| `matrix-rust-sdk` | `https://github.com/matrix-org/matrix-rust-sdk.git` | `615b381dbf0e39a0302d94133309b65dabf25f8d` | Locked by `matrix-sdk-crypto-wasm` v19.2.0; workspace requires `vodozemac 0.12.0`. |
| `matrix-sdk-crypto-wasm` | `https://github.com/matrix-org/matrix-sdk-crypto-wasm.git` | `d1d03afa9895abe70075a575f0b50dc6302e5442` | `release-v19.2.0` merge commit. |
| `vodozemac` | crates.io | `=0.12.0` | Features: `low-level-api`, `wasm_js`, `experimental-session-config`. |
| `ml-kem` | crates.io | `=0.3.7` | Features: `getrandom`, `zeroize` (FIPS 203 ML-KEM-768). |
| `hkdf` / `sha2` / `zeroize` | crates.io | `0.13` / `0.11` / `1` | HKDF-SHA-256, SHA-256, buffer erasure on drop. |
| Rust safety lint | `pqolm` & `hybrid-crypto-wasm` | `unsafe_code = "forbid"` | Enforced in both `packages/pqolm/Cargo.toml` and `packages/matrix-crypto/wasm-binding/Cargo.toml`. |

### 1.2 Handshake Specification & Wire Identifiers

Authoritative specification: [SPEC.md](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/SPEC.md) (806 lines, revision 3, dated 2026-12-11; implemented by `pqolm` v0.3.0 in [lib.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/lib.rs)):

| Identifier | Exact Value | Role |
|---|---|---|
| Session algorithm | `x.olm-mlkem768.v3` | Device `algorithms` list, every to-device key message `algorithm`, and every stored session record. |
| Prekey algorithm | `x.mlkem768` | One-time and last-resort ML-KEM-768 prekey uploads/claims, signed prekey JSON, and HKDF `info`. |
| Derivation label | `x.olm-mlkem768.v3 root and chain` | 32-byte ASCII domain-separation prefix in HKDF `info`. |
| Room cipher | `m.megolm.v1.aes-sha2` | Unchanged Megolm v1 cipher inside hybrid rooms. |
| Room algorithm | `x.megolm.v1.aes-sha2.olm-mlkem768` | Required `m.room.encryption` `algorithm` (and stored `InboundGroupSession` / `OutboundGroupSession` algorithm). |
| To-device content field | `x.kem` | Carries `{ "key_id": "<kid>", "ciphertext": "<CT, base64>" }` on pre-key (`type: 0`) messages. |
| Olm message version | Version 4 | Uses full 32-byte HMAC-SHA-256 tag (never Olm v3's truncated 8-byte tag). |

All wire and key labels in `WIRE_NAMES` (`packages/pqolm/src/lib.rs:84-91`) are permanently free of any product name, enforced by [labels.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/tests/labels.rs), [verify.sh](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/matrix-crypto/verify.sh), `packages/brand/test/repository.test.mjs`, and `backend/src/modules/matrix-identity/__tests__/shared.test.ts`.

### 1.3 Upstream Containment Line Count & Schema Tripwires

Measured and enforced by [verify.sh](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/matrix-crypto/verify.sh) (`containment()` at lines 87-118) and documented in [packages/matrix-crypto/README.md](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/matrix-crypto/README.md):

- **Counted upstream patch lines:** **1,693 / 2,000** lines added+removed inside upstream files (**307 lines headroom** under `D-CONTAINMENT`):
  - `matrix-rust-sdk` (`patches/sdk/0001` through `0020`): **1,647** lines.
  - `matrix-sdk-crypto-wasm` (`patches/wasm/0001` through `0008`): **46** lines (including `0008` adding 10 lines for `rlib` crate type + hidden inner accessor).
  - Production vs. test split inside upstream: **1,567 production lines** and **126 test lines**.
- **Unmodified upstream schemas:** **0** upstream SQLite or IndexedDB store schema migrations or `SCHEMA_VERSION` / `DATABASE_VERSION` lines touched (`verify.sh:36-47,109-117`). Account, prekey, replay, and session records ride inside existing pickled store records.
- **First-party code outside counted upstream trees:**
  - `packages/pqolm/src/*.rs`: **6,628 lines** across 10 Rust source files (`lib.rs` 2,035; `store.rs` 1,768; `vectors.rs` 831; `maintenance.rs` 599; `web.rs` 476; `pickle.rs` 318; `event.rs` 280; `schedule.rs` 123; `kem.rs` 100; `kat.rs` 65 — plus crate root/tests).
  - `packages/matrix-crypto/glue/src/*.rs`: **2,257 lines** (`hybrid-olm-glue`), wired behind the off-by-default `x-hybrid-olm` cargo feature.
  - `packages/matrix-crypto/wasm-binding/`: thin wrapper crate (`hybrid-crypto-wasm`) re-exporting upstream WASM symbols alongside checked-encrypt/decrypt and hybrid settings helpers.
  - `packages/chat-crypto/`: TypeScript `CryptoDriver`, `CryptoPort`, `SealedDriverStorage`, `ReplayGuard`, and `worker-protocol` (`PROTOCOL_VERSION = 7`).
  - **S6 key-isolation upstream cost:** **0** lines (`packages/matrix-crypto/patches/` untouched by S6).

### 1.4 Deterministic Pinned-Container Release Verification

The checked-in browser crypto artifact (`packages/chat-crypto/release/`) is pinned and verified by [release-manifest.json](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/chat-crypto/release/release-manifest.json) (format `2`):

- **Pinned container:** `rust:1.99.1-slim-trixie@sha256:e97df055c54a05160e7c67ba3b2963de6ddb95903911baf8922dbcd1b394f698` (`linux/amd64`, `dockerfile_sha256`: `c13cbe84c60f0f9b1e8d9f9d49b9e916ab3c6af65ab61277eb822af93a77ea29`, clean build volume).
- **Pinned toolchain:** `rustc 1.99.1 (58cf8f9c3 2026-10-13)`, `cargo 1.99.1`, `wasm-bindgen 0.2.130`, `wasm-pack 0.14.0`, `wasm-opt version 133`, `node v22.24.0`, `npm 10.9.9`, `typescript 7.0.2`, `Debian clang 19.1.7`, `LLVM 23.1.1-rust-1.99.1-stable`.
- **Recorded input & lockfile digests:** Tracks `series_sha256` for both patch series, SHA-256 digests over `packages/matrix-crypto` (53 files), `packages/pqolm` (14 files), `packages/chat-crypto` (24 files), and `LICENSE` (1 file), plus all 6 lockfiles (`locks/sdk.Cargo.lock`, `locks/wasm.Cargo.lock`, `wasm-binding/Cargo.lock`, `wasm-binding/package-lock.json`, `packages/pqolm/Cargo.lock`, `packages/chat-crypto/package-lock.json`).
- **Checked-in outputs:** `binding/pkg/matrix_sdk_crypto_wasm_bg.wasm` (5,378,121 bytes), JS glue/worker emit (`js/`), and `THIRD-PARTY-NOTICES.txt` (529,633 bytes).
- **CI gates:** `.github/workflows/ci.yml` (`Crypto release reproduces` via `scripts/ci/chat-crypto-release-gate.mjs`) and `.github/workflows/chat-crypto-release.yml` rebuild cold in the pinned container whenever crypto sources change and assert byte-for-byte equality with `packages/chat-crypto/release/`.

---

## 2. Cryptographic Constructions & Refusals

### 2.1 Hybrid Handshake (`x.olm-mlkem768.v3`)

Implemented in [lib.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/lib.rs) and [kem.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/kem.rs) per [SPEC.md](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/SPEC.md) §6–§9:

1. **Whole-object validation (fail closed):** Entry points accept complete signed Matrix objects (`device_keys`, `signed_curve25519`, `x.mlkem768` signed prekey) and forbid starting a handshake from bare public keys. Initiator verifies `user_id`/`device_id`, `x.olm-mlkem768.v3` presence in `algorithms`, Ed25519 signatures over Matrix canonical JSON by `SK_B`, `x.mlkem768` fields (`user_id`, `device_id`, `key_id`, boolean `fallback`), and FIPS 203 §7.2 encapsulation-key modulus check on the 1,184-byte `PQPK_B`.
2. **Three X25519 agreements + ML-KEM-768 encapsulation:**
   - `DH1 = X25519(IK_A, OTK_B)`
   - `DH2 = X25519(EK_A, IK_B)`
   - `DH3 = X25519(EK_A, OTK_B)` (any all-zero output rejected)
   - `(CT, SS) = ML-KEM-768.Encaps(PQPK_B)` producing a 1,088-byte ciphertext `CT` and 32-byte shared secret `SS` (stored prekeys persist only the 64-byte `d || z` seed, never an expanded decapsulation key).
3. **Wire format (`SPEC.md` §8):** Pre-key (`type: 0`) messages carry `algorithm: "x.olm-mlkem768.v3"` and `"x.kem": { "key_id": "<kid>", "ciphertext": "<CT>" }` on every pre-key message until a reply is decrypted; `x.kem` is omitted on normal (`type: 1`) messages. `ciphertext` map is restricted to a single entry keyed by the recipient's `IK_B`.

### 2.2 HKDF-SHA-256 Domain Separation & Transcript Binding

Implemented in [schedule.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/schedule.rs):

```text
ikm  = 0xFF × 32 || DH1 || DH2 || DH3 || SS                      (160 bytes)
salt = 0x00 × 32                                                 (32 bytes)
info = LP("x.olm-mlkem768.v3 root and chain")
     || LP(U_A) || LP(D_A) || IK_A || SK_A
     || LP(U_B) || LP(D_B) || IK_B || SK_B
     || EK_A || OTK_B || FB
     || LP("x.mlkem768") || LP(kid) || LR
     || SHA256(PQPK_B) || SHA256(CT)

out  = HKDF-SHA-256(salt, ikm, info, 64 bytes)
root_key  = out[0..32]
chain_key = out[32..64]
```

- Every variable-length field uses a 2-byte big-endian length prefix `LP(x)` (rejecting `>= 65,536` bytes without truncation).
- Both reusable-key flags `FB` (Curve25519 fallback, 1 byte) and `LR` (ML-KEM last-resort, 1 byte) are bound into `info` using the initiator's signed object values and the responder's own local store record (never from untrusted message flags).
- Intermediate secrets (`DH1..DH3`, `SS`, IKM, OKM, encapsulation randomness) are wrapped in `Zeroizing` and cleared before return.

### 2.3 Durable Replay Set, Atomic Prekey Erasure & Rotation Schedule

Implemented in [store.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/store.rs) and `packages/matrix-crypto/patches/sdk/0007, 0009, 0013, 0015, 0016`:

- **One-time prekey erasure:** When `LR == 0` / `FB == 0`, step 9.11 erases the ML-KEM 64-byte seed and Curve25519 one-time key inside the same atomic write transaction that stores the new Olm session and its `x.olm-mlkem768.v3` algorithm record.
- **Last-resort replay set:** When `LR == 1`, `SHA256(EK_A || CT)` is appended to the replay set for `kid` (`MAX_REPLAY_RECORD = 10,000` entries per prekey). Once full, the prekey refuses all further exchanges and rotates immediately.
- **Compare-and-swap durability (`SPEC.md` §9, §15–16):** `PrekeyStore::generation` increments monotonically on every `PreparedBatch`. SQLite executes within a single `BEGIN IMMEDIATE` transaction; IndexedDB executes within a single `readwrite` transaction under Web Locks (`withStoreLocks` in `packages/chat-crypto/src/worker-protocol/store-locks.ts`), rejecting stale generations (`check_generation` / `PrekeyStorePickle::follows`) and recovering crashed writes via `holds_write`.
  - **Auditor review target (`D-ACCEPT-ATOMIC` / `SPEC.md` §16):** Decrypted first-message payloads (`plaintext_for_durable_write` / `hybrid_kept`) are passed into the same storage transaction before commit (so a crash between commit and handling does not lose a room key after spending the OTK), and are released to the application only after the transaction commits.
  - **Auditor review target (CAS vs. external lock, `SPEC.md` §16):** Correctness across concurrent writers rests on generation CAS inside the storage transaction even without an OS/cross-tab lock; Web Locks provide liveness in browsers.
- **Supply, rotation & grace constants (`src/store.rs:40-62`):**
  - `SUPPLY_TARGET = 50`, `SUPPLY_LOW_WATER = 25` (for both `signed_curve25519` and `x.mlkem768`).
  - `MAX_ONE_TIME_PREKEYS = 5_000` (oldest unpublished/published OTKs evicted past 5,000), `MAX_REUSABLE_KEYS = 2`.
  - `ROTATE_AFTER_USE_SECS = 3_600` (1 hour after reusable key use), `REUSABLE_MAX_AGE_SECS = 7 * 86_400` (7 days max age), `REUSABLE_GRACE_SECS = 14 * 86_400` (14-day grace for previous pair, capped at 2 active reusable pairs).
  - **Post-restore retirement (`retire_after_restore`):** Retires both reusable pairs immediately without the 14-day grace period. *(Open item in `SPEC.md` §16: `retire_after_restore` preserves one-time prekeys; retiring OTKs as well would prevent post-restore OTK replay at the cost of up to 50 in-flight handshake failures.)*

### 2.4 Strict Refusals & Device Trust Rules

Documented in [SPEC.md](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/SPEC.md) §12 and [packages/matrix-crypto/README.md](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/matrix-crypto/README.md):

- **Refused classical & recovery mechanisms (patches `0008`, `0017`, `0018`, `0019`):**
  - Classical Olm (`m.olm.v1.curve25519-aes-sha2` / v2) refused in both directions (`EventError::UnsupportedAlgorithm`, `SessionCreationError::Hybrid(AlgorithmNotOffered)`).
  - Devices not listing `x.olm-mlkem768.v3` receive no claims, no Olm sessions, and an `m.no_olm` withheld notice on room-key share (`OlmError::MissingSession`).
  - Stock room algorithm refused (`SessionCreationError::Algorithm`); only `x.megolm.v1.aes-sha2.olm-mlkem768` rooms encrypt/decrypt, and inbound Megolm sessions are accepted only from Olm sessions whose stored record names `x.olm-mlkem768.v3`.
  - Server-side key backup (`m.megolm_backup.v1.curve25519-aes-sha2`), backup decryption key gossip (`m.secret.send` / MSC4385), room-key imports/exports, secrets bundles, MSC4268 history bundles (`m.history_not_shared`), forwarded room keys, `m.room_key_request`, and dehydrated devices (`DehydrationError::HybridOlm`) are all refused.
- **Cross-signing trust gate (patch `0020`, `SPEC.md` §1):**
  - Every user must have cross-signing set up; our own identity must be verified; peer devices must be signed by their owner's self-signing key with no unacknowledged pin violation or withdrawn verification (`has_pin_violation()` / `was_previously_verified()` false).
  - Local-only device trust without owner cross-signing signature is refused; local blacklisting (`m.blacklisted`) still excludes.
  - **Whole-room stop (`D-TRUST-RULE` ambiguity 10):** Any room member's unacknowledged identity change aborts `share_room_key` with `VerifiedUserChangedIdentity` for the entire room until acknowledged (`pin_current_master_key` or `withdraw_verification`).
- **Sealed browser driver storage & replay guard (`packages/chat-crypto/`):**
  - [deviceSecret.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/frontend/src/app/lib/chat/session/deviceSecret.ts) generates a 32-byte random per-device secret inside the Worker (`<store>::device-secret`), never exposed to page memory.
  - [sealed-storage.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/chat-crypto/src/sealed-storage.ts) derives distinct HKDF-SHA-256 keys for HMAC-SHA-256 storage key names, AES-256-GCM storage values (bound with hashed key name as AAD), and HMAC-SHA-256 replay event-id digests.
  - `ReplayGuard` (`packages/chat-crypto/src/replay.ts`) records seen `(sessionId, messageIndex)` pairs and clamps `rotationPeriodMessages` to `MAX_INDEX` (`driver.ts:1914-1917`).

---

## 3. Test Vector & Verification Evidence

### 3.1 `packages/pqolm` Vector Suites

Verified in [kem_vectors.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/tests/kem_vectors.rs), [vectors.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/tests/vectors.rs), and [negative.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/tests/negative.rs):

| Suite | File(s) | Count | Coverage |
|---|---|---|---|
| **NIST ACVP (FIPS 203 ML-KEM-768)** | `vectors/nist/key-gen.json` (25), `vectors/nist/encap-decap.json` (55: 25 encap, 10 decap, 10 `ek` check, 10 `dk` check) | **80** | Exact KAT match on `Kem` trait (`DefaultKem`) & expanded-key check. |
| **Wycheproof ML-KEM-768** | `mlkem_768_test.json` (201), `mlkem_768_encaps_test.json` (265), `mlkem_768_keygen_seed_test.json` (100), `mlkem_768_semi_expanded_decaps_test.json` (9) | **575** | Valid/invalid seed keygen, invalid encapsulation key rejection, implicit rejection decapsulation. |
| **Cross-impl positive handshake** | `vectors/handshake/rust.json` (8), `go.json` (8), `wrappers.json` (8) | **16** (+ 8 wrappers) | Covers all 4 `(LR, FB)` combinations; cross-checked natively in Rust, in WASM, and in Go (`packages/pqolm/gocross/`). |
| **Negative handshake vectors** | `vectors/handshake/negative.json` | **22** | Covers every `SPEC.md` §10 failure: bad `ek` modulus/length, low-order X25519 keys, bad `CT` length, altered `CT`/`LR`/`FB`/`kid`/party IDs/keys; plus Rust/WASM signature checks. |

### 3.2 Two-Home Federated Synapse Acceptance Evidence (`S5 C7b`)

Recorded in [mission-21-s5-c7b-acceptance-2026-12-13.md](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/docs/reports/mission-21-s5-c7b-acceptance-2026-12-13.md) (`e2e/chat/chat-acceptance.spec.ts`, run against real Docker federated Synapse `1.167` `home-a` + `home-b`, Postgres `db-a` + `db-b`, GoTrue, Express bridge backends, production `next build` + `next start`, real `WasmCrypto` Worker + IndexedDB + `navigator.locks`):

- **Production bundle guard:** `1,990` files in `.next/` scanned (`0` occurrences of `chat_crypto_test_double`), and `check-chat-crypto-unloaded.mjs` confirmed WASM/worker chunks are isolated strictly to `/chat` routes.
- **Two-home E2E & restart ordering (Items 1–2):** Alice (`home-a`) and Bob (`home-b`) completed bridge JWT login, device bootstrap, invite-before-join consent gating, 1:1 DM + group messaging, and chronological ordering across `home-b` Synapse restart.
- **`psql` ciphertext-only proof (Item 3):** Direct Postgres inspection across `db-a` and `db-b` found **0** `m.room.message` plaintext rows in encrypted rooms, `>= 8` `x.megolm.v1.aes-sha2.olm-mlkem768` events per room, and **0** matches across `event_json` for every plaintext sentinel string.
- **Stock client shut-out (Item 4):** Unmodified stock HTTP client (`m.olm.v1.curve25519-aes-sha2` / `m.megolm.v1.aes-sha2`) joined the group room, received **0** `m.room_key` / `m.forwarded_room_key` to-device events, and its injected plaintext `m.room.message` was rejected by both Alice and Bob (`"A message was sent without encryption and isn't shown."`).
- **7-emoji SAS multi-device verification (Item 5):** Second clean browser context for Alice completed 7-emoji SAS comparison and decrypted/sent room messages.
- **Identity-change blocking (Item 6):** Resetting Bob's cross-signing identity on `home-b` paused Alice's composer (`"Security key changed"` with previous/new safety codes) until Alice explicitly clicked `"Accept"`, then delivered a new encrypted event to `db-a`.
- **Browser engine coverage gap:** Chromium passed (exit `0`). Firefox and WebKit exited `1` locally because Playwright browser binaries were not downloaded on the local runner; cross-engine validation of `navigator.locks`, module workers, and IndexedDB in Firefox/WebKit remains open for CI/S9.

---

## 4. S6 Agent Key-Isolation Audit Targets (S6 Design §J.2)

Per `docs/reports/mission-21-s6-artifact-threads-design-2026-12-13.md` §J.2, S6 adds no cryptographic primitives, but relies on six security-critical isolation properties that the external audit must review:

### (a) Three-Layer / Two-Enforced-Layer Agent Exclusion (Invariants I1 & I2)

- **Invariant I1:** Every agent is its own Matrix user (`^a[a-z2-7]{20}$`), never a device signed by its human owner's cross-signing identity.
- **Invariant I2:** Human clients pass only joined human users to `prepareRoom` and `encryptRoomEvent`:
  1. **Layer 1 (Client classifier & recipient filter):** [eventKinds.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/frontend/src/app/lib/chat/eventKinds.ts) (`isAgentLocalpart`, `isAgentUser`, `classifySender`, `failClosed`, `filterAgentRecipients`) classifies any `^a[a-z2-7]{20}$` localpart (on any home) and any user named in `x.agent.principal` or `x.agent.grant` state as `"agent"`. [client.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/frontend/src/app/lib/chat/client.ts) (`#recipientsFor`, lines 1108-1119) strips all agents before and after any custom `filterRecipients` seam prior to calling `prepareRoom` and `encryptRoomEvent`.
  2. **Layer 2 (Crypto driver / port fail-closed refusal):** [session.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/frontend/src/app/lib/chat/session/session.ts) (line 403) passes `refuseUsers: { localpartPattern: AGENT_LOCALPART_RE.source }` in `OpenParams` to the worker. [driver.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/chat-crypto/src/driver.ts) (`isRefusedUser`, `checkRefusedUsers`, lines 1849-1895) rejects any `prepareRoom` or `encryptRoomEvent` call containing a refused user with `{ code: "recipient-refused", message: "one or more recipients are refused" }` before any `keys-query`, `keys-claim`, or `shareRoomKey` (leaving `userDevices` and `identityState` allowed; worker protocol bumped to `PROTOCOL_VERSION = 7`, ReDoS-guarded in `packages/chat-crypto/src/validate.ts`).
  3. **Layer 3 (Crate-level deny-list):** Deliberately **omitted** (`0` upstream lines spent; `O17` in S6 design §C.4), because Layer 2 blocks disallowed member lists before `matrix-sdk-crypto` is called and `matrix-sdk-crypto` only ever shares with the passed user list.
- **Agent-side exclusion:** [agentThreads.sync.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/agent-threads/agentThreads.sync.ts) (`listJoinedHumanMembers`, lines 175-196) excludes `ownAgentUserId`, `principalsByAgent`, `grantsByOwner`, and `isAgentMatrixUserId`, ensuring an agent shares its outbound `x.artifact.embed` keys only with joined humans.

### (b) Restricted Agent Sync Dropping All `to_device` Events & Allowlisted Client

- **Server-side filter:** `AGENT_RESTRICTED_SYNC_FILTER` in [agentThreads.matrixClient.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/agent-threads/agentThreads.matrixClient.ts) (lines 39-62) sets `room.timeline.limit: 0`, restricts `room.state.types` to `m.room.member`, `m.room.power_levels`, `m.room.create`, `m.room.encryption`, `x.agent.grant`, `x.agent.principal`, and excludes all `account_data`, `ephemeral`, and `presence`.
- **Pre-crypto `to_device` discard:** `runAgentSyncPass` in [agentThreads.sync.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/agent-threads/agentThreads.sync.ts) (lines 302-314) unconditionally passes `toDevice: []` to `deps.port.receiveSync(...)`. Even if a modified human client or compromised homeserver sends a `to_device` room key to the agent, the crypto machine never receives it.
- **Allowlisted Matrix client:** `AgentMatrixClient` (`AgentEndpoint` union in `agentThreads.matrixClient.ts:70-132`) exposes only `login`, `keys-upload`, `keys-query`, `keys-claim`, `send-to-device` (`m.room.encrypted` or `m.room_key.withheld`), `signatures-upload`, `device-signing-upload`, `restricted-sync`, `join`, `leave`, `agent-principal-state` (pinned to `x.agent.principal` and the agent's own user ID), and `encrypted-room-send` (pinned to `m.room.encrypted`). No room-read, plaintext-send, media, or `preview_url` endpoint exists.

### (c) Agent Handling of Human Identity Changes (`O6`)

- When a human member's cross-signing identity changes in a room where an agent holds a grant, `share_room_key` fails with `identity-needs-acknowledgement` (`agentThreads.gateway.ts:490-523`).
- The delivery job ([agentThreads.jobs.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/agent-threads/agentThreads.jobs.ts), line 198) fails closed with `identity_needs_acknowledgement` and **never** calls `acknowledgeIdentityChange` automatically.
- Resolution requires an explicit, owner-authenticated, audited action via `acknowledgeHumanIdentityForAgent` ([agentThreads.gateway.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/agent-threads/agentThreads.gateway.ts), lines 580-654), which verifies principal ownership, rejects agent targets, records `agent.identity.acknowledged` with `previousMasterKey` and `masterKey`, and discards the room's outbound session.

### (d) Strict `p…` vs. `a…` Namespace Isolation

- **Format & DB constraints:** [matrixIdentity.shared.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/matrix-identity/matrixIdentity.shared.ts) (`PERSON_LOCALPART = /^p[a-z2-7]{20}$/`, `AGENT_LOCALPART = /^a[a-z2-7]{20}$/`) and [20261213_01_agent_threads.sql](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/migrations/20261213_01_agent_threads.sql) (`matrix_accounts_localpart_format` CHECK constraint, lines 25-28) enforce disjoint 100-bit base32 localpart namespaces (`p…` for `person`/`reset_sink`; `a…` for `agent`).
- **Token minter isolation:** [matrixIdentity.tokens.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/matrix-identity/matrixIdentity.tokens.ts) (`mintLoginToken` rejects any non-`p…` localpart; `mintAgentJwtToken` rejects any non-`a…` localpart). [matrixIdentity.agents.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/matrix-identity/matrixIdentity.agents.ts) requires an active `person` owner account and registers agents with neutral `AGENT_DISPLAY_NAME = "Agent"`.
- **Dual-event room attribution:** Attribution in-room requires matching `x.agent.grant` (state key = owner's `@p…`) and `x.agent.principal` (state key = agent's `@a…`), preventing third-party spoofing because Matrix forbids writing a `@`-prefixed state key that differs from the sender.

### (e) 60-Second Pre-Key Hold Interplay & Outbound Session Discard (`discardRoomKey`)

- As proven in [mission-21-s6-a0-probe-2026-12-13.md](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/docs/reports/mission-21-s6-a0-probe-2026-12-13.md) (Probes 1 & 4), a human client that has never tracked an agent holds the agent's pre-key message in `OlmMachine::hybrid_hold` (`HOLD_MS = 60_000`, capped at 256 messages / 1 MiB per user, 512 / 4 MiB per server, 1,024 / 8 MiB global), triggers one `/keys/query`, pins the agent's cross-signing identity, and decrypts on the follow-up sync (`trust: "unverified"`, `signedByOwner: true`).
- If the agent's identity changes (e.g., store loss) or a receiver does not acknowledge/sync within 60 seconds, the receiver drops the held room key silently without notifying the sender.
- To prevent stranding subsequent embeds on an unreadable Megolm session, `packages/chat-crypto` (`S6 D1`) exposes `discardRoomKey(roomId)` (`OlmMachine::discard_room_key` / `invalidateGroupSession`, **0 upstream lines**), and `agentThreads.gateway.ts` invokes it after idle timeouts (`shouldDiscardBeforeDelivery`), after `acknowledgeHumanIdentityForAgent`, and upon room leave/revocation, forcing a fresh outbound Megolm session on the next delivery.

### (f) Proof That Agent Key Store Holds Zero Human Inbound Megolm Sessions

- **A0 Empirical Probe (`mission-21-s6-a0-probe-2026-12-13.md`, Probe 1, lines 56-58):** On real `WasmCrypto` + `release/binding/node.mjs` + `Homeserver`, raw `OlmMachine.roomKeyCounts()` on the agent returned `{ total: 0, backedUp: 0 }` before human chat and `{ total: 0, backedUp: 0 }` after human chat plus a faulty `m.room.encrypted` `to_device` key sent to `[BOB, AGENT]` (dropped by `toDevice: []`), incrementing only for the agent's own paired inbound copy of its own outbound session (`total: 1`, then `2` after invalidation).
- **Real-binding integration regression ([agentThreads.realBinding.test.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/agent-threads/__tests__/agentThreads.realBinding.test.ts), lines 182-571):** Drives real `WasmCrypto`, `Homeserver`, `createAgentGateway`, and `createAgentMatrixClient`. Even when Bob explicitly calls `bobPort.encryptRoomEvent` with `members: [ALICE_ID, BOB_ID, AGENT_ID]` and places a real encrypted to-device room key in `AGENT_ID`'s homeserver inbox, `gateway.sync()` drops it (`toDeviceDroppedCount >= 1`), `receiveSync` spy sees `toDevice: []` and `roomKeys: []` on every sync, and `agentPort.decryptRoomEvent` on both Alice's and Bob's human messages returns `{ kind: "undecryptable", reason: "missing-key" }`.

---

## 5. Honest Threat Model & Stated Residuals

This dossier explicitly avoids overclaiming. The following boundaries and open gaps apply as of commit `fbeba943`:

1. **Agent exclusion is an enforced recipient list + port-level refusal, NOT a mathematical impossibility:**
   - A modified human client that strips `filterAgentRecipients` and disables `refuseUsers` can share a human Megolm key to an agent's `@a…` account (though `agentThreads.sync.ts` still drops `to_device` events on an unmodified gateway).
   - **Web server trust boundary:** Today the web chat client and `packages/chat-crypto` WASM/JS live on and are served by the backend/frontend server. A compromised web/backend host could serve modified JavaScript that bypasses `refuseUsers` or exfiltrates keys (`docs/reports/mission-21-s6-artifact-threads-design-2026-12-13.md` §C.4, §J.5). Station **S7** removes this server-served-JS trust assumption on mobile by bundling signed native crypto inside the mobile binary.
2. **Bridge signing key & re-authentication secret trust boundaries (`D-SIGNIN`, `D-IDENTITY-RESET`):**
   - **Login JWT signing key (`matrixIdentity.tokens.ts`):** Anyone holding the `org.matrix.login.jwt` ES256 private key can mint login tokens for any local user on the homeserver (including admins), and Synapse auto-creates unknown accounts on token login. Therefore the homeserver admin API must never be exposed where clients connect, and the signing key is as sensitive as an admin credential. Newly created devices are not cross-signed by the user's existing devices and receive no existing room keys.
   - **Re-authentication secret (`matrixIdentity.secrets.ts`, `matrixIdentity.reset.ts`):** Under `D-IDENTITY-RESET` (default: allowed, subject to `D-EMAIL-SENDER`), the backend holds each user's AES-256-GCM sealed re-authentication password so it can complete Synapse's UIA `m.login.password` stage for signing-key replacement. A full backend compromise holding both the sealing key and an account's access token (or admin token + JWT key) could replace a user's cross-signing identity—**loudly**, triggering blocking `"Security key changed"` warnings for all contacts. Currently resets fail closed in production because `D-EMAIL-SENDER` is unconfigured (`matrixIdentity.notice.ts`).
3. **Agent gateway compromise residual (`§J.4`):**
   - A compromised agent gateway holds the agent's cross-signing/device keys and can encrypt valid `x.artifact.embed` phishing links to rooms with active grants (bounded by per-room/principal rate limits, kind allowlists, host-only URL display, click-to-load policy, and owner kill-switch revocation), but holds **zero** human Megolm keys and **zero** owner identity keys. `agent_deliveries` stores `url_host` and `url_sha256` only—never title, full URL, or content.
4. **Foreign-home agents / automation (`§C.5`, `§J.10`):**
   - Namespace enforcement (`^a[a-z2-7]{20}$`) is guaranteed only for accounts provisioned by this install's bridge. An automated account on a federated foreign home using a `p…`-style or arbitrary localpart is indistinguishable from a human user to clients; consent-before-contact (`InviteCard`) and user/server blocking (`/safety/blocks`) are the controls.
5. **Authentication is classical (`SPEC.md` §1):**
   - Device and cross-signing signatures use Ed25519 and X25519; an active attacker capable of breaking Ed25519/X25519 in real time during an exchange can impersonate a device. Olm's post-setup symmetric ratchet and Megolm's cipher are classical; post-compromise recovery is not post-quantum.
6. **Remaining pre-audit & pre-production gaps (as of `fbeba943`):**
   - **S3.7g:** Staged client-side identity reset flow in `packages/chat-crypto` (backend reset also remains gated on `D-EMAIL-SENDER`).
   - **S3.8 & S6 N1 (Native Rust+SQLite crypto host & mobile FFI):** Not yet landed. Today `agentThreads.gateway` targets `AgentCryptoPort` (verified in Node against volatile `storeName: null` `WasmCrypto`, not production-durable `SqliteCryptoStore` + durable `DriverStorage` per A0 Probe 3), and `mobile/` remains a Capacitor shell over `server.url` (`mobile/capacitor.config.ts`). S3.8/N1 is estimated to add `0` upstream lines for N1 and `10` upstream lines for `matrix-sdk-crypto-ffi` (`1,703 / 2,000` total).
   - **S3.9:** Upstream rebase rehearsal onto newer `matrix-rust-sdk` (`e80ca8e8f2e1d3de4908219f6a0e34d33fa3d084`) has not yet been run to measure real rebase duration.
   - **S7:** Bundled signed mobile chat client, shared native SQLite store across app + iOS Notification Service Extension, server selection, and content-free APNs/FCM push are not yet built.
   - **S6 E1:** Two-home Playwright E2E acceptance covering rogue-agent prose refusal, stock client isolation, live grant revocation, and zero-request-on-arrival network capture is not yet landed.
   - **Firefox & WebKit E2E (`S5 C7b`):** Only Chromium executed the two-home `WasmCrypto` suite; Firefox and WebKit browser tests remain unexecuted locally.
   - **S9:** Staging two-home federation deployment & org onboarding/offboarding merge/proof remain open (gated on `D-DEPLOY`).
   - **Formal symbolic model (`SPEC.md` §16):** Appendix T is an informal cryptographic argument; no mechanized symbolic proof (e.g., Tamarin/ProVerif) exists.
   - **Unsettled owner decisions (`goals/mission-21-group-chat.md`):** `D-TRUST-RULE` ambiguity 10 (whole-room pause vs. skipping changed member), `D-RECOVERY` (no history on new devices), `D-SIGNIN`, `D-IDENTITY-RESET`, `D-EMAIL-SENDER`, and `S6 O1–O17` remain on conservative defaults awaiting final owner sign-off.
