# Mission 21, S6 Package A0: Agent-Principal Technical Probe

**Date:** 2026-12-13
**Base commit:** `84739436` (`main`)
**Scope:** Empirical probe and static API inspection only; zero product code changes, zero lines added to `packages/matrix-crypto/patches/`.
**Harness:** Checked-in release WASM binding (`packages/chat-crypto/release/binding/node.mjs`), `packages/chat-crypto/src/` (`WasmCrypto`, `CryptoDriver`, `WasmCore`), and the in-memory homeserver (`packages/matrix-crypto/test-support/homeserver.mjs`) on Node.js `v22.19.0` (macOS Apple Silicon), plus direct inspection of the pinned upstream trees (`matrix-rust-sdk` at `615b381dbf0e39a0302d94133309b65dabf25f8d`, `matrix-sdk-crypto-wasm` at `d1d03afa9895abe70075a575f0b50dc6302e5442`, with all 20 SDK + 8 WASM patches applied).

---

## Summary Verdict Table

| Probe | Observed Result | Verdict | Blocker | Impact on D1, N1, G1, S3.8 |
|---|---|---|---|---|
| **1. Unlisted agent key acceptance** | Human `WasmCrypto` machine that never passed `@a…` to `prepareRoom()` / `encryptRoomEvent()` holds the agent's pre-key message on sync #1, auto-emits `keys-query` for `@a…`, pins `@a…`, and releases + decrypts `x.artifact.embed` on sync #2 (`trust: "unverified"`, `signedByOwner: true`). Agent store holds `0` human inbound sessions. | **PASS** | None | **G1 / F1:** Confirm F1 accepts `trust: "unverified"` (with `shieldStrict.code === "UnverifiedIdentity"`) as the expected pinned-but-not-owner-verified state for an agent (`packages/chat-crypto/src/wasm/core.ts:696-697`). No extra human tracking call needed before receiving from an agent. |
| **2. Headless agent cross-signing bootstrap** | `bootstrapCrossSigning()` completes headlessly with zero UI and zero interactive auth on `homeserver.mjs`, ending at `status: "ready"`, `heldIdentity: "accepted"`, `ownIdentityVerified: true`, `thisDeviceTrusted: true`. Idempotent on repeat call. Matches Synapse MSC3967 first-upload behaviour in repo docs. | **PASS** | None | **G1:** Gateway simply calls `port.bootstrapCrossSigning()` after `open()`. Replacement of a lost identity still requires interactive auth on Synapse (so store loss -> revoke grant `identity-changed` and/or re-provision, matching §C.7). |
| **3. Node crypto host feasibility (R1 vs R2 vs R3)** | `WasmCrypto` with `storeName != null` fails in Node (`ReferenceError` / `core: failed`: no `indexedDB`). In-memory WASM (`storeName: null`) runs fast (`~138–174 ms` open, `20.9 ms` for N=1 first share+encrypt, `902.3 ms` for N=100, `~115 MB` RSS) but is volatile. R3 (identity-only) desyncs prekeys/OTKs. | **PASS (R1 for N1; R2 mem-only for interim G1 dev)** | None for design; N1 required for prod | **N1:** Use native `matrix-sdk-crypto` + `SqliteCryptoStore` **plus** a durable Node `DriverStorage` (sealed SQLite/Postgres) because `CryptoDriver` stores `identity:own`, `identity:accepted:*`, and `sync:position` outside `OlmMachine` (`driver.ts:187-223`). **G1:** Can develop against `WasmCrypto` (`storeName: null`) interim; never ship R2 or R3 to production. |
| **4. Discarding outbound session between deliveries** | `OlmMachine::discard_room_key` (exposed in WASM as `invalidateGroupSession(room_id)`) marks the room's outbound session invalidated in store. Next `CryptoDriver.encryptRoomEvent` -> `shareRoomKey` detects `s.invalidated()`, creates a new session, and shares only to current `members` over existing hybrid Olm sessions (`0` new claims). | **PASS** | None | **D1:** Expose `discardRoomKey(roomId)` on `CryptoPort` / `CryptoDriver` / `WasmCore` / `HybridBinding` with **0 upstream lines** (only adding `invalidateGroupSession` to `src/wasm/binding.ts` and bumping `worker-protocol` version). **G1:** Call `discardRoomKey(roomId)` after idle / human identity ack as §C.6 specifies. |
| **5. Zero upstream lines for native host** | Every symbol needed by a native Rust+SQLite `CryptoCore` crate (`OlmMachine`, `SqliteCryptoStore`, `Store` via `Deref<Target = DynCryptoStore>`, `create_store_lock`, `SenderData`, `OutboundGroupSession`, `InboundGroupSession`, `hybrid_olm_glue::ROOM_ALGORITHM`) is `pub` in `matrix-sdk-crypto` / `matrix-sdk-sqlite`. | **PASS** | None | **N1:** **0 upstream lines** when built directly over `matrix-sdk-crypto` + `matrix-sdk-sqlite`. **S3.8:** Shares the pure-Rust core crate (0 upstream lines) while `matrix-sdk-crypto-ffi` keeps the already-scoped **10 upstream lines** (`crate-type` + `inner()`), holding total at **1,703 / 2,000** lines (297 headroom). |

