# chat-crypto

The chat client's crypto interface, `CryptoPort`, and the driver that keeps
every caller rule of the hybrid build (`packages/matrix-crypto/`) behind it.
The client (S5) codes against the port, never against the binding; the
browser runs it in a dedicated worker over the worker protocol; a native
app (S7) can implement the same port.

Unaudited, like the build under it: not for real conversations yet.

| Entry point | What it holds |
|---|---|
| `chat-crypto` | `CryptoPort` and its types, `CryptoDriver` (the rules), `CryptoCore` (what a driver drives), driver storage (memory, IndexedDB, sealed), `forbidTestDoubles()` |
| `chat-crypto/wasm` | `WasmCrypto`: the driver over the WebAssembly binding, which the caller hands in. The only code that touches the binding |
| `chat-crypto/worker-protocol` | `serveCryptoPort` (the worker's side) and `CryptoWorkerClient` (the page's side) |
| `chat-crypto/testing` | `FakeCrypto`, a test double with no encryption (below) |

**Consuming it.** Import the package by name; its `exports` point at the
emitted `dist/` (`npm run build`: JavaScript and declarations, relative
imports ending in `.js`). Never import `src/`: its relative imports end in
`.ts` (Node runs the sources directly in the tests), which a consumer
without `allowImportingTsExtensions` refuses (TS5097).
`test/consumer/` is a project with the web app's settings (bundler
resolution, ES2017, strict, isolated modules, `skipLibCheck: false`) that
imports all four entry points; `verify.sh` typechecks it against `dist/`.

## The port

Every method is async and resolves to a `Result`: `{ ok: true, value }` or
`{ ok: false, error }`, where `error.code` is one of the `CryptoError`
codes. No method rejects or throws. Messages in an error are for logs,
never for people, and never carry the crypto module's own text: an
unexpected failure is `internal` with a fixed description naming only the
kind of failure (`an unexpected failure (core: failed)`), because a
binding's message could quote what it was given.

**The JSON rule.** Everything that crosses the port survives JSON
unchanged, so a native bridge that carries JSON carries the port:

- strings, finite numbers, booleans, `null`, plain objects and arrays only;
- never `undefined`: a method with nothing to return answers
  `{ ok: true, value: null }`; an output field with no value is `null`,
  never missing; an optional input field may be left out or be `null`, with
  the same meaning;
- binary data (a QR code) crosses as unpadded base64url text, never as a
  `Uint8Array`.

`test/fake-crypto.test.ts` runs the whole contract twice: on the port in
place, and through a channel that carries every message as JSON text and
fails the test on any value JSON would change. `test/integration.test.ts`
does the same with `WasmCrypto` on the real binding: every integration
test, in place and behind `CryptoWorkerClient` over JSON.

| Group | Methods |
|---|---|
| Lifecycle and health | `open`, `close`, `destroy`, `health`, `recreate` |
| The sync pump's crypto half | `receiveSync`, `flushRequests` |
| Rooms | `setRoomEncryption`, `roomSupport`, `prepareRoom`, `encryptRoomEvent`, `decryptRoomEvent` |
| Devices and identities | `userDevices`, `identityState`, `acknowledgeIdentityChange`, `withdrawVerification` |
| Cross-signing | `crossSigningStatus`, `bootstrapCrossSigning`, `resetCrossSigning(RESET_CONFIRMATION)` |
| Verification | `startVerification`, `acceptVerification`, emoji: `startSas`, `acceptSas`, `confirmSas`, `rejectSas`; QR: `showQrCode`, `scanQrCode`, `confirmQrScanned`; `cancelVerification`, `verification`, `verifications` |
| Prekeys | `prekeyHealth`, `retireAfterRestore` |
| Events | `takeEvents` (pull; the client calls it after each sync or operation) |

The declarations, with a comment on each type, are in `src/port.ts`.

