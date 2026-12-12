# chat-crypto

The chat client's crypto interface, `CryptoPort`, and the driver that keeps
every caller rule of the hybrid build (`packages/matrix-crypto/`) behind it.
The client (S5) codes against the port, never against the binding; the
browser runs it in a dedicated worker over the worker protocol; a native
app (S7) can implement the same port.

Unaudited, like the build under it: not for real conversations yet.

| Entry point | What it holds |
|---|---|
| `chat-crypto` | `CryptoPort` and its types, `CryptoDriver` (the rules), `CryptoCore` (what a driver drives), driver storage (memory, IndexedDB), `forbidTestDoubles()` |
| `chat-crypto/wasm` | `WasmCrypto`: the driver over the WebAssembly binding, which the caller hands in. The only code that touches the binding |
| `chat-crypto/worker-protocol` | `serveCryptoPort` (the worker's side) and `CryptoWorkerClient` (the page's side) |
| `chat-crypto/testing` | `FakeCrypto`, a test double with no encryption (below) |

## The port

Everything that crosses `CryptoPort` is plain data: strings, numbers,
booleans, plain objects and arrays. So the same interface can be carried
over a message channel, or over a native bridge as JSON. Every method is
async and resolves to a `Result`: `{ ok: true, value }` or
`{ ok: false, error }`, where `error.code` is one of the `CryptoError` codes.
No method rejects or throws. Messages in an error are for logs, never for
people.

| Group | Methods |
|---|---|
| Lifecycle and health | `open`, `close`, `health`, `recreate` |
| The sync pump's crypto half | `receiveSync`, `flushRequests` |
| Rooms | `setRoomEncryption`, `roomSupport`, `prepareRoom`, `encryptRoomEvent`, `decryptRoomEvent` |
| Devices and identities | `userDevices`, `identityState`, `acknowledgeIdentityChange`, `withdrawVerification` |
| Cross-signing | `crossSigningStatus`, `bootstrapCrossSigning` |
| Emoji verification | `startVerification`, `acceptVerification`, `startSas`, `acceptSas`, `confirmSas`, `rejectSas`, `cancelVerification`, `verification`, `verifications` |
| Prekeys | `prekeyHealth`, `retireAfterRestore` |
| Events | `takeEvents` (pull; the client calls it after each sync or operation) |

The declarations, with a comment on each type, are in `src/port.ts`.