---

## Probe 1: Unlisted Agent Key Acceptance & Agent Key Isolation

### What was run
- Parties on `WasmCrypto` + `release/binding/node.mjs` + `Homeserver` (`packages/matrix-crypto/test-support/homeserver.mjs`):
  - Human Alice: `@p00000000000000000001:home.test` (`ALICE1`)
  - Human Bob: `@p00000000000000000002:home.test` (`BOB1`)
  - Agent: `@a00000000000000000001:home.test` (`AGENT1`)
  - Room: `!thread1:home.test` (`algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768"`)
- All three opened (`storeName: null`), bootstrapped cross-signing, and ran initial syncs. Alice and Bob **never** queried, tracked, or passed `AGENT` to `prepareRoom()` or `encryptRoomEvent()`.
- Alice encrypted `m.room.message` (`$h1`) with `members: [ALICE, BOB]`; Bob synced twice and decrypted `"secret human chat 1"`.
- Agent encrypted `x.artifact.embed` (`$e1`) with `members: [ALICE, BOB]` (humans only).
- Separately, a raw `OlmMachine` run inspected `OlmMachine.roomKeyCounts()` on `agentRaw` before human chat, after human chat + restricted sync (`toDevice: []`), and after `agentRaw.shareRoomKey([ALICE])`.

### Observed output
1. **Before agent sends:**
   - `alice.port.identityState(AGENT)` → `{ ok: true, value: { kind: "unknown", userId: "@a00000000000000000001:home.test" } }`
   - `alice.port.userDevices(AGENT)` → `{ ok: true, value: [] }`
2. **Agent send (`encryptRoomEvent` to `[ALICE, BOB]`):**
   - Requests sent by agent: `keys-query`, `keys-claim` (Curve25519), `keys-claim` (ML-KEM), `to-device` (`m.room.encrypted`).
3. **Alice sync #1 (`alice.sync()`):**
   - `receiveSync` output: `{ roomKeys: [], undecryptableToDevice: 0, droppedToDevice: { tooLarge: 0, malformed: 0, refused: 0, trapped: 0, details: [] }, requests: { sent: 2, failed: 0, failedKinds: [], refusedRoomEvents: 0 } }`
   - Requests flushed during sync #1: `[{"kind":"keys-upload","ok":true},{"kind":"keys-query","body":{"device_keys":{"@a00000000000000000001:home.test":[]}},"ok":true}]`
   - `alice.port.identityState(AGENT)` after sync #1: `{ ok: true, value: { kind: "pinned", userId: "@a00000000000000000001:home.test", masterKey: "EzfKthgkCOwuSfHp/7NQQrjLQ3dnuDOUQLKVibPSMPg" } }`
   - `alice.port.decryptRoomEvent` on `$e1` after sync #1 (before sync #2): `{ kind: "undecryptable", eventId: "$e1", reason: "missing-key", withheldCode: null }`