**Requests.** The port never talks to the network. Every request the
machine makes (key upload, query and claim, to-device, signatures, the
identity's signing keys) goes to a `CryptoTransport` the client supplies,
whose `send(request, { signal })` answers `{ ok: true, body }` with the
server's JSON answer, or `{ ok: false, retryable, message }`. Only a JSON
object counts as an answer; any other body is a failure and never reaches
the machine. Every `send` must settle: the one-key-upload gate stays closed
until it does. `signal` is aborted when the driver gives up on the request
(the worker protocol's transport deadline): stop the HTTP request, then
answer. The real transport (auth, rate limits, the Matrix endpoints) is
S5's.

**Identity reset.** A `signing-keys-upload` request carries
`interactiveAuth`: `null` for a first identity (send it as is: a homeserver
lets a first upload through), `"identity-reset"` when it replaces one. For
that one the transport runs the homeserver's interactive auth
(`docs/matrix-identity.md`, "Identity reset"):

1. send the upload; the homeserver answers 401 with a `session`;
2. `POST /matrix/identity-reset { session }` (the app's own endpoint, which
   approves the session after the person re-authenticated);
3. send the upload again with `auth: { session }` added to the body;
4. `POST /matrix/identity-reset/finish { session }`;

and answers `{ ok: true, body }` only once step 3 is accepted (a failure at
any step is `{ ok: false, … }`, and `resetCrossSigning` answers
`transport-failed`). `test/probes.test.ts` runs exactly this against the
test homeserver in its enforcing mode (`requireAuthForReset`): the
sequence, a backend that refuses, a wrong session (401 again), and the
backend's limit of three resets per user.

The caller passes `RESET_CONFIRMATION` (the literal `"reset-identity"`),
once the person confirmed: a reset changes the identity every contact
sees, and the backend allows three a day. Anything else is
`invalid-argument`, and no keys are made.

**A reset that does not finish.** The new identity is made, and stored by
the machine, before its upload goes out. The driver keeps the upload
(sealed, in its storage) from before it is sent until the server accepted
it. If it fails, or the process stops on the way:

- `crossSigningStatus` reads `reset-pending` (not `needs-bootstrap`), and
  `bootstrapCrossSigning` answers `identity-reset-pending`, so a UI
  following the status cannot loop into new keys;
- the one recovery: `resetCrossSigning(RESET_CONFIRMATION)` again. It
  sends the same identity (no new keys are made), after a reload too (the
  Chrome test reloads between the two). Each attempt runs the transport's
  interactive auth again, and so costs one of the backend's three resets a
  day: after a refusal for that reason, the person waits;
- the one window left: a stop between the machine storing the new
  identity and the driver storing its upload (no `await` of the network
  in between). Then the status reads `needs-bootstrap` with
  `ownIdentityVerified: true`, and `resetCrossSigning` makes another
  identity (and costs another reset).

### Identities and verification

**Identity changes.** Another user's identity is pinned at first sight. A
change blocks sending to them: `encryptRoomEvent` and `prepareRoom` answer
`identity-needs-acknowledgement` with the users, and an `identity-changed`
event says so after the sync that learned it. The `changed` state carries
the new master key and `previousMasterKey`, the one last accepted on this
device (the driver stores it), so the client can show both.
`acknowledgeIdentityChange` pins the new identity, or, for one that was
verified, withdraws the verification (a pin alone does not lift that), and
sending resumes.

**Verification.** `startVerification(ourUserId, null)` asks all our other
devices (a new device asking to be verified); with a device id, one device
of ours or another user's. Both emoji comparison and QR codes are offered.
The flow moves through `requested` / `incoming`, `ready`, then either
emoji (`sas-started` / `sas-incoming`, `emoji`, `confirmed`) or QR (the
device that shows: `showQrCode` → `qr-shown` with `qrCode`, the code's
bytes as base64url to render; the device that scans: `scanQrCode(flowId,
bytes)` → `qr-reciprocated`; the shower then sees `qr-scanned-by-other`
and confirms with `confirmQrScanned` once the person saw the scan), then
`done` or `cancelled`. Each step is refused outside its phase
(`verification-step-refused`). A cancelled flow's `cancelReason` is the
protocol's cancel code. Once our own identity's verification is done, the
driver asks the other device for the identity's keys, and
`crossSigningStatus` moves to `ready`.

**First login, and a reset.** `bootstrapCrossSigning` asks the server what
identity exists first. With none, it uploads the device keys, then the new
identity, then this device's signature. With one this device holds no keys
of, it answers `identity-exists`: verify this device from another one
instead, or, when no other device is left, `resetCrossSigning`, which makes
a new identity here (its upload asks for interactive auth, above). Every
contact then sees the identity changed and must acknowledge it.

### Two processes on one store: decrypt-only

`open({ …, mode: "decrypt-only" })` is for a second process on the same
store, such as a notification extension. It:

- sends nothing (no request reaches the transport, whatever asks: the
  request loop itself refuses, behind the methods' own refusal);
- writes nothing to the driver's storage;
- writes one value to the crypto store, at open: constructing the machine
  rewrites the marker `x-hybrid-olm.prekeys` (the value `[1]`) in the
  crypto store's `core` object store, in one readwrite transaction. The
  patch series' `OlmMachine::with_store` writes it unconditionally (sdk
  patches 0015 and 0016); the binding offers no machine without it, so the
  driver cannot avoid it. It rewrites the same value, outside the prekeys'
  generation check (that guards the account's prekeys, not this marker).
  `test/chrome/page.mjs` instruments IndexedDB in the decrypt-only worker
  and pins exactly this one write and no other. A fix inside the series is
  about 3 lines (write the marker only when it is missing, a read
  `with_store` already makes);
- refuses `receiveSync`, `flushRequests`, every room, identity,
  cross-signing and verification call that would send or write, and
  `destroy`, with `read-only`;
- decrypts with the keys already in the store, and reads the replay
  records without writing them: an event nobody recorded yet reads
  `replayCheck: "not-recorded"`; the main process records it when it
  reads it. So a notification can show a replayed message (a copy the
  main process would have caught): show notifications as hints, and the
  conversation from the main process;
- refuses a store the main process never opened (`store-unavailable`).

Because of that one write, a decrypt-only process must hold the same
store lease as the owner for the duration of its open (the cross-tab and
cross-process lease is S3.7e's in the browser, S7's natively): never open
it while another process is constructing a machine on the store.

The `DriverStorage` contract for two processes: a `write` applies all its
entries or none; a `get` after a resolved `write` sees it, in any process
on that storage; only the main process writes. The crypto store itself is
upstream's: a decrypt-only machine reads the sessions the main one wrote
before it opened (keys that arrive later need a reopen).

## The replay records

The crypto crate has no replay check for room messages at this pin: the
same ciphertext under another event id decrypts again. So each
decryption's `(room, session id, message index)` is recorded, before the
plaintext is handed out, with a keyed digest of the event id that first
carried it and that event's `origin_server_ts`.

- **Structure.** Records are grouped in buckets of 256 indices per
  session, one storage entry each (`replay:<room>␁<session>␁<bucket>`). An
  entry is `<index>:<digest>:<seconds>`: about 20 bytes, so a session's
  records grow with the messages received in it and a full session (10,000
  messages) is 40 entries of about 5 KB. Sealed (below), add about a third
  plus about 70 bytes per bucket.
- **No global bound, no eviction.** Nothing one sender does can push out
  another's records. Growth is proportional to messages decrypted: about
  26 bytes each once sealed, so a million messages over years is about
  26 MB. A sender rotating its session at every message costs about 98
  bytes per message (one bucket each): about 85 MB a day for one such
  sender at 10 messages a second. Nothing prunes them (below); a valve is
  the owner's decision (the caller's duties).
- **Bounded per session by construction.** An honest sender rotates its
  session after at most 10,000 messages (upstream clamps the rotation to
  10,000; this driver clamps the rotation it shares with to 10,000 too,
  `shareSettings`, even for a room set above that). So indices 0 to 9,999
  are recorded, nothing past them. An index at or past 10,000 (only a
  sender ignoring the limit gets there) is not recorded: it decrypts with
  `replayCheck: "unverifiable"`, which the client shows with a caution. It
  never hides a message, and only that sender's own messages can get it.
- **"The same event again" first.** An event accepted under a
  `(session, index)` reads `same` for as long as the records exist: a
  re-render, a reload or a re-sync never turns it into a replay.
- **The digest** is an HMAC of the event id under a key derived from the
  store passphrase, cut to 48 bits: a server cannot grind an event id to
  match a recorded one without the key.
- **Pruning.** None, except `destroy()`, which deletes everything. Records
  for a room left or forgotten stay until then (pruning them per room
  needs an index of the room's buckets; not built yet).
- **A failed write** answers `storage-failed`, and nothing is handed out;
  the same event decrypts once storage works.
- **The first-seen edge.** When the client pages back and meets a copy the
  server injected before the genuine event, the copy is recorded first,
  and the genuine one reads `replay` with `earlierThanFirstSeen` when its
  `origin_server_ts` is earlier. The residual: the server sets
  `origin_server_ts` on both, so it can make its copy look earlier. The
  plaintext is the same either way (it is the same ciphertext); what the
  server can choose is where in the timeline the message shows and which
  event id carries it.

## What the driver stores, and how

Beside the machine's own store, under the same name (IndexedDB database
`<storeName>::chat-crypto-driver`, object store `kv`; memory for a store in
memory; a native app supplies a `DriverStorage`): the replay records, the
sync position with the last sync's result, the to-device dedupe window,
the master keys last accepted for other users, rooms whose encryption
named another algorithm, and a marker that the main process opened the
store.

With a store passphrase, all of it is sealed before it reaches storage
(`SealedDriverStorage`): each name is an HMAC of the real one, each value
is AES-GCM encrypted with the hashed name as associated data, under keys
derived by HKDF from the passphrase (Web Crypto, no dependency). HKDF, not
a slow password hash, because the passphrase must be a random secret
(below). Another passphrase finds nothing. A store in memory uses random
keys of that instance.

Opening is bounded: an open that hangs answers `store-unavailable` after
20 s (the crypto store) or 10 s (the driver's database), and the module
keeps running.

**Two tabs and `destroy()`.** Deleting a store from another tab (its
`destroy()`), or the browser clearing the site's data, does not wait on
the tab that has it open, and does not leave that tab running on nothing.
The open tab gives way at once: the crypto store's connections close
(upstream's store closes on a version change) and so do the driver's,
which mark the store deleted. From then on every call of the open port
answers `store-deleted`, each time, with no retry and no new worker; the
machine is let go. `close()` is the way out; after it a store may be
opened again, as a new device. The Chrome test deletes Bob's store from a
second worker while his port has it open: the delete takes about 25 ms,
and his port answers `store-deleted` to every call, twice over.

`destroy(storeName)` closes the store if it is open and deletes its
databases: the crypto store's two (`<storeName>::matrix-sdk-crypto` and
`…-meta`) and the driver's. It is idempotent, and works after the module
stopped: it never calls into a stopped module, and the worker client first
replaces a stopped worker (which still holds the databases open). A delete
that does not finish within 10 s (an old connection elsewhere that does
not give way) answers `store-unavailable`; IndexedDB keeps the delete
queued, and `destroy()` again finishes it.

## Timeouts

- **The binding's calls** (`WasmCoreOptions`): 60 s for a call, 300 s for
  a sync's processing, 20 s for opening the store. A call past its guard is
  treated as a hung module (it stops), so the guards sit far above the
  slowest healthy call. Measured on the release binding
  (`test/measure/timeouts.ts`, Node 22 on an Apple M1; about 30% varies
  between runs):

  | Case | In all | Longest single binding call |
  |---|---|---|
  | A first share to 200 members (queries, claims, the share) | 0.96 s | 0.45 s |
  | A first share to 1,000 members | 9.0 s | 3.4 s |
  | A sync with 500 encrypted to-device events | 0.38 s | 0.33 s |
  | … 1,000 events | 3.6 s | 3.3 s |
  | … 2,500 events | 16.9 s | 16.5 s |
  | … 4,000 events | 13.0 s | 12.2 s |

  A sync's processing grows faster than its events. A sync past about
  4,700 encrypted to-device events (16 MiB) is refused before it reaches
  the module, so 4,000 is near the largest a module ever sees; 300 s
  leaves room for a phone several times slower than the laptop. A server's
  answer to one request may be up to 64 MiB (`MAX_RESPONSE`): a key claim
  answer is about 1.9 KB per device, so a share to 1,000 members takes a
  ~2 MB answer.
- **The page's call timeout** (`CryptoWorkerClient`, default 360 s, above
  the sync guard so the crypto side's own guard decides first) counts
  only the crypto side's own time: it is paused while any of the side's
  transport requests is with the client, and starts again in full when the
  last is answered. A slow network never stops a healthy worker; a worker
  that stops answering between requests still does.
- **The transport deadline** (`serveCryptoPort`, default 120 s): past it,
  the crypto side asks the client to abort the request (the `signal`) and
  still waits for its answer, so the one-key-upload gate stays closed until
  the network has let go of the request.

## A stopped module and `recreate()`

The binding marks its module stopped after a trap (a panic); a call that
does not settle within its guard is treated the same way. From then on,
every call on every machine of that module instance answers
`module-stopped` at once, the calls pending are answered too, and nothing
calls into the module again, not even to close it: a trap can leave locks
held. `health()` reports it, and a `module-stopped` event is queued. A
stop's reason names the call and the error's class, never the module's
text.

A WebAssembly module cannot be unloaded from its realm. So `WasmCrypto`
answers `recreate()` with `module-stopped` and `restartRealm: true`, and the
worker protocol's client then terminates the worker, starts a new one and
opens the same store with the parameters of the last successful `open`.
The new machine continues from the store. The Chrome test does exactly
this (IndexedDB, a passphrase, a real trap). A driver whose core can be
opened again in the same realm (`recreateAfterStop: true`, as `FakeCrypto`)
reopens in place.

## The rules, where they are kept, and the tests that fail without them

Every rule is a named method of `CryptoDriver` (`src/driver.ts`), or of
`WasmCore` or the worker protocol. Each has a test that runs a control (a
subclass with that method's rule taken out, or the limit set to the unsafe
value) and requires the same check to fail; the report prints what the
control broke.

| Rule | Kept in | Test (control) |
|---|---|---|
| One sync at a time | `syncSingleFlight` | `test/rules.test.ts` "one sync at a time" (no gate) |
| Syncs in order: an older or skipped sync refused | `syncGate` | "syncs in order…" (stored position ignored); probes P3 |
| The position released only after the crypto processing; a failed sync fed again first | `syncFailed`, `syncGate` | "the sync position is released only after…" (released after a failure; failure not remembered) |
| A sync fed again after its answer was lost gets the same events | `storedResult`, `releaseSync` | "a sync fed again after its answer was lost…" (no stored result); "a failed write of the sync's result…" |
| A sync is fed in slices, lists and counts on the last | `sliceToDevice`, `feedSlice` | "a sync is fed to the machine in slices…" (one call); probes P11 |
| A stop between slices resumes, nothing lost or handed out twice | `keepProgress`, `syncProgress` | "a worker killed between slices…" (progress not kept) |
| An oversized or malformed event dropped and counted | `checkSync` | "a to-device event too large or not an event…" |
| A slice that keeps failing fed event by event | `feedSlice` (isolation) | "a slice the machine keeps refusing…" (never isolated) |
| A sync that fails even then is `sync-unprocessable` | `syncFailed` | "a sync that fails even event by event…" (the same code for both) |
| An initial sync always accepted | `syncGate` | "an initial sync is always accepted…" (a failed sync blocks it) |
| A sync matched by its contents, not only its position | `syncDigest` | "a sync at the same position with other contents…" (matched by position only) |
| One key upload in flight, at the network too | `mayStartUpload`, `sendAndMark`; the protocol's transport deadline | "one key upload in flight" (uploads always allowed); `protocol.test.ts` "past the transport deadline…"; `channel.test.ts` P8 |
| A failed request retried once, not once per source | `drainList`, `sendAndMark` | "a failed request is retried once…" (not merged by id) |
| Only a JSON object is an answer | `isAnswer` | "a response body that is not a JSON object…" (any body accepted) |
| The second claim of a pair in the same drain | `flushNow` passes | "the second claim of a pair…" (one pass per drain) |
| Members' key queries answered before any claim | `queryMembers` | "members' key queries are sent and answered…" (no wait) |
| Claims until `getMissingSessions` returns nothing | `claimLoop`, `serveClaims` | "claims until getMissingSessions returns nothing" (one claim only) |
| One share at a time per room | `inRoom` | "one share at a time per room" (no room queue); probes P4 |
| Never encrypt after a share that did not go out | `sendRequired` | "never encrypts after a share that did not go out" (failures ignored) |
| Prepare again once after `room-key-not-shared` | `retryAfterNotShared` | "prepares again once…" (no second preparation) |
| A share's rotation within the replay records' bound | `shareSettings` | "a share's rotation stays within…" (passed as it is) |
| The checked encrypt and decrypt only | `WasmCore` | `test/architecture.test.ts` (scanner control) |
| Room settings written once | `settingsDecision` | "room settings are written once" (written every time) |
| Another algorithm's room unsupported for good | `markUnsupported` | "a room under another algorithm…" (not marked) |
| A sender mismatch retried once after a fetch | `decryptOnce` | "a sender mismatch is tried again once…" (no retry) |
| Trust mapped explicitly; unknown least trusted, unknown shield red | `senderTrust`, `shield` | `wasm-core.test.ts` "trust is mapped explicitly…" (pass-through); "shields…" |
| Replays caught across restarts | `replayCheck`, `ReplayGuard` | "a replayed ciphertext…" (no record); probes P2, P6 |
| `unverifiable` honoured, never shown as recorded | `replayCheck` | "an index past the records' bound…" (verdict not honoured) |
| A failed record write hands out nothing | `replayCheck` | "a failed replay-record write…" (failure swallowed); probes P9 |
| Each decrypted to-device event handed out once | `dedupeToDevice` | "a kept to-device event is handed to the client once…" (no dedupe) |
| Decrypt-only sends nothing and writes nothing to the driver's storage | `writable`, `sendAndMark` | "decrypt-only sends nothing and writes nothing…" (mode not enforced); "decrypt-only: the transport is shut behind the methods too…" (`sendAndMark`'s guard removed); Chrome pins its one crypto-store write |
| A key upload of our own waits for one in flight | `sendUploadWaiting` | "an operation's own key upload waits…" (no wait) |
| The replay digest keyed by the passphrase | `ReplayGuard`, `driverKeys` | "the replay records' event-id digest is keyed…" |
| A reset only with the confirmation literal | `resetCrossSigning` | "an identity reset makes a new identity…" (each wrong value refused, no keys made) |
| A reset that did not finish is resumed, never restarted | `pendingReset`, `setUpIdentity` | "a reset whose upload failed is finished with the same keys…" (not stored); Chrome reload |
| A store deleted under the port: `store-deleted`, every call | `storeDeleted` | "a store deleted under the instance…" (not latched); Chrome |
| Prekey health read after every sync; retirement only when asked | `checkHealth`, `retirementAllowed` | "retirement only when health asks…" (always allowed; not read) |
| An identity change a typed result naming the users | `shareFailure` | "a share stopped by an identity change…" (not typed) |
| A verification request from an unknown device fed again | `refeedVerificationRequests` | integration "a request from a device not known yet…" (never arrives) |
| A stopped module is dead until `recreate()` | `run`, `markDead` | "a stopped module is dead…" (not marked dead) |
| A hung call stops the module at its deadline | `guard` in `src/wasm/core.ts` | `wasm-core.test.ts` "a hung call is stopped at its deadline" on a test clock (a deadline that never comes); a sync at the sync deadline, not the call's |
| Network time does not count against a call | `CryptoWorkerClient.pauseTimers` | `protocol.test.ts` "network time does not count…" (timers run on); `channel.test.ts` P7 |
| Arguments checked before anything crosses | `src/validate.ts`, `checkSync` | "arguments are checked…"; probes "odd arguments through every method" |
| One machine per store in a realm | `open` | "one machine per store in a realm" |

## What the port does not offer, and why

Deliberately absent: each is refused by the build itself
(`packages/matrix-crypto/README.md`, "What a feature-on build refuses"), so
a port method for it could only ever fail or, worse, look as if it worked:

| Absent | Why |
|---|---|
| Encrypted media (attachments) | Not in this package yet: attachment encryption is outside the hybrid sessions and needs its own design |
| Key backup (server-side), export and import, secrets bundles | No room key leaves the hybrid sessions: a backup or a file would be a copy outside them |
| History sharing (room key bundles) | A late joiner gets nothing from before, by design |
| Forwarded room keys and key requests | A forwarded key does not record how it travelled, so it cannot be held to the trust rule |
| Dehydrated devices | Refused by the build |
| QR login | It hands the new device a bundle of secrets in one go, which the build refuses. QR verification is offered |
| libolm migration | No libolm data exists to migrate, and it would bring in keys from outside the protocol |

The binding's own list of what it must not expose is enforced here by
`test/architecture.test.ts`: `src/wasm/binding.ts` declares exactly the
members the test lists, and `src/wasm/` has no way around those
declarations (`any`, casts through `unknown`, computed members, eval).

## The caller's duties

- **Keep syncing.** Held first messages are released only by a later sync,
  and the machine's requests go out after each one.
- **Trust is fixed at first use** of each room key: show `trust` as it is
  reported, never upgrade an old message after a verification.
- **One owner per store.** One tab (or process) opens a store in full
  mode; the cross-tab lock is S3.7e. A second process opens it
  decrypt-only, holding the same lease while it opens (its machine
  rewrites one marker, above).
- **`store-deleted`** means the store is gone: close the port, and sign
  in again as a new device. **`sync-unprocessable`** means start over
  with an initial sync.
- **The passphrase** is a per-device random secret (32 random bytes,
  encoded), made when the device first opens its store, kept on this
  device only (the browser's storage for it, the platform keychain) and
  never sent anywhere. It is not the account password. Losing it loses the
  device: its store cannot be read, and the device must be replaced by a
  new one (verified from another device, or an identity reset).
- **A unique field in every to-device event** the client sends (a request
  or transaction id), so two distinct events are never merged (above).
- **`destroy()` at sign-out**, and when the browser's data for the store
  was found lost.
- Call `forbidTestDoubles()` at start-up, in every realm (page and
  workers): the switch is per realm. A production bundle also refuses
  through `process.env.NODE_ENV`, which bundlers inline.
- **Storage full fails closed.** When the browser (or the device) refuses
  the driver's writes, a sync answers `storage-failed` and so does every
  decryption of a message not recorded yet (its replay record cannot be
  written, so its plaintext is not handed out); messages already recorded
  still read. Nothing is lost: once space returns, the same sync and the
  same decryptions succeed. The UI must say that storage is full, not show
  the messages as undecryptable.
- **Replay records grow and are never pruned.** About 26 bytes per message
  decrypted, sealed; about 98 bytes per message from a sender rotating its
  session at every message (one bucket each): about 85 MB a day for one
  such sender at 10 messages a second. Nothing prunes them but `destroy()`.
  Whether to add a valve that stops recording past a size (failing open:
  replays no longer caught) is an open decision for the owner; this
  package has none.
- **Notifications are hints.** A decrypt-only process reads replay records
  but never writes them, so an event it decrypts first reads
  `not-recorded`, and a replayed copy can show in a notification. Show the
  conversation from the main process.
- **`unverifiable` needs its own caution.** A message at index 10,000 or
  later of a session (only a sender ignoring the rotation limit gets
  there) is not recorded: replay protection is off for that sender's later
  messages in that session, and a replayed copy of one will show as well
  as the original. S5 shows these with a distinct caution, not the normal
  rendering.
- **Sealed storage's limits.** Sealing detects a changed value and a value
  moved to another name (the name is the value's associated data), so
  tampering reads as nothing stored for that name, never as another
  value. It does not detect a deleted bucket or one rolled back to an
  older copy: with local write access to the browser's storage, someone
  could make a replay read as `recorded` again. Local write access is
  outside what this package defends against; the threat model should say
  so.
- **QR scanning** in the web client needs a camera and a decoder that
  returns the code's raw bytes (byte mode): a decoder that returns text
  corrupts the payload (it is binary), and the scan fails or the codes do
  not match.
- **Decryption cost.** Each decryption rewrites its session's sealed
  bucket (256 records): about 6.6 ms per message in Node. Rendering a
  long history decrypts one message at a time: budget for it, or decrypt
  ahead of the scroll.

## The worker protocol

The crypto runs in a dedicated worker; the page holds a
`CryptoWorkerClient`, which implements `CryptoPort`. Messages carry the
protocol version `v` (2) and survive both structured cloning and JSON:

| Direction | Message |
|---|---|
| client → crypto | `{ v, t: "call", id, method, args }`: a port method by name, with its arguments |
| client → crypto | `{ v, t: "transport-result", id, response }`: the answer to a `transport` message |
| crypto → client | `{ v, t: "ready", protocol }`: once, when the side listens. The client sends no call before it (a worker drops messages that arrive before its module has loaded), and a side of another version gets every call answered `protocol-mismatch` |
| crypto → client | `{ v, t: "result", id, result }`: the method's `Result` |
| crypto → client | `{ v, t: "transport", id, request }`: an `OutgoingRequest` for the client to send |
| crypto → client | `{ v, t: "transport-abort", id }`: the deadline passed; abort that request (then answer) |

Each side checks every message's shape: an unknown method, malformed
arguments or another version are answered with a typed error; a malformed
request, answer or result is refused, never passed on; arguments that
cannot be sent (not plain data) answer `invalid-argument`. A missing
argument crosses as `null`.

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
    transport: { send: (request, { signal }) => sendToHomeserver(request, signal) },
});
```

A native app can speak the same messages over its bridge, or implement
`CryptoCore` over its own binding and reuse the driver.

## How S5, S6, S7 and S8 use it

- **S5 (the web client)**: runs `WasmCrypto` in a worker as above, with the
  binding S3.7f checks in, and its own transport over the Matrix API
  (including the identity-reset exchange). On each sync: `receiveSync`,
  then store `nextBatch`, then `takeEvents`. Feed every `m.room.encryption`
  state event to `setRoomEncryption`. To send: `encryptRoomEvent` with the
  room's joined members, then send the content it returns. To show a
  message: `decryptRoomEvent`, then render by `kind`, `trust` and
  `replayCheck`. It develops against `FakeCrypto` until the build lands.
- **S6 (agents)**: an agent is excluded from a room's keys only by not
  being in the member list the client passes to `encryptRoomEvent` and
  `prepareRoom`: the port shares with exactly those users' trusted
  devices. Keeping agents out is the client's member list, not the port's.
- **S7 (native)**: implements `CryptoCore` over the native binding and
  reuses `CryptoDriver` (with a `DriverStorage` of its own, meeting the
  two-process contract above), or implements `CryptoPort` natively and
  speaks the worker protocol over its bridge as JSON. The rules table is
  the checklist either way.
- **S8 (reports)**: reporting a message "with proof" (showing a third
  party that a sender wrote it) needs a design first: Megolm messages are
  deniable by construction (anyone holding the room key could have written
  one), so the port offers no such proof today.

## `FakeCrypto` (the `testing` entry point)

A deterministic test double for the chat client: the real driver over a
fake core with no cryptography. Its "ciphertext" carries the plaintext in a
field named `chat_crypto_test_double_NOT_ENCRYPTED`, its keys and
signatures are labelled strings, and its algorithm names are its own
(`x.test-double.not-encrypted.olm` and `…megolm`, exported as
`FAKE_ROOM_ALGORITHM`), never the hybrid build's, so a fake and a real
client never share a room. It speaks a plaintext imitation of the protocol
through the client's own transport and syncs, and the contract is the real
port's: trust states, replays, unsupported rooms, identity changes, emoji
verification (not QR: a ready flow cannot show a code), a stopped module,
decrypt-only. `controls` make it fail syncs, stop, report prekey health or
move its clock.

It refuses to construct when `NODE_ENV` is `production` (read so a bundler
inlines it: `test/fake-crypto.test.ts` builds a production browser bundle
with esbuild and runs it where there is no `process`), after
`forbidTestDoubles()` in its realm, or with a transport not marked by
`testTransport()`. Nothing in the main or `wasm` entry points imports it
(`test/architecture.test.ts`).

## Checks

```bash
npm run verify -- chat-crypto     # from the repository root: verify.sh
export HYBRID_BINDING_PKG=$(bash binding.sh)   # the binding's build in the shared build folder
npm test                          # Node: rules and controls, WasmCore, the double (in place and over JSON), the protocol, the real binding, the probes
npm run test:chrome               # build, then the test in headless Chrome
node test/measure/timeouts.ts     # the binding's call times (not a test)
```

`verify.sh` also checks the package's wording (no product name, no claim
the audit has not cleared), and that a consumer typechecks against
`dist/` twice: with this package's TypeScript and strict settings, and
with the web app's TypeScript version and `frontend/tsconfig.json` (the
dev dependency `typescript-frontend` pins that version; the check fails,
naming the version, when the web app moves).

Every entry point (verify.sh, `npm test`'s binding tests, the Chrome test)
first runs `bash binding.sh --check`: the build must exist and its
`BUILD-INFO` crate and patch-series hashes must match this checkout's
sources, or it fails naming the fix (`bash
packages/matrix-crypto/wasm-binding/build.sh`).
`HYBRID_BINDING_PKG_ANY=1` skips the hashes for a build from elsewhere.

The tests take the binding's release build from `HYBRID_BINDING_PKG`;
`verify.sh` sets it to the one in the machine's shared build folder, which
`bash binding.sh` prints (from `../matrix-crypto/lib.sh`), built by
`npm run verify -- matrix-crypto`, and the in-memory homeserver
shared with the binding's own tests (`../matrix-crypto/test-support/`). In
CI, `matrix-crypto.yml` runs this package's `verify.sh` after building the
binding. Not gating, like that workflow.

Licence: AGPL-3.0-only.