**Requests.** The port never talks to the network. Every request the
machine makes (key upload, query and claim, to-device, signatures, the
identity's signing keys) goes to a `CryptoTransport` the client supplies,
whose `send(request)` answers `{ ok: true, body }` with the server's JSON
answer, or `{ ok: false, retryable, message }`. The real transport (auth,
rate limits, the Matrix endpoints) is S5's.

**A sync.** The client gives `receiveSync` each sync's to-device events,
changed and left users, one-time key counts and unused fallback key types,
with its `since` and `nextBatch`. Only once the crypto processing is stored
does the result carry `nextBatch`: the client stores that position then,
never before. A failed sync answers `sync-failed`, and the next call must be
the same sync again (`sync-out-of-order` otherwise, naming the `since` it
waits for). The result carries the to-device events for the client (each
once, with a stable `id`), the room keys that arrived, how many events
could not be decrypted, what the request loop sent, and a `followUpError`
for anything after the store write that failed (it never withholds the
position).

**Held messages.** A to-device message from a sender whose keys this device
has not fetched yet is held by the machine (up to 60 seconds) while the
sync's key query goes out, and released by a later sync. So the first room
key from a new contact arrives one sync later than its message. The client
just keeps syncing.

**Trust.** Each decryption reports `trust`: `verified`, `unverified`,
`identity-changed`, `unsigned-device`, `unknown-device` or
`insecure-source`, with upstream's two shields beside it. Anything the
binding adds later reads as `insecure-source`, the least trusted. Trust is
fixed per room key when that key is first used: a key first used before a
verification still reads `unverified` after it, and one first used after
reads `verified` (`packages/matrix-crypto/README.md`, "Reading a decrypted
event"). The client must read `trust` before rendering.

**Identity changes.** Another user's identity is pinned at first sight. A
change blocks sending to them: `encryptRoomEvent` and `prepareRoom` answer
`identity-needs-acknowledgement` with the users, and an `identity-changed`
event says so after the sync that learned it. `acknowledgeIdentityChange`
pins the new identity, or, for one that was verified, withdraws the
verification (a pin alone does not lift that), and sending resumes. It
answers `syncWithinMs` (60 s): room keys from them held meanwhile are taken
by a sync within that time.

**Verification.** `startVerification(ourUserId, null)` asks all our other
devices (a new device asking to be verified); with a device id, one device
of ours or another user's. The flow then moves through `requested` /
`incoming`, `ready`, `sas-started` / `sas-incoming`, `emoji`, `confirmed`,
`done` or `cancelled`, each step refused outside its phase
(`verification-step-refused`). Each change is a `verification` event. Once
our own identity's verification is done, the driver asks the other device
for the identity's keys, and `crossSigningStatus` moves to `ready`. The
machine forgets a finished flow at its next sync; the driver keeps its last
state, so a flow that finished stays `done` (or `cancelled`), and one that
vanished unfinished reads as `cancelled`.

**First login.** `bootstrapCrossSigning` asks the server what identity
exists first. With none, it uploads the device keys, then the new identity,
then this device's signature. With one this device holds no keys of, it
answers `identity-exists`: verify this device from another one instead.

## The rules, where they are kept, and the tests that fail without them

Every rule is a named method of `CryptoDriver` (`src/driver.ts`), or of
`WasmCore` for the binding's side. Each has a test that runs a control (a
subclass with that method's rule taken out, or the limit set to the unsafe
value) and requires the same check to fail; the report prints what the
control broke.

| Rule | Kept in | Test (control) |
|---|---|---|
| One sync at a time | `syncGate` | `test/rules.test.ts` "one sync at a time" (no gate) |
| The position released only after the crypto processing; a failed sync fed again before any newer one | `syncFailed`, `syncGate` | "the sync position is released only after…" (position released after a failure; failed sync not remembered); integration "a sync whose crypto processing failed is fed again" |
| One key upload in flight | `mayStartUpload`, `sendAndMark` | "one key upload in flight" (uploads always allowed) |
| A failed request retried once, not once per source | `drainList`, `sendAndMark` | "a failed request is retried once…" (retry queue and the machine's requests not merged by id) |
| The second claim of a pair in the same drain | `flushNow` passes | "the second claim of a pair goes in the same drain" (one pass per drain) |
| Members tracked and their key queries answered before any claim; a failed query stops the share | `queryMembers` | "members' key queries are sent and answered before any claim…" (no wait) |
| Claims until `getMissingSessions` returns nothing | `claimLoop`, `serveClaims` | "claims until getMissingSessions returns nothing" (one claim only) |
| Never encrypt after a share that did not go out | `sendRequired` | "never encrypts after a share that did not go out" (share failures ignored) |
| Prepare again once after `room-key-not-shared`, and only once | `encryptRoomEvent`, `retryAfterNotShared` | "prepares again once…" (no second preparation) |
| The checked encrypt and decrypt only | `WasmCore` | `test/architecture.test.ts` (scanner control sample) |
| Room settings written once | `settingsDecision` | "room settings are written once" (written every time) |
| Another algorithm's room unsupported for good (stored) | `markUnsupported` | "a room under another algorithm is unsupported for good" (room not marked) |
| A sender mismatch retried once after the sender's devices are fetched | `decryptOnce` | "a sender mismatch is tried again once…" (no retry); integration "a spoofed sender is refused" |
| Trust mapped explicitly, unknown as least trusted | `senderTrust` in `src/wasm/core.ts` | `test/wasm-core.test.ts` "trust is mapped explicitly…" (a pass-through mapping) |
| Replays caught by a stored per-room map, bounded, failing closed | `replayCheck`, `ReplayGuard` | "a replayed ciphertext…, across restarts" (no record); "the replay records are bounded and fail closed" (default bounds for the sample); Chrome: a replay recorded before a reload caught after it |
| Each to-device event handed out once, across restarts | `dedupeToDevice`, `ToDeviceDedupe` | "a kept to-device event is handed to the client once…" (no dedupe) |
| Prekey health read after every sync, problems surfaced, retirement only when health asks or after a named restore | `checkHealth`, `retirementAllowed` | "retirement only when health asks…" (always allowed; health not read) |
| An identity change reported as a typed result naming the users | `shareFailure` | "a share stopped by an identity change…" (not typed); integration "identity changes" |
| A verification request from a device not known yet fed again once its keys are fetched | `refeedVerificationRequests` | integration "a request from a device not known yet arrives…" (a driver without it never sees the request) |
| A stopped module is dead: every call answers `module-stopped` without reaching it, until `recreate()` | `run`, `markDead` | "a stopped module is dead…" (not marked dead) |
| A call that does not settle stops the module; a stop anywhere stops every machine of that module instance | `guard`, `stopModule` in `src/wasm/core.ts` | `test/wasm-core.test.ts` "a call that does not settle…" and its control (no timeout: the call never comes back) |
| Arguments checked before anything crosses | `src/validate.ts`, `checkSync` | "arguments are checked before anything reaches the core"; `wasm-core.test.ts` "arguments are checked before they cross" |
| One machine per store in a realm | `open` | "one machine per store in a realm" |

## A stopped module and `recreate()`

The binding marks its module stopped after a trap (a panic); a call that
does not settle within its timeout (60 s, 120 s for a sync) is treated the
same way. From then on, every call on every machine of that module instance
answers `module-stopped` at once, the calls pending are answered too, and
nothing calls into the module again, not even to close it: a trap can leave
locks held. `health()` reports it, and a `module-stopped` event is queued.

A WebAssembly module cannot be unloaded from its realm. So `WasmCrypto`
answers `recreate()` with `module-stopped` and `restartRealm: true`, and the
worker protocol's client then terminates the worker, starts a new one and
opens the same store with the parameters of the last successful `open`.
The new machine continues from the store: the same identity, its sessions,
room keys and the driver's records. The Chrome test does exactly this
(IndexedDB, a passphrase, a real trap). In Node the store is in memory, so
a new worker starts afresh there. A driver whose core can be opened again in
the same realm (`recreateAfterStop: true`, as `FakeCrypto`) reopens in
place.

## What the driver stores

Beside the machine's own store, under the same name (IndexedDB database
`<storeName>::chat-crypto-driver`, object store `kv`; memory for a store in
memory; a native app supplies a `DriverStorage`):

- `replay:m:<room>\u0001<session>`, `replay:b:<…>\u0001<bucket>` and
  `replay:r:<…>`: the replay records (below);
- `dedupe:window`: the ids of the last 2,048 to-device events handed out;
- `room:unsupported:<room>`: rooms whose encryption named another
  algorithm.

**The replay records.** The crypto crate has no replay check for room
messages: the same ciphertext under another event id decrypts again. So
each decryption's `(session id, message index)` is recorded with the event
id that first carried it, before the plaintext is handed out. The same event
again is fine; another event id is a `replay` verdict (and a
`replay-detected` event). Bounds: at most 10,000 indices per session, at
most 2,000 sessions with records; past either, the session (or the least
recently used tenth) is retired. A retired session keeps only a marker, and
its events read `undecryptable` / `replay-window-passed`: eviction fails
closed, because the inbound session itself is never deleted and an old
ciphertext would decrypt again. Records are written in buckets of 256
indices, so one decryption writes one bucket and a small meta record. A
failed write fails the decryption.

## What the port does not offer, and why

Each of these but the last is refused by the build itself
(`packages/matrix-crypto/README.md`, "What a feature-on build refuses"), so
a port method for it could only ever fail or, worse, look as if it worked:

| Absent | Why |
|---|---|
| Key backup (server-side) | Backups stay disabled and no backup key is kept: a backup would be a copy of every room key outside the hybrid sessions |
| Room key export and import, secrets bundles | Imports import nothing and exports are empty, for the same reason: keys in a file, outside the protocol |
| History sharing (room key bundles) | A bundle carries no room keys: a late joiner gets nothing from before, by design |
| Forwarded room keys and key requests | A forwarded key does not record how it travelled, so it cannot be held to the trust rule; refused |
| Dehydrated devices | Creating, rehydrating and uploading one fail in the build |
| QR login | It hands the new device a bundle of secrets in one go, which the build refuses; emoji verification is the way in |
| libolm migration | No libolm data exists to migrate: the client has never used libolm, and the migration would bring in keys from outside the protocol |

The binding's own list of what it must not expose is enforced in this
package by `test/architecture.test.ts`; `src/wasm/binding.ts` declares only
what is used.

## The worker protocol

The crypto runs in a dedicated worker; the page holds a
`CryptoWorkerClient`, which implements `CryptoPort`. Messages are plain
structured-cloneable objects, each with `v: 1`:

| Direction | Message |
|---|---|
| client → crypto | `{ v, t: "call", id, method, args }`: a port method by name, with its arguments |
| client → crypto | `{ v, t: "transport-result", id, response }`: the answer to a `transport` message (a `TransportResponse`) |
| crypto → client | `{ v, t: "ready" }`: once, when the side listens. The client sends no call before it: a worker drops messages that arrive before its module has loaded |
| crypto → client | `{ v, t: "result", id, result }`: the method's `Result` |
| crypto → client | `{ v, t: "transport", id, request }`: an `OutgoingRequest` for the client to send |

An unknown method or malformed arguments answer `invalid-argument`. A
call with no answer within `callTimeoutMs` (default 180 s) counts as a
stopped crypto side: `module-stopped` with `restartRealm: true`, and the
worker is terminated. A `transport` message with no answer within 120 s is
a retryable transport failure.

```js
// worker.js
import * as binding from "<the built binding>";
import { WasmCrypto } from "chat-crypto/wasm";
import { serveCryptoPort } from "chat-crypto/worker-protocol";
await binding.initAsync();
serveCryptoPort(self, (transport) => new WasmCrypto({ binding, transport }));

// page
import { CryptoWorkerClient } from "chat-crypto/worker-protocol";
const crypto = new CryptoWorkerClient({
    spawn: () => {
        const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
        return { endpoint: worker, terminate: () => worker.terminate() };
    },
    transport: { send: (request) => sendToHomeserver(request) },
});
```

A native app can speak the same messages over its bridge (JSON carries
them), or implement `CryptoCore` over its own binding and reuse the driver.

## How S5 and S7 use it

- **S5 (the web client)**: runs `WasmCrypto` in a worker as above, with the
  binding S3.7f checks in, and its own transport over the Matrix API. On
  each sync: `receiveSync`, then store `nextBatch`, then `takeEvents`. Feed
  every `m.room.encryption` state event to `setRoomEncryption`. To send:
  `encryptRoomEvent` with the room's joined members, then send the
  `m.room.encrypted` content it returns. To show a message:
  `decryptRoomEvent`, then render by `kind` and `trust`. Call
  `forbidTestDoubles()` at start-up. One tab owns the store (the cross-tab
  lock is S3.7e). It develops against `FakeCrypto` until the build lands.
- **S7 (native)**: implements `CryptoCore` over the native binding and
  reuses `CryptoDriver` (with a `DriverStorage` of its own), or implements
  `CryptoPort` natively and speaks the worker protocol over its bridge. The
  rules table above is the checklist either way.

## `FakeCrypto` (the `testing` entry point)

A deterministic test double for the chat client: the real driver over a
fake core with no cryptography. Its "ciphertext" carries the plaintext in a
field named `chat_crypto_test_double_NOT_ENCRYPTED`, and its keys and
signatures are labelled strings. It speaks a plaintext imitation of the
protocol through the client's own transport and syncs, so fakes talk to
each other through whatever homeserver (or fake of one) the client tests
with, and the contract is the real port's: trust states, replays,
unsupported rooms, identity changes blocking until acknowledged, emoji
verification, a stopped module. `controls` make it fail syncs, stop, report
prekey health or move its clock.

It refuses to construct when `NODE_ENV` is `production` or after
`forbidTestDoubles()` was called, and nothing in the main or `wasm` entry
points imports it (`test/architecture.test.ts`).

## Checks

```bash
npm run verify -- chat-crypto     # from the repository root: verify.sh
npm test                          # Node: rules and controls, WasmCore, the double, the protocol, the real binding
npm run test:chrome               # build, then the test in headless Chrome
```

The tests use the binding's release build in
`../matrix-crypto/target/binding-pkg/release` (or `HYBRID_BINDING_PKG`),
built by `npm run verify -- matrix-crypto`, and the in-memory homeserver
shared with the binding's own tests (`../matrix-crypto/test-support/`). In
CI, `matrix-crypto.yml` runs this package's `verify.sh` after building the
binding. Not gating, like that workflow.

Licence: AGPL-3.0-only.