4. **Alice sync #2 (`alice.sync()`):**
   - `receiveSync` output: `roomKeys: [{ roomId: "!thread1:home.test", sessionId: "GxP5pNJ5VEmlRSWydAcJLKDotaRPQEruSxG9wvBPhc4", sender: "@a00000000000000000001:home.test" }]`, `undecryptableToDevice: 0`
   - `alice.port.userDevices(AGENT)`: `[{ userId: "@a00000000000000000001:home.test", deviceId: "AGENT1", displayName: null, signedByOwner: true, verified: false, blacklisted: false, isThisDevice: false }]`
   - `alice.port.decryptRoomEvent` on `$e1`:
     - `kind: "decrypted"`, `sender: "@a00000000000000000001:home.test"`, `senderDevice: "AGENT1"`, `type: "x.artifact.embed"`
     - `trust: "unverified"`
     - `shieldStrict: { color: "red", code: "UnverifiedIdentity", message: "Encrypted by an unverified user." }`
     - `shieldLax: { color: "none", code: null, message: null }`
     - `messageIndex: 0`, `replayCheck: "recorded"`
5. **Agent key isolation & inbound key counts:**
   - When a faulty human client (`Bob`) sent an `m.room.encrypted` to-device room key to `[BOB, AGENT]`, the agent's raw homeserver inbox had `1` event; after the gateway's restricted sync replaced `toDevice: []`, `agent.port.receiveSync` returned `{ roomKeys: 0, toDevice: 0, undecryptableToDevice: 0 }`.
   - `agent.port.decryptRoomEvent` on human `$h1`: `{ kind: "undecryptable", eventId: "$h1", reason: "missing-key", withheldCode: null }`.
   - Raw `agentRaw.roomKeyCounts()`: `{ total: 0, backedUp: 0 }` before chat; `{ total: 0, backedUp: 0 }` after human chat + restricted sync; `{ total: 1, backedUp: 0 }` after `agentRaw.shareRoomKey([ALICE])` (the agent's own paired inbound copy of its outbound session, created at `crates/matrix-sdk-crypto/src/session_manager/group_sessions/mod.rs:707-725`); `{ total: 2 }` after invalidating and creating a second outbound session. **Zero** inbound group sessions from any human sender.

### Mechanism & citations
- On sync #1, the responder refuses immediate acceptance of an unknown device (`crates/matrix-sdk-crypto/src/olm/account.rs:140-143`, `OlmError::HybridNotYet`) and routes the pre-key event into `OlmMachine::hybrid_hold` (`crates/matrix-sdk-crypto/src/machine/mod.rs:3639-3660`), which calls `mark_user_as_changed(&user)` (`:3652`), queuing the automatic `/keys/query` for `@a…`.
- Once the `/keys/query` response arrives in sync #1, the agent's cross-signing identity is pinned (`PinViolation` / `identity_needs_user_approval` false on first sight) and `AGENT1` passes `trusted_device` (`signedByOwner: true`). On sync #2, the held message is re-processed (`machine/mod.rs:3632-3634`) and decrypted, storing the Megolm room key.
- **60-second hold caveat:** If the human client's follow-up sync does not complete within `HOLD_MS = 60_000` (`packages/chat-crypto/src/driver.ts:97`, `packages/matrix-crypto/README.md:308-320`), the held `m.room_key` is dropped as undecryptable. Because the agent gateway rotates outbound sessions between idle deliveries (Probe 4), the next delivery creates a new room key rather than stranding the session.
- **Mapping note for S6 F1/F2:** `wasm-binding/src/lib.rs:742` emits `"unverified-identity"` for a pinned-at-first-sight cross-signed sender, which `WasmCore.senderTrust()` (`packages/chat-crypto/src/wasm/core.ts:696-697`) maps to `CryptoPort` `trust: "unverified"` (while `shieldStrict` reports `{ color: "red", code: "UnverifiedIdentity" }` per `wasm-binding/src/lib.rs:851` and `eventKinds.ts:41-43`). F1/F2 must treat `trust: "unverified"` as the valid pinned agent state (showing `"not verified"` as plain text per §C.5, while refusing `"identity-changed"`, `"unsigned-device"`, `"unknown-device"`, and `"insecure-source"`).

---

## Probe 2: Headless Agent Cross-Signing Bootstrap

### What was run
- Called `agent.port.bootstrapCrossSigning()` on `@a00000000000000000001:home.test` (`AGENT1`) with no UI and no interactive auth handler, then inspected `net.sentBy(AGENT, "AGENT1")`, `identityState(AGENT)`, `health()`, and a second `bootstrapCrossSigning()` call.

### Observed output
- Outgoing requests in order:
  1. `keys-upload` (device keys + 50 Curve25519 + 50 ML-KEM one-time keys + fallbacks)
  2. `keys-query` × 3 (driver own-identity read & pre-upload check, `packages/chat-crypto/README.md:191-194`)
  3. `signing-keys-upload` (`POST /_matrix/client/v3/keys/device_signing/upload`)
  4. `signature-upload` (`POST /_matrix/client/v3/keys/signatures/upload`)
  5. `keys-query` (post-upload confirmation)
- Return value of `agent.port.bootstrapCrossSigning()`:
  `{ status: "ready", heldIdentity: "accepted", hasMaster: true, hasSelfSigning: true, hasUserSigning: true, ownIdentityVerified: true, thisDeviceSigned: true, thisDeviceTrusted: true }`
- `agent.port.identityState(AGENT)`: `{ ok: true, value: { kind: "own", userId: "@a00000000000000000001:home.test", masterKey: "EzfKthgkCOwuSfHp/7NQQrjLQ3dnuDOUQLKVibPSMPg", verified: true } }`
- `agent.port.health()`: `{ open: true, moduleStopped: false, restartRealm: false, stopReason: null, mode: "full", discardedSignatures: 0, refusedRoomEvents: 0, thisDeviceTrusted: true, prekeys: { needsRetirement: false, waitingForUpload: false, waitingReports: 0, rotationHeldBack: null, lastError: null, problems: [] } }`
- Calling `agent.port.bootstrapCrossSigning()` a second time returned the same `status: "ready"` (`heldIdentity: "accepted"`) without replacing keys.

### Real homeserver UIA comparison
- `packages/matrix-crypto/test-support/homeserver.mjs:149-162` demands interactive auth (`AuthRequired` 401) only when *replacing* an existing master key (`s.master[user] !== undefined`), returning `200` with no auth on the first upload.
- This matches Synapse `1.167.0` behaviour already documented in `docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md:597-601,612-617` (MSC3967 allows the first `POST /keys/device_signing/upload` without interactive auth when no cross-signing identity exists yet).
- **Consequence for G1:** First-time agent provisioning succeeds headlessly. If an agent's SQLite store is ever lost, it must **not** call `bootstrapCrossSigning(true)` headlessly (Synapse refuses unauthenticated replacement, and `driver.ts` never passes `reset = true`, `src/wasm/core.ts:437`); instead, follow §C.7 (revoke grants with `identity-changed` and either reset via the bridge's `reauth` flow or provision a fresh principal/device).

