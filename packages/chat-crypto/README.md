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
| Cross-signing | `crossSigningStatus`, `bootstrapCrossSigning`, `resetCrossSigning(RESET_CONFIRMATION)`, `abandonIdentityReset(ABANDON_RESET_CONFIRMATION)` |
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

### Identity reset

A `signing-keys-upload` request carries
`interactiveAuth`: `null` for a first identity (send it as is: a homeserver
lets a first upload through), `"identity-reset"` when it replaces one. For
that one the transport runs the homeserver's interactive auth
(`docs/matrix-identity.md`, "Identity reset"):

1. send the upload; the homeserver answers 401 with a `session`;
2. `POST /matrix/identity-reset { session }` (the app's own endpoint, which
   approves the session after the person re-authenticated);
3. send the upload again with `auth: { session }` added to the body;
4. `POST /matrix/identity-reset/finish { session }`;

and answers `{ ok: true, body }` once step 3 is accepted. Step 4 is best
effort: the identity is in place once step 3 is accepted, so a failed
finish must not turn that into a failure (the transport logs it, and the
app's backend closes the session itself at its two-minute deadline). A
failure at steps 1 to 3 is `{ ok: false, retryable, message }`, and
`resetCrossSigning` answers `transport-failed`. Its `message` is fixed by
the request kind ("the transport could not deliver the
signing-keys-upload request"), never the transport's own text, which can
carry a URL with an access token: the transport logs its own message,
redacted, where it keeps it.

**Which step failed, and what it cost.** The backend takes one of the
three daily resets at step 2, when it approves the session
(`docs/matrix-identity.md`, step 4 there). So:

- a failure at step 1 (the network, or no 401 with a session) costs
  nothing;
- a refusal at step 2 (the limit, a sign-in too old, a recent credential
  change) costs nothing either: nothing was released;
- a failure at step 3 after the approval has spent one. The approved
  session stays usable until its deadline (two minutes): the transport
  should retry step 3 with the same session itself, before answering,
  rather than answer a failure that makes the next attempt start at step
  1 and spend a second reset.

`transport-failed` carries `request`, the kind of request that failed.
For `resetCrossSigning`, `"signing-keys-upload"` means the upload and its
interactive auth: the transport knows which step and why (a 401 again,
the backend's refusal and its reason), keeps that for the last
`signing-keys-upload` with `interactiveAuth: "identity-reset"` it was
given (clearing it when the next one starts), and the UI asks it, for
example to say "try again tomorrow" after the limit. Any other `request`
(`"keys-query"`, `"keys-upload"`, `"signature-upload"`) is the network:
say "try again"; a retry costs no reset.

**The check-then-upload window.** Before resuming a pending reset the
driver checks the server's identity (below), then hands the upload to the
transport, whose interactive auth can take minutes (the person
re-authenticates). Another device's reset that completes inside that
window is overwritten by this one: the transport cannot be given a check
to run between steps 2 and 3, because the worker protocol carries
requests, not callbacks. The transport author closes it: read the
account's own master key (`POST /keys/query` for the user) at step 1,
again just before step 2 (so that no reset is spent on an identity that
already changed) and again just before step 3, and if it changed, answer
`{ ok: false, retryable: false }` without sending the next step. The driver's next
`resetCrossSigning` then finds the other identity and answers
`identity-reset-stale`.
`test/probes.test.ts` runs exactly this against the test homeserver in its
enforcing mode (`requireAuthForReset`): the sequence, a backend that
refuses, a wrong session (401 again), the backend's limit of three resets
per user, and a finish that fails (the reset still succeeds).

The caller passes `RESET_CONFIRMATION` (the literal `"reset-identity"`),
once the person confirmed: a reset changes the identity every contact
sees, and the backend allows three a day. Anything else is
`invalid-argument`, and no keys are made.

**A reset that does not finish.** The new identity is made, and stored by
the machine, before its upload goes out. The driver keeps the reset (its
uploads, the new master key and the one it replaces; sealed, in its
storage) from before anything is sent until the last step is done, in two
stages:

- `signing-keys`: the new identity was not accepted yet. Finishing sends
  the same upload, and runs the interactive auth again: **each attempt
  costs one of the backend's three resets a day**;
- `signatures`: the identity was accepted; only this device's signatures
  are left. Finishing sends only them (no interactive auth, no cost). A
  failure after the upload was accepted, including its answer lost on the
  way, resumes here: the driver finds its own new master key on the
  server.

`crossSigningStatus` reports the stage in its own field, `resetPending`
(`"signing-keys"`, `"signatures"` or `null`), beside `status`. While one is
pending, the machine holds the reset's identity as ours and verified,
though the server has not accepted it (or this device has not signed
it): the driver reports it as **not verified** (`ownIdentityVerified:
false`, `identityState(ourUserId).verified: false`, `thisDeviceTrusted:
false`), so the status reads `verify-this-device` until the reset
finishes. A UI reads `resetPending` before `status`: while it is set, it
offers only "finish the reset" and "abandon it", never the action of the
status underneath (`verify-this-device` would start a verification the
quarantine refuses).

**The quarantine.** While a reset is pending, the machine holds an
identity the server has not accepted. Nothing may sign, trust, send room
keys or upload on its behalf, so the port is limited by an allow-list:
`PENDING_RESET_POLICY` in `src/port.ts` has one row per port method, and
the driver refuses every method whose row is not `"allowed"` (a method
without a row too) with `identity-reset-pending`, before it reaches the
machine or the transport. The same at both stages:

| Method | While a reset is pending | Why |
| --- | --- | --- |
| `open`, `close`, `destroy`, `health`, `recreate` | allowed | the store must stay usable and removable |
| `receiveSync`, `flushRequests` | allowed | receiving goes on; the request loop discards signature uploads (below) |
| `setRoomEncryption`, `roomSupport` | allowed | local settings: nothing signed or sent |
| `decryptRoomEvent` | allowed | reading signs nothing |
| `prepareRoom`, `encryptRoomEvent` | refused | sending shares room keys from a device whose identity the server does not hold; a UI says "finish or abandon the reset to send". Refused by default: a message is not lost (the UI keeps it), a room key shared on a false footing is |
| `userDevices`, `identityState`, `crossSigningStatus`, `verification`, `verifications`, `prekeyHealth`, `takeEvents` | allowed | read only |
| `acknowledgeIdentityChange`, `withdrawVerification` | refused | trust decisions about others are made with our identity |
| `bootstrapCrossSigning` | refused | it would make or upload an identity beside the pending one |
| `resetCrossSigning` | allowed | it finishes this reset with the same keys; a second reset is the same call and never makes another identity |
| `abandonIdentityReset` | allowed | the other way out (refused at stage `signatures`, below) |
| `startVerification`, `acceptVerification`, `startSas`, `acceptSas`, `confirmSas`, `showQrCode`, `scanQrCode`, `confirmQrScanned` | refused | every step of a verification, of another user or of our own devices, ends in a signature made with the unaccepted identity |
| `rejectSas`, `cancelVerification` | allowed | ending a verification signs nothing |
| `retireAfterRestore` | refused | it uploads this device's keys: it waits until the identity is settled |

Signatures made without a call (the machine can queue one, for example
after a verification that finished before the reset) are never sent while
a reset is pending: the request loop marks them sent without sending and
counts them (`discardedSignatures`). The reset's own signatures go out
only when it is finished. A reset cancels every verification not finished
before it makes the new identity. While a reset is pending, no
`identity-changed` event is emitted for our own user (the machine's own
identity is the reset's, which the server has not accepted): abandoning
shows no change on either side, and finishing reports the new identity
at the next query of our keys. `test/rules.test.ts` enumerates
`PORT_METHODS` at both stages against its own copy of the table and fails
when a method is added without a row; the probes run it on the real
binding and assert every request the transport sees while the reset is
pending.

There are two ways out:

- `resetCrossSigning(RESET_CONFIRMATION)` again finishes it with the same
  keys, after a reload too (the Chrome test reloads between the two). It
  first checks two things, with an own-keys query whose answer it reads
  itself (given to the machine, an answer still showing the old identity
  makes the machine discard the new identity's private keys: measured on
  the release binding):
  - the server's identity is still the one the reset set out to replace
    (or already the reset's own);
  - this device still holds the private keys of the identity it would
    send.

  If either fails, the pending reset is dropped, nothing is sent, and the
  answer is `identity-reset-stale` with `reason` `identity-changed` (another
  device reset the identity meanwhile: verify this device from it) or
  `keys-lost` (this device fetched its own keys since, and the machine
  replaced the new identity's keys with the old one's; or the store lost
  them). Then `crossSigningStatus` reads as it does without a reset. The
  probes run this on the real binding with two devices of one user: B1's
  reset fails, B2 resets, and B1's finish answers `identity-changed`
  without touching B2's identity.
- `abandonIdentityReset(ABANDON_RESET_CONFIRMATION)` (the literal
  `"abandon-reset"`, once the person chose another way) drops it, sending
  nothing of it. Anything else than the literal is `invalid-argument`.
  - At stage `signatures` it is refused with `identity-reset-accepted`:
    the server holds the reset's identity, and finishing costs nothing
    (only this device's signatures are left). Finish instead.
  - Otherwise it first reads the server's master key, without giving the
    answer to the machine. The answer is untrusted input: one that is not
    a JSON object is `transport-failed` (`request: "keys-query"`) and the
    reset stays pending. If the server already holds the reset's master
    (the upload went through and its answer was lost), the stage becomes
    `signatures` and the answer is `identity-reset-accepted`.
  - If the server holds another identity, it reads our own keys again and
    gives that answer to the machine, so the machine lets go of the
    reset's identity and returns to the server's. Then it asks the machine
    which master it holds: only if that is no longer the reset's is the
    record cleared. Otherwise (an answer the machine did not take, such as
    a replayed or forged one) it answers `identity-reset-pending` and the
    reset stays pending: try again, or finish. Once cleared, the status
    reads `verify-this-device` with `hasMaster: false`, `identityState`
    shows the server's identity as not verified, and
    `bootstrapCrossSigning` answers `identity-exists` ("the identity on
    the server is not one this device holds the keys of"), all
    consistent, and a verification from another device works.
  - If the server holds no identity (a first identity whose upload failed
    with `interactiveAuth: "identity-reset"`, which a homeserver may ask
    for), there is nothing to return to: the record is cleared and the
    machine keeps the keys. The status then reads `needs-bootstrap` with
    `hasMaster: true` and `ownIdentityVerified: true` (the machine trusts
    the identity it made; the server has not seen it). That is the same
    state as a first `bootstrapCrossSigning` whose upload failed, and the
    UI does the same for both: it offers "set up" again, and
    `bootstrapCrossSigning` uploads the keys held (no new identity, no
    reset spent) and reaches `ready`.

  The probes run this on the real binding: B2's reset is refused, B2
  abandons it, and B1 then verifies B2 by QR (each direction) and by
  emoji, and B2 ends `ready` and trusted; abandon at stage `signatures` is
  refused; an answer naming a master key the machine rejects keeps the
  reset pending.

A pending `signing-keys` reset survives only as long as this device does
not process its own keys again: the machine discards the new identity's
keys when it processes an answer to a query of its own keys that still
shows the old identity (a sync naming our user in its changed device
lists starts one). So finish or abandon it
soon; after that, finishing answers `identity-reset-stale` (`keys-lost`),
and a new reset is the way on.

The storage-failure window: the reset is stored after the machine made
the keys and before anything is sent. If that write fails, or the process
stops between the two (no `await` of the network in between),
`resetCrossSigning` answers `storage-failed` (or the module stopped),
nothing was sent, and the server's identity is unchanged. After a stop
the status can read `needs-bootstrap` with `ownIdentityVerified: true`
(the machine holds keys the server never saw).
The one recovery: `resetCrossSigning(RESET_CONFIRMATION)` again, which
makes another identity; the lost one was never sent, so it costs no reset.
A failed write after the upload was accepted (stage `signatures` not
stored) resumes at `signatures` all the same: the server's identity is
the reset's own.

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
  `with_store` already makes). One more write is possible, and not
  detectable from here: when the stored account has no prekeys yet (it
  was last saved by a build without them, for example after a downgrade),
  `with_store` adopts them and saves the whole account (sdk patch 0016,
  `account.hybrid.adopted()`). Any construction reaches it, decrypt-only
  included, and the binding offers no read of the stored account before
  it, so the driver cannot refuse that case. The main process's first open
  after such a build makes the same save, so in practice the main process
  has done it before a decrypt-only one opens; the lease below covers the
  rest;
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
`openTimeoutMs` (`WasmCoreOptions`; 20 s by default), the crypto store's
and the driver's database's alike (`WasmCrypto` passes the same bound to
both), and the module keeps running.

**Two tabs and `destroy()`.** Deleting a store from another tab (its
`destroy()`), or the browser clearing the site's data, does not wait on
the tab that has it open, and does not leave that tab running on nothing.
The open tab gives way at once: the crypto store's connections close
(upstream's store closes on a version change) and so do the driver's.
What happens next depends on what closed them:

- **A delete** (the version change names no new version): the store is
  marked deleted. From then on every call of the open port answers
  `store-deleted`, each time, with no retry and no new worker, and
  `recreate()` answers `store-deleted` too without starting one; the
  machine is let go. `close()` is the way out; after it a store may be
  opened again, as a new device. The Chrome test deletes Bob's store from
  a second worker while his port has it open: the delete takes about
  25 ms, his port answers `store-deleted` to every call, twice over, and
  `recreate()` starts no worker.
- **An upgrade** from another tab (a newer version of the app), or a
  connection the browser closed: the store is still there. Calls answer
  `store-unavailable`, which is recoverable: `recreate()` (or close and
  open) opens it again. The Chrome test does both on Alice's store (an
  upgrade from a second worker, and a closed connection) and recreates
  after each, in one worker.

`StoreDeleted` (the error the driver's IndexedDB storage throws) is
exported from the main entry, for a native `DriverStorage` to throw the
same way.

`destroy(storeName)` closes the store if it is open and deletes its
databases: the driver's first (its marker says the main process opened
the store), then the crypto store's two (`<storeName>::matrix-sdk-crypto`
and `…-meta`). A destroy that fails part way leaves no store a later open
would mistake for an opened one: either the driver's database is gone or
nothing was deleted; call `destroy()` again. A crypto store without its
driver storage has no replay records, no sync position and no accepted
identities: opened as it is, the replay window would reopen once per
message index and any `since` would be accepted. So `open` refuses it:
decrypt-only with `store-unavailable` (the main process never opened it),
full mode with `store-incomplete` (`WasmCrypto` reads the database list,
`indexedDB.databases()`, for the crypto store's main database before it
opens; a native app passes `coreStoreExists`). The way out is
`destroy()` again, then a new store. Where the platform cannot list its
databases, the check is skipped (`coreStoreExists` absent): such a store
opens with empty driver state, the residual this check closes in Chrome.

Two cases look the same from the database list and are told apart. A
**wrong passphrase** reads none of the driver's sealed entries: the
driver writes one unsealed marker beside them (`store:present`, no
secret in it) when it first opens a store, so a store with the marker
and no entry readable under this passphrase answers `wrong-passphrase`
and nothing is written. A **first open stopped part way** (the page
closed while the machine made its store) left the crypto store without
the rest: the driver writes its markers (the sealed one first, then the
unsealed one) before the machine makes its store, so the next open
finds them and goes on. Only a crypto store with neither marker is
`store-incomplete`. A store opened before this marker existed gets it at
its next open with the right passphrase. The rules run on Node with a
double of IndexedDB (`test/idb-storage.test.ts`) and in Chrome.
It is idempotent, and works after the module
stopped: it never calls into a stopped module, and the worker client first
replaces a stopped worker (which still holds the databases open). A delete
that does not finish within `openTimeoutMs` (an old connection elsewhere
that does not give way) answers `store-unavailable`; IndexedDB keeps the delete
queued, and `destroy()` again finishes it.

## Held first messages

The machine holds a to-device message from a sender whose device keys it
has not fetched yet, and asks for them; the message is processed at a
later sync, once the keys arrived. So a first message from a new contact
(or a room key sent with it) reads one sync late: the probes call
`catchUp()` (two syncs) after a first message. Keep syncing: nothing
releases held messages but a later sync.

## Large syncs

A sync can carry any number of to-device events (an initial sync after a
long absence, a flood). The driver never gives the machine more than
`sliceEvents` (500) events or `sliceBytes` (4 MiB of JSON) in one call.
The device lists and key counts go with the last call; earlier ones carry
the last known counts, which never read as "no keys".

**Events not kept.** Before anything reaches the machine, an event is
dropped, and counted in `droppedToDevice`, when it is larger than 1 MiB as
JSON (`tooLarge`), or is not an event (no sender, type or content) or not
well-formed Unicode, such as a lone surrogate anywhere in it (`malformed`).
Two more reasons come from the machine (below): `refused` and `trapped`.
`droppedToDevice.details` names up to 32 of them, each with its sender and
type (null when missing, longer than 255 characters or not Unicode) and
its reason (`too-large`, `malformed`, `lone-surrogate`, `refused` or
`trapped`; a `lone-surrogate` drop is counted under `malformed`), for the
log. A sync never stops on its events.
What a `refused` or `trapped` drop carried is lost to the client, as for
a possibly processed event (below): retry decrypting the timeline's
pending events, and say that a verification in progress may need
restarting.

**Progress per event.** Each event is known by a digest of its canonical
JSON (plus its occurrence, for identical copies). Before each call the
driver stores, in one write, what the calls so far handed back and the
keys of the events it is about to feed (the in-flight record). The
progress belongs to the store, not to one server response: a re-fetch
from the same `since` (with a new `nextBatch`, more events, or fewer)
skips every event fed already and hands out each event's result exactly
once. A fed event that a re-fetch leaves out is not lost: what it gave
(room keys, decrypted events, verification steps) is handed out with the
sync that is finally released. A start over (an initial sync) skips the
fed events too; the server delivers them again until a position is
released.

**A stop in the middle.** When the module stops (a trap, a guard, or the
page's timeout replacing the worker), the in-flight record is in storage.
After `recreate()`, the same sync (or a re-fetch) resumes: the events fed
and settled are skipped, and the ones in flight go first, as they were.
Whether the machine stored their processing before the stop cannot be
known: an Olm message decrypts once, so if it did, feeding them again
gives nothing back. So an event fed again after a stop that comes back
undecryptable is counted in `possiblyProcessedToDevice`, not in
`undecryptableToDevice`. Its content is lost to the client; what to do:

- a room key still reached the machine: retry decrypting the timeline's
  pending events (they decrypt now if it arrived);
- an encrypted application event or a verification step did not reach
  the client: say that a verification may need restarting.

An event in flight at a stop that a re-fetch leaves out is counted the
same way: it was fed, and its outcome is unknown, so it is counted in
`possiblyProcessedToDevice`. If a later re-fetch carries it again, it is
fed again (as in flight: what comes back undecryptable from it is counted
as possibly processed) and the count it was given is taken back, so each
such event is counted once: delivered, or possibly processed. When the
stop came before the omission was written, the event is still recorded as
in flight and is fed as such. `test/rules.test.ts` runs both orders.

This is what a stop can lose: the content of the events in flight at it,
counted. Nothing settled before it is lost or handed out twice. `test/rules.test.ts` stops the worker after the machine stored a
slice and before it did (the control: no in-flight record, and the loss
goes unreported), and the probes do the same on the real binding: the
room keys the machine stored before the stop count as possibly processed,
and the messages sent with them still decrypt.

**An event that stops the module.** The driver counts a stop against the
events in flight only as far as it can tell the stop was theirs. The core
says which of its calls stopped the module (`CryptoCore.stoppedIn`):
`WasmCore` names a trap in, or the guard of, this machine's own call, and
nothing else (another machine's call, another call of this one, a panic
found later). When it names the sync call, the driver records the stop as
a trap of the events in flight (best effort, in its own storage, which
the module's stop does not touch). Then:

- an event in flight at `trapsPerEvent` (2) traps is fed alone from then
  on, from a slice of any size, one event too; alone, at two more, it is
  dropped as `trapped`. Four traps in all, each answered `module-stopped`
  (recreate and feed again); the rest of the sync goes on;
- every other stop with the event in flight (the page's 360 s timeout
  replacing the worker, a reload, a crash of the tab, another call's
  trap, a core that cannot attribute stops) counts only toward
  `stopsPerEvent` (8): alone after eight, dropped after eight more. A
  single-event sync stopped twice by something else is fed again and
  delivered (the probe on the real binding).

The second kind of loss is that bound: an innocent event in flight at
sixteen stops that are not its own (eight in its slice, eight alone) is
dropped as `trapped`. The bound is there for what the driver cannot see:
a hang the module's guard does not catch (the worker busy in the module,
so only the page's timeout ends it) would otherwise stop the sync on
every attempt, for good. The device lists, stopped on their own at either
limit, answer `sync-unprocessable`.

**The wall time of such a hang.** Each of those sixteen stops waits for
the page's 360 s timeout: about 96 minutes of attempts (16 × 360 s) before
the event is dropped and the sync goes on, during which no sync is
released. It is not shortened by letting the page attribute its timeout
to the sync call: the page knows only that `receiveSync` was in flight,
not whether the time went to the machine, to the driver's storage (an
IndexedDB write that stalls) or to the worker's start, so its attribution
would count a storage stall as the event's own trap and drop an innocent
event after four timeouts. The bound stays with causes the core can name.
A client that sees `module-stopped` from a page timeout on the same sync
several times says that syncing is held up, and keeps retrying.

**Refusals.** Only the machine's refusals count (an error that is not a
stop, a storage failure or a deleted store): stops and storage failures
never do. After `isolateAfterFailures` (3) refusals of a sync from one
`since`, the refused step's events are fed one at a time; the other
slices stay as they are. An event refused alone is dropped as `refused`;
the lists refused alone after that answer `sync-unprocessable`.

**What a sync not released holds.** The results of the fed steps (the
decrypted to-device events among them) are held in the driver's storage
until the sync is released, sealed under the passphrase like everything
else there. They are bounded: past `maxHeldEvents` (50,000) events or
`maxHeldBytes` (64 MiB of JSON) for one sync, the driver clears them and
answers `sync-unprocessable` (a server that adds events and one the
machine refuses on every re-fetch could otherwise grow them without end).
What the cleared steps gave is lost to the client: the third kind of
loss, counted by nothing, after an attack or a broken server only. The
held results are cleared when the sync is released, at that bound, and by
`destroy()`; the list of isolated events and their stop counts is stored
apart, written only when it changes (a stop; `test/rules.test.ts` counts
the writes). The default bounds are pinned by behaviour, not only by
value: 50,000 held events stop normally and 50,500 are
`sync-unprocessable`, and a configured byte bound of 8 KiB ends a sync of
forty 1 KiB events.

**The cost, measured.** Each refusal ends its call, so one call feeds at
most one refused step (500 events) one event at a time, and the rest in
slices. On IndexedDB in headless Chrome (the real binding, sealed storage,
an Apple M1; `node test/chrome/run.mjs --measure`, and `--throttle=6` for
Chrome's CPU slowed six times):

| Case | Unthrottled | CPU ×6 |
|---|---|---|
| 12,000 events in slices of 500 | 0.6 s | 3.5 s |
| 500 events one at a time (one storage write each) | 4.6 s | 24.3 s |
| One call's worst case: a refused step's 500 one at a time, the other 23 slices | 4.3 s | 28.2 s |
| Every slice refused, always: the worst of its 27 calls | 4.8 s | 28.1 s |
| … all 27 calls | 95.0 s | 578.9 s |

Encrypted events add the machine's own time (about 0.33 s per 500 here,
above). The worst single call stays far below the page's 360 s timeout,
throttled too; the total of a sync whose every slice is refused is spread
over its calls, each a separate `receiveSync`.

## Starting over

An initial sync (`since: null`) is always accepted: after a failure, after
`sync-unprocessable`, and when the server forgot the position
(`M_UNKNOWN_POS`). It is the one way out of every sync state. What the
abandoned sync already fed is skipped (each event is known by its digest,
above), and what it gave is handed out with the initial sync's result,
once. The refusals and the lists' stops are counted again from zero for
the new `since`; an event's own stops are kept, so a trapping event is
still dropped. An initial sync after `sync-unprocessable` re-feeds only
the events not fed yet: repeating it costs nothing for those already
taken. After the bound on held results (above), nothing is held: the
initial sync starts from nothing, and the events the server delivers
again that the machine already took come back undecryptable.

## Timeouts

- **The binding's calls** (`WasmCoreOptions`): 60 s for a call, 300 s for
  a sync's processing, 20 s for opening the store. A call past its guard is
  treated as a hung module (it stops), so the guards sit far above the
  slowest healthy call. Measured on the release binding
  (`test/measure/timeouts.ts`, Node 22 on an Apple M1; the machine on the
  binding's in-memory store and the driver on its memory storage, so no
  IndexedDB time is included: the Chrome measurement in "Large syncs" has
  it; about 30% varies between runs):

  | Case | In all | Longest single binding call |
  |---|---|---|
  | A first share to 200 members (queries, claims, the share) | 0.96 s | 0.45 s |
  | A first share to 1,000 members | 9.0 s | 3.4 s |
  | A sync with 500 encrypted to-device events | 0.38 s | 0.33 s |
  | … 1,000 events | 3.6 s | 3.3 s |
  | … 2,500 events | 16.9 s | 16.5 s |
  | … 4,000 events | 13.0 s | 12.2 s |

  A sync's processing grows faster than its events, so the driver feeds a
  sync in slices of at most 500 events and 4 MiB ("Large syncs", below):
  a single binding call sees at most 500 events (0.33 s here), and 300 s
  leaves room for a phone many times slower than the laptop. A sync of any
  size is accepted. A server's
  answer to one request may be up to 64 MiB (`MAX_RESPONSE`): a key claim
  answer is about 1.9 KB per device, so a share to 1,000 members takes a
  ~2 MB answer.
- **The page's call timeout** (`CryptoWorkerClient`, default 360 s, above
  the sync guard so the crypto side's own guard decides first) counts
  only the crypto side's own time: it is paused while any of the side's
  transport requests is with the client, and starts again in full when the
  last is answered. A slow network never stops a healthy worker; a worker
  that stops answering between requests still does. A sync stopped by
  either timeout (the binding's 300 s, which stops the module, or the
  page's 360 s, which replaces the worker) is a stop like any other: its
  in-flight record is found after `recreate()` ("Large syncs").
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
| A stop between slices resumes, each event handed out once | `keepProgress`, `syncProgress` | "a worker killed between slices…" (progress not kept) |
| Progress per event, not per response: a re-fetch skips what was fed | `eventKeys`, `syncProgress` | "a re-fetch for the same since…" (keyed on the response); "a re-fetch after the module stopped and recreate()…"; probes |
| An in-flight record before each feed; fed again after a stop, counted as possibly processed | `feedSync`, `collect` | "a stop after the machine stored a slice…" (no in-flight record); probes (round 3) |
| An event that stops the module isolated, then dropped as trapped | `feedSync` (stops) | "a to-device event that stops the module…" (limits unbounded); probes |
| Only stops the core attributes to the sync call count as traps; a lone event needs four | `feedSync`, `CryptoCore.stoppedIn` | "a lone event is dropped as trapped only after four stops…" (every stop a trap; the round-3 rule); `wasm-core.test.ts` "a stop is attributed…"; probes |
| In-flight events a re-fetch leaves out counted as possibly processed | `feedSync` (omitted) | "a re-fetch that leaves out the events in flight…" (not counted); probes |
| In-flight events fed again first | `feedOrder` | "events in flight at a stop are fed again first…" (fed last) |
| An event's key: canonical JSON and its occurrence | `eventKeys` | "an event's key counts its occurrence…"; "an event's key is its canonical JSON…" |
| What a sync not released holds is bounded, sealed and cleared | `feedSync` (`HeldTooMuch`), `clearHeld`, `releaseSync` | "what a sync not released holds is bounded…" (no bound); "held results are sealed…" |
| Drop details bounded at 32; names over 255 characters null | `checkSync`, `mergeParts`, `afterSync`, `dropDetail` | "drop details are bounded at 32…" |
| Only refusals count, only the refused step isolated | `feedSync` (attempts) | "only the machine's refusals count…" (`isolateAfterFailures: 1`) |
| An oversized or malformed event dropped, counted and named | `checkSync` | "a to-device event too large, not an event, or not Unicode…" |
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
| A pending reset resumed only against the identity it replaces, with its keys held | `resumable`, `serverMaster`, `heldMaster` | "a pending reset is dropped, nothing sent…" (resumed unchecked); probes with two devices |
| An accepted reset finished with the signatures only | `setUpIdentity` (stages) | "a reset whose identity was accepted…" (one stage only); probes |
| A pending reset abandoned only with its literal, and the machine back on the server's identity | `abandonIdentityReset`, `returnToServerIdentity` | "abandoning a pending reset…" (only the record forgotten); probes: QR both ways and emoji after an abandon |
| A pending reset's identity reported as not verified | `crossSigningNow`, `identityNow` | "abandoning a pending reset…"; probes |
| A failed request named in `transport-failed` | `TransportFailure` | "an identity reset…", "a reset whose identity was accepted…" |
| A store deleted under the port: `store-deleted`, every call | `storeDeleted` | "a store deleted under the instance…" (not latched); Chrome |
| An upgrade or closed connection is `store-unavailable`, recoverable | `IndexedDbDriverStorage` | "a connection closed under the instance…"; Chrome (both) |
| `destroy` deletes the driver's database first | `destroyStores` | "a destroy that fails before the crypto store is deleted…" (crypto store first) |
| A crypto store without its driver storage is refused | `storeIncomplete` | "a full open of a crypto store whose driver storage is gone…" (not checked); Chrome |
| A delete (no new version) is deleted; an upgrade or a closed connection is not | `IndexedDbDriverStorage` | `idb-storage.test.ts` (a double of IndexedDB); Chrome |
| The worker client starts no worker for a deleted store | `CryptoWorkerClient.recreate` | `protocol.test.ts` "recreate() after store-deleted…"; Chrome |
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

- **Keep syncing.** Held first messages are released only by a later sync
  ("Held first messages"), and the machine's requests go out after each
  one.
- **Trust is fixed at first use** of each room key: show `trust` as it is
  reported, never upgrade an old message after a verification.
- **One owner per store.** One tab (or process) opens a store in full
  mode; the cross-tab lock is S3.7e. A second process opens it
  decrypt-only, holding the same lease while it opens (its machine
  rewrites one marker, above).
- **`store-deleted`** means the store is gone: close the port, and sign
  in again as a new device. **`store-unavailable`** is recoverable (an
  open that timed out, another tab's upgrade, a connection the browser
  closed): `recreate()`, or close and open. **`sync-unprocessable`** means
  start over with an initial sync ("Starting over"). After it, content may
  be lost uncounted (the held results cleared at the bound): retry
  decrypting the timeline's pending events.
- **`sync-failed`**: keep the old position and feed the same sync again
  (or a re-fetch from the same `since`); it resumes where it stopped.
  **`module-stopped`**: `recreate()`, then the same.
- **`possiblyProcessedToDevice`**, or **`droppedToDevice.refused` or
  `.trapped`**, above zero: what those events carried is lost to the
  client. Retry decrypting the timeline's pending events, and say that a
  verification in progress may need restarting ("Large syncs"). Log
  `droppedToDevice.details`.
- **`store-incomplete`** from `open`: a `destroy()` did not finish; call
  `destroy()` again, then sign in as a new device. **`wrong-passphrase`**:
  the passphrase given is not this store's; nothing was changed. Never
  `destroy()` on it: find the right passphrase (the device keeps it).
- **A reset retry costs one of three a day.** While `resetPending` is
  `"signing-keys"`, each `resetCrossSigning` runs the interactive auth
  again and uses one of the backend's three resets a day once the backend
  approves it; at `"signatures"` it costs nothing. A failure with
  `request` other than `"signing-keys-upload"` is the network and costs
  nothing. Say so before the person retries, and offer
  `abandonIdentityReset` (for example to verify from another device
  instead). On `identity-reset-stale`, follow the new status. While a
  reset is pending, our own identity reads as not verified: do not show
  the device as trusted. Read `resetPending` before `status`: while it is
  set, offer only finishing and abandoning; verifications, sending,
  bootstrap and trust decisions answer `identity-reset-pending` (the
  quarantine, "Identity reset"). `identity-reset-accepted` from
  `abandonIdentityReset` means finish instead (it costs nothing).
  `identity-reset-pending` from it means the machine kept the reset's
  identity: the reset stays pending; try again or finish.
- **A hang only the page timeout catches** costs up to about 96 minutes
  (sixteen stops × 360 s) before the event is dropped ("Large syncs"):
  say that syncing is held up rather than fail silently.
- **The reset transport** retries step 3 with an approved session before
  answering, keeps the reason of a failed interactive auth for the UI, and
  re-reads the account's master key before step 2 and before step 3
  ("Identity reset"). Its failures reach the UI only as the fixed message
  of the request kind: it logs its own text itself, redacted.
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
  still read. Nothing is lost to a refused write itself: once space
  returns, the same sync and the same decryptions succeed. (A stop of the
  module in the middle of a sync is another matter: "Large syncs".) The UI must say that storage is full, not show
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
protocol version `v` (4) and survive both structured cloning and JSON:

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
  the checklist either way. A native `CryptoCore` should implement
  `stoppedIn()` (which of its calls a stop came from): without it, no
  stop counts as a trap, and an event that traps the module is dropped
  only after sixteen stops ("Large syncs"). Its `DriverStorage` reports a
  closed connection as `StorageUnavailable`, never as deleted, and it
  passes `coreStoreExists` so a half-destroyed store is refused.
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
npm run build && node test/chrome/run.mjs --measure   # the sync feed's worst case on IndexedDB (not a test); add --throttle=6 for a slow CPU
CHAT_CRYPTO_P6_MESSAGES=2010 npm test    # probe P6 at its original size (default 300: the rules' flood test covers the bound)
```

The Chrome runner starts Chrome with a fresh profile in the temporary
folder (`chat-crypto-chrome-*`) and removes it on every way out, once
Chrome has exited. Interrupted (SIGINT, as Ctrl-C sends, or SIGTERM from
a job runner), it stops the Chrome it started by its process id, never by
name, waits up to 5 s for it to exit, removes the profile and exits 130
or 143.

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