---

## Probe 3: Node Crypto Host Feasibility (R1 Native vs R2 WASM+Fake-IDB vs R3 Identity-Only)

### Node persistence probe
- `WasmCrypto.open({ ..., storeName: "agent-store", passphrase: "secret" })` with `memoryStorageFactory()` in Node returned:
  `{ ok: false, error: { code: "internal", message: "an unexpected failure (core: failed)" } }` (IndexedDB missing in Node).
- With `indexedDbStorageFactory(memoryStorageFactory())` in Node, it returned:
  `{ ok: false, error: { code: "internal", message: "an unexpected failure (ReferenceError)" } }` (`indexedDB is not defined` in `packages/chat-crypto/src/idb-storage.ts`).
- `fake-indexeddb` is not installed anywhere in the repository; `packages/chat-crypto/test/idb-storage.test.ts:16-83` mocks only `DriverStorage`, not `matrix-sdk-indexeddb`.

### Measured Node timings & footprint (`release/binding/node.mjs`, `storeName: null`, Node v22.19.0)
- **WASM module `initAsync()`:** `34.37–68.07 ms`, `+12.19–14.06 MB` RSS, `+2.54–2.55 MB` V8 heap, `+6.87 MB` external memory.
- **Agent cold `open` (`storeName: null`):** `92.65–173.96 ms` (`137.80 ms` in Probe 1, `173.96 ms` at N=1, `95.10 ms` at N=100).
- **Agent `bootstrapCrossSigning()`:** `3.83–26.35 ms`.
- **Room delivery scaling (N human members, 1 device each, CPU-only in-memory homeserver):**

| Human members (`N`) | First share + encrypt (`ms`, includes `keys-query` + `2N` claims + `shareRoomKey` + `encryptRoomEvent`) | Warm encrypt (`ms`, cached session) | Human decrypt (`ms`, 1 device) | Process RSS (`MB`) | V8 heap (`MB`) |
|---|---|---|---|---|---|
| `1` | `20.89` | `1.07` | `0.68` | `118.6` | `16.1` |
| `10` | `94.41` | `7.60` | `2.76` | `82.9` | `21.3` |
| `50` | `521.35` | `31.20` | `1.44` | `110.5` | `35.2` |
| `100` | `902.30` | `151.49` | `1.64` | `114.9` | `34.7` |

*(RSS variation across iterations reflects Node/V8 GC between test blocks; native `SqliteCryptoStore` writes were previously measured in `packages/matrix-crypto/README.md:1982` at `2.7–8.4 ms` in release builds for 15–442 KB account blobs.)*

### Architectural verdict: R1 vs R2 vs R3
1. **R1 (Native Rust + `SqliteCryptoStore` + durable `DriverStorage`) — Recommended for N1 production.**
   - `matrix-sdk-sqlite` (`SqliteCryptoStore::open_with_config` / `open_with_key`) is already patched with `x-hybrid-olm` (`patches/sdk/0002`, `0013`), enforces the `PrekeyStore` generation compare-and-swap atomically inside `BEGIN IMMEDIATE` transactions (`README:338-345`), and persists Olm sessions, ML-KEM prekeys, outbound Megolm indices, and cross-signing keys on disk.
   - **Important N1 design requirement discovered:** `CryptoDriver` (`packages/chat-crypto/src/driver.ts:187-223`) stores critical state in `DriverStorage` **outside** `OlmMachine`'s store: `sync:position`, `sync:last`, `sync:progress`, `sync:isolation`, `identity:own` (`{ master, accepted }`), `identity:accepted:<user>`, `room:unsupported:<room>`, `dedupe`, and `ReplayGuard` records. Therefore N1's TypeScript `CryptoCore` implementation MUST be paired with a durable `DriverStorage` (e.g., an extra sealed table in the principal's SQLite file exposed over the N1 RPC, or sealed Postgres/disk storage) — never `memoryStorageFactory()`.
2. **R2 (WASM in Node, `storeName: null` or `fake-indexeddb`) — Interim G1 development/test harness only.**
   - `storeName: null` works cleanly in Node for G1 integration tests and early development (`~14 MB` WASM footprint).
   - Even with `fake-indexeddb`, storage is in-memory; asynchronous disk snapshots of an in-memory IDB cannot guarantee the outbound Megolm message index is on disk before ciphertext is sent (a crash replays `(sessionId, messageIndex)`, triggering `ReplayGuard` rejection on receivers).
3. **R3 (Identity-only persistence, fresh sessions per restart) — Reject.**
   - `OlmMachine` has no safe public API to rehydrate only cross-signing + device identity keys without `PrekeyStore` / Olm state (libolm migration is intentionally unexposed in `CryptoPort`, and `README:529-536` warns against reusing device state with mismatched prekeys). Dropping Olm sessions and ML-KEM/Curve25519 one-time prekeys across restarts while keeping the same device on the homeserver leaves the server handing out stale OTKs whose private keys the restarted machine no longer holds, breaking incoming Olm pre-key handshakes. Full `SqliteCryptoStore` persistence (R1) + `discard_room_key` between deliveries (Probe 4) gives clean Megolm session rotation without prekey or Olm desync.

---

## Probe 4: Discarding Outbound Session Between Deliveries

### Upstream & binding API inspection
- **`matrix-sdk-crypto`:** `pub async fn OlmMachine::discard_room_key(&self, room_id: &RoomId) -> StoreResult<bool>` (`crates/matrix-sdk-crypto/src/machine/mod.rs:1422-1424`) delegates to `GroupSessionManager::invalidate_group_session` (`crates/matrix-sdk-crypto/src/session_manager/group_sessions/mod.rs:161-173`), which loads the active `OutboundGroupSession`, calls `s.invalidate_session()`, and persists it via `self.store.save_changes(changes)`.
- **`matrix-sdk-crypto-wasm`:** Already exports `OlmMachine.invalidateGroupSession(room_id: RoomId): Promise<boolean>` (`packages/chat-crypto/release/binding/pkg/matrix_sdk_crypto_wasm.d.ts:2888`, `.upstream/matrix-sdk-crypto-wasm/src/machine.rs:1121`).
- **`matrix-sdk-crypto-ffi`:** Already exports `OlmMachine.discard_room_key(&self, room_id: String) -> Result<(), CryptoStoreError>` (`bindings/matrix-sdk-crypto-ffi/src/machine.rs:1067`).
- **Why rotation works:** On the next `share_room_key`, `GroupSessionManager::get_or_create_outbound_session` (`group_sessions/mod.rs:304-308`) checks `if s.expired() || s.invalidated()` and calls `create_outbound_group_session(...)`, generating a fresh session and sharing it with the current `users` list.

### Empirical output (WASM `OlmMachine` + `CryptoDriver`)
1. **Idempotence of `invalidateGroupSession`:** Calling `agentRaw.invalidateGroupSession(roomId)` twice in a row returned `{ first: true, second: true }` (expected: `self.sessions.get_or_load(room_id)` still returns the stored invalidated session until `share_room_key` replaces it, `group_sessions/mod.rs:162`).
2. **Checked encrypt immediately after invalidation:** `encryptRoomEventChecked` rejected with `{ name: "RoomKeyNotSharedError", message: "the room key must be replaced: share again" }` (`wasm-binding/src/lib.rs:626-628` checks `if session.invalidated()`).
3. **Full `CryptoDriver.encryptRoomEvent` cycle:**
   - Delivery 1 (`members: [ALICE]`): requests `['keys-query', 'keys-claim', 'keys-claim', 'to-device']`, `session_id: "uskn/7T69BwDFcYWpQ+z1/Jh1Tcr/GWXI2vIhDa0pWM"`, `algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768"`.
   - Delivery 2 (no invalidation): requests `[]`, reused `uskn/7T...` at `messageIndex: 1`.
   - `agentRawMachine.invalidateGroupSession(new b.RoomId(ROOM))` → `true`.
   - Delivery 3 (`CryptoDriver.encryptRoomEvent` to `[ALICE]`): `prepare()` called `shareRoomKey`, generating a new session `43ok/mGc2/seUyqoqNhJo473Nc1KvxR7jFuBlESXeBw` and sharing it over the existing hybrid Olm session (`requests: ['to-device']`, zero new key claims). Alice decrypted all 3 (`idx: 0`, `idx: 1` on first session; `idx: 0` on new session, `trust: "unverified"`).
4. **Membership exclusion after invalidation:** Invalidating and calling `shareRoomKey` for `[BOB]` only produced session `Q9coNibIf8umUE4ERIw3JPl7PS7d47KXLFBepz1Smoc`; Bob decrypted it (`idx: 0`) and failed to decrypt Delivery 1 (`code: 0`, MissingRoomKey), while Alice failed to decrypt Bob's new session (`code: 0`, MissingRoomKey).

### Impact on D1 & G1
- **D1 requires 0 upstream lines** to add `discardRoomKey(roomId: string): Promise<Result<boolean>>` (or `Result<null>`):
  - `src/wasm/binding.ts`: add `invalidateGroupSession(room: unknown): Promise<boolean>` to `BindingMachine`.
  - `src/core.ts` / `src/wasm/core.ts`: add `discardRoomKey(roomId: string): Promise<boolean>` calling `this.m.invalidateGroupSession(new this.b.RoomId(v.roomId(roomId)))`.
  - `src/port.ts` / `src/driver.ts`: add `discardRoomKey` to `CryptoPort`, `PORT_METHODS` (`port.ts:737-771`), and `UNACCEPTED_IDENTITY_POLICY` (`port.ts:785-830`, `"allowed"` is safe since it touches only local room state and signs/sends nothing; also serialize via `this.inRoom(room, ...)` and call `this.writable()`). Adding a `CryptoPort` method + `recipient-refused` error bumps `worker-protocol`'s `PROTOCOL_VERSION` (`src/worker-protocol/index.ts:58`), which D1 already accounts for.

---

## Probe 5: Zero Upstream Lines for Native Host (Containment Check)

### Current budget status
- Measured in `packages/matrix-crypto/README.md:2552-2554` and enforced by `packages/matrix-crypto/verify.sh:32,87-108`: **1,693 of 2,000** upstream lines (`1,647` in `matrix-rust-sdk` + `46` in `matrix-sdk-crypto-wasm`; `1,567` production + `126` test; **307 lines** of headroom).

### Public API audit for a shared Rust+SQLite core crate
A shared pure-Rust crate outside the upstream trees (e.g. `packages/matrix-crypto/native-core/` or `hybrid-crypto-core`), built on `matrix-sdk-crypto` + `matrix-sdk-sqlite` + `matrix-sdk-common` + `hybrid-olm-glue` (with features `x-hybrid-olm`, `experimental-encrypted-state-events`, `qrcode`), requires **0 upstream lines** — every needed symbol is already `pub`:

| Capability | Upstream Symbols Used (all verified `pub`) | Source Location (`.upstream/matrix-rust-sdk/`) |
|---|---|---|
| SQLite store open & config | `matrix_sdk_sqlite::SqliteCryptoStore::{open, open_with_key, open_with_config}`, `SqliteStoreConfig` | `crates/matrix-sdk-sqlite/src/crypto_store.rs:150-179`, `lib.rs:95` |
| Machine build & identity | `OlmMachineBuilder::{new, with_crypto_store, build}`, `OlmMachine::{user_id, device_id, identity_keys, store}` | `crates/matrix-sdk-crypto/src/machine/mod.rs:180,221,577-605` |
| Sync & requests | `OlmMachine::{receive_sync_changes, outgoing_requests, mark_request_as_sent, update_tracked_users, query_keys_for_users, get_missing_sessions}`, `EncryptionSyncChanges`, `ProcessedToDeviceEvent`, `AnyOutgoingRequest`, `AnyIncomingResponse` | `machine/mod.rs:668,728,744,976,1971,2987,3803`; `matrix-sdk-common/src/deserialized_responses.rs:1467`; `types/requests/enums.rs:42,139` |
| Prekeys & hybrid algorithm | `OlmMachine::{hybrid_prekey_health, hybrid_retire_after_restore}`, `hybrid_olm_glue::ROOM_ALGORITHM` | `machine/mod.rs:934,944`; `lib.rs:127` |
| Room settings & session discard | `OlmMachine::{room_settings, set_room_settings, share_room_key, discard_room_key}`, `RoomSettings`, `EncryptionSettings` | `machine/mod.rs:1422,1444,3339,3355`; `store/types.rs:495` |
| Checked encrypt / decrypt | `OlmMachine::{encrypt_room_event_raw, encrypt_state_event_raw, decrypt_room_event}`, `RawEncryptionResult`, `DecryptionSettings`, `TrustRequirement`, `DecryptedRoomEvent`, `EncryptionInfo`, `AlgorithmInfo`, `VerificationState`, `VerificationLevel`, `DeviceLinkProblem`, `ShieldState` | `machine/mod.rs:125,1298,1399,2605`; `deserialized_responses.rs:55,197,242,254,298,334,1069` |
| Store session & lock access | `OlmMachine::store(&self) -> &Store`, `impl Deref<Target = DynCryptoStore> for Store`, `CryptoStore::{get_outbound_group_session, get_inbound_group_session}`, `Store::create_store_lock`, `CrossProcessLock`, `OutboundGroupSession::{session_id, shared, invalidated, expired, pickle, settings}`, `PickledOutboundGroupSession::creation_time`, `InboundGroupSession::{algorithm, sender_data}`, `SenderData` | `store/mod.rs:137,1505,2062-2068`; `store/traits.rs:105,236,484,562,724`; `outbound.rs:446,688,701,714,737,868,903`; `inbound.rs:167,188,527`; `sender_data.rs:117`; `cross_process_lock.rs:196` |
| Identities, devices & verification | `OlmMachine::{get_identity, get_user_devices, get_device, cross_signing_status, bootstrap_cross_signing, request_missing_secrets_if_needed, get_verification_request, get_verification}`, `UserIdentity`, `OtherUserIdentity::{identity_needs_user_approval, pin_current_master_key, has_verification_violation, withdraw_verification, master_key}`, `CrossSigningBootstrapRequests`, `Sas`, `QrVerification`, `VerificationRequest` | `machine/mod.rs:813,1655,1660,3049,3072,3107,3120,3491`; `identities/user.rs:446,471,482,566` |

- **Note on `pub(crate)` internals:** `CryptoStoreWrapper` (`crates/matrix-sdk-crypto/src/store/crypto_store_wrapper.rs:30`) and `GroupSessionManager` (`session_manager/group_sessions/mod.rs:146`) are `pub(crate)`, and neither is needed: `Store` publicly exposes `Deref<Target = DynCryptoStore>` and `create_store_lock`, and `OlmMachine` publicly exposes `discard_room_key` and `store()`.
- **Note on `experimental-encrypted-state-events`:** `RoomSettings::encrypt_state_events` (`store/types.rs:500`) and `OlmMachine::encrypt_state_event_raw` (`machine/mod.rs:1399`) are gated on `experimental-encrypted-state-events`, which the shared crate must enable on `matrix-sdk-crypto` (just as `wasm-binding/Cargo.toml:31` does).
- **Split between N1 and S3.8:**
  - **N1 (backend host):** Built directly on the shared Rust+SQLite core crate (as a sidecar RPC binary or Node addon) -> **0 upstream lines**.
  - **S3.8 (mobile FFI):** Wraps `matrix-sdk-crypto-ffi` (UniFFI) to inherit upstream's FFI surface and delegates hybrid/checked logic to the same shared core crate. That wrapper needs only the **10 upstream lines** already designed in `docs/reports/mission-21-s3-bindings-design-2026-12-11.md:574-589` (`crate-type = ["cdylib", "staticlib", "lib"]` and `#[doc(hidden)] pub fn inner(&self) -> (&InnerMachine, &Runtime)` in `bindings/matrix-sdk-crypto-ffi/`), bringing total upstream lines to **1,703 / 2,000** (297 lines headroom, no D-CONTAINMENT escalation needed).

---

## Recommended Updates to S6 Design / Packages (D1, N1, G1, F1)

1. **D1 (`packages/chat-crypto`):** Add `discardRoomKey(roomId: string): Promise<Result<boolean>>` backed by `OlmMachine.invalidateGroupSession` (already exported in `release/binding/pkg/matrix_sdk_crypto_wasm.d.ts:2888`, 0 upstream lines). Add `"discardRoomKey"` to `PORT_METHODS` and `UNACCEPTED_IDENTITY_POLICY` (`"allowed"`), serialize with `inRoom`, require `writable()`, and bump `PROTOCOL_VERSION`.
2. **N1 (native crypto host):** Build the shared Rust+SQLite core crate directly over `matrix-sdk-crypto` + `matrix-sdk-sqlite` (**0 upstream lines** for N1; S3.8 shares it via `matrix-sdk-crypto-ffi`'s 10-line accessor). Persist `CryptoDriver`'s `DriverStorage` durably (e.g., a sealed key-value table in SQLite or Postgres) alongside `SqliteCryptoStore`, never `memoryStorageFactory()`.
3. **G1 (gateway runtime):**
   - Interim development and Node integration tests can run cleanly on `WasmCrypto` (`storeName: null`, ~14 MB RSS overhead, ~21 ms N=1 / ~902 ms N=100 first share+encrypt). Do not deploy R2 or R3 to production.
   - Call `port.bootstrapCrossSigning()` once headlessly on principal setup; on store loss, do not attempt headless identity replacement (Synapse requires UIA).
   - Call `port.discardRoomKey(roomId)` after idle periods and after human identity acknowledgements (§C.6).
4. **F1 (client classifier / trust):** Confirm `trust: "unverified"` (with `shieldStrict.code === "UnverifiedIdentity"`) is treated as the normal pinned-and-signed agent state, while `"identity-changed"`, `"unsigned-device"`, `"unknown-device"`, and `"insecure-source"` map to `agent-refused`.
