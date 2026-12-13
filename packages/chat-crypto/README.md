# chat-crypto

The chat client's crypto interface, `CryptoPort`, and the driver that keeps
every caller rule of the hybrid build (`packages/matrix-crypto/`) behind it.
The client (S5) codes against the port, never against the binding; the
browser runs it in a dedicated worker over the worker protocol; a native
app (S7) can implement the same port.

Unaudited, like the build under it: not for real conversations yet.

| Entry point | What it holds |
|---|---|
| `chat-crypto` | `CryptoPort` and its types, `CryptoDriver` (the rules), `CryptoCore` (what a driver drives), driver storage (memory, IndexedDB, sealed), `forbidTestDoubles()`, the owner lock across tabs (`openOwned`, `openReader`, `destroyStore`, `takeOverAndDestroy`, `ownershipSupport`) |
| `chat-crypto/wasm` | `WasmCrypto`: the driver over the WebAssembly binding, which the caller hands in. The only code that touches the binding |
| `chat-crypto/worker-protocol` | `serveCryptoPort` (the worker's side), `withStoreLocks` (the worker's half of the owner lock) and `CryptoWorkerClient` (the page's side) |
| `chat-crypto/testing` | `FakeCrypto`, a test double with no encryption (below) |

**Consuming it.** Import the package by name; its `exports` point at the
emitted `dist/` (`npm run build`: JavaScript and declarations, relative
imports ending in `.js`). Never import `src/`: its relative imports end in
`.ts` (Node runs the sources directly in the tests), which a consumer
without `allowImportingTsExtensions` refuses (TS5097).
`test/consumer/` is a project with the web app's settings (bundler
resolution, ES2017, strict, isolated modules, `skipLibCheck: false`) that
imports all four entry points and hands the real binding module (its
generated types) to `WasmCrypto` with no cast, as the web app's worker
will; `verify.sh` typechecks it against `dist/`, with the binding build
the tests use and with the checked-in release's (`release/binding/`).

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
| Rooms | `setRoomEncryption`, `roomSupport`, `prepareRoom`, `encryptRoomEvent`, `discardRoomKey`, `setRefusedUsers`, `decryptRoomEvent` |
| Devices and identities | `userDevices`, `identityState`, `acknowledgeIdentityChange`, `withdrawVerification` |
| Cross-signing | `crossSigningStatus`, `bootstrapCrossSigning` |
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

### The device acts only on an identity the server holds

A first `bootstrapCrossSigning` makes our identity in the machine before
its upload goes out. If that upload fails (the network, the server), or
the process stops before it is accepted, the machine holds identity keys
the server never saw, and holds them as ours and verified: left alone it
would send messages nobody can trust (they could never be read), complete
verifications with keys nobody else has, and upload their signatures.

So the driver keeps a record of the master key the machine holds and
whether it has seen the server hold exactly that key: from the upload's
success, or from an own-keys answer it reads itself (not given to the
machine). The record is written before the upload goes out, kept in the
driver's sealed storage, and read again at `open` (after `recreate()`
too) and after each sync. `crossSigningStatus` reports it in its own
field, `heldIdentity`:

- `"none"`: the machine holds no identity keys (a new device, or one to
  verify from another device);
- `"unaccepted"`: it holds keys made here that the server has not been
  seen to hold. The status reads `needs-bootstrap`, `ownIdentityVerified`
  and `thisDeviceTrusted` are false, `identityState(ourUserId)` is not
  verified, and `bootstrapCrossSigning` is the way on: it sends **the
  same keys** again (the machine reuses keys it holds; a second identity
  is never made while one is held);
- `"accepted"`: the server holds them. Keys that arrive from another of
  our devices after a verification are the server's: they are accepted
  after one read of our own keys.

The type is exported as `HeldIdentity`, and the refusal's reasons as
`OwnIdentityNotReadyReason`. The UI learns the value from
`crossSigningStatus()` after `open` (the record restored before anything
is sent or any call admitted), from the `own-cross-signing` event that a
sync emits when the state changed (its `state` carries `heldIdentity`),
and from the state `bootstrapCrossSigning` returns. Nothing else changes
it.

**The gate.** While `heldIdentity` is `"unaccepted"`, the port is limited
by an allow-list: `UNACCEPTED_IDENTITY_POLICY` in `src/port.ts` has one
row per port method, and the driver refuses every method whose row is not
`"allowed"` (a method without a row too) with `own-identity-not-ready`,
`reason: "identity-not-accepted"`, before it reaches the machine or the
transport:

| Method | While unaccepted | Why |
| --- | --- | --- |
| `open`, `close`, `destroy`, `health`, `recreate` | allowed | the store must stay usable and removable |
| `receiveSync`, `flushRequests` | allowed | receiving goes on; the request loop does not send signature uploads (below) |
| `setRoomEncryption`, `roomSupport` | allowed | local settings: nothing signed or sent |
| `decryptRoomEvent` | allowed | reading signs nothing |
| `prepareRoom`, `encryptRoomEvent` | refused | room keys from a device whose identity the server does not hold: no recipient could trust them, and the message could never be read. The UI keeps the message and offers the bootstrap |
| `discardRoomKey` | allowed | discarding an outbound room session touches only local room state and signs or sends nothing |
| `setRefusedUsers` | allowed | updating local recipient refusal policy signs and sends nothing |
| `userDevices`, `identityState`, `crossSigningStatus`, `verification`, `verifications`, `prekeyHealth`, `takeEvents` | allowed | read only |
| `acknowledgeIdentityChange`, `withdrawVerification` | refused | trust decisions about others are made with our identity |
| `bootstrapCrossSigning` | allowed | the way on: it uploads the keys held |
| `startVerification`, `acceptVerification`, `startSas`, `acceptSas`, `confirmSas`, `showQrCode`, `scanQrCode`, `confirmQrScanned` | refused | every step of a verification, of another user or of our own devices, ends in a signature made with keys the server does not hold |
| `rejectSas`, `cancelVerification` | allowed | ending a verification signs nothing |
| `retireAfterRestore` | refused | it uploads this device's keys: it waits until the identity is accepted |

Signatures made without a call are never sent while the identity is not
accepted: the request loop marks them sent without sending and counts
them (`health().discardedSignatures`, since the port was made, for logs). The bootstrap's own signature goes out only
after the identity upload was accepted. `test/rules.test.ts` enumerates
`PORT_METHODS` against its own copy of the table and fails when a method
is added without a row.

**Another of our devices first.** If, while this device's identity is
unaccepted, another of our devices sets one up, the server holds a
different identity. The driver never uploads over it: the bootstrap reads
the server's identity first, gives the answer to the machine (which lets
go of the keys it made), and answers `identity-exists`. The check after
each sync does the same, and confirms that the machine let go; one that
did not stays `"unaccepted"`, gated, and uploads nothing. The status then
reads `verify-this-device` with `heldIdentity: "none"`: verify this device
from the other one. An *accepted* device whose identity another client
later replaces ends the same way: `verify-this-device`, `heldIdentity:
"none"`, `hasMaster: false`; the bootstrap answers `identity-exists`,
sending answers `device-not-verified`, new messages from contacts stay
undecryptable until this device is verified from the device that made the
new identity, and nothing is signed or uploaded meanwhile (no retry loop).

**Never over another identity.** Immediately before uploading keys the
record does not call accepted (after the device keys, whose upload can
wait on one in flight), the bootstrap reads the server's master key
itself: a failed read answers `transport-failed` (`request: "keys-query"`)
and nothing is uploaded; another identity is never uploaded over (the
machine is moved to it and checked, as after a sync, and the bootstrap
answers `identity-exists`). The residual is that one request's round
trip: an identity another device uploads between the read and this
upload is the server's to refuse. A real homeserver demands interactive
auth to replace an identity, and the transport must never complete it
(the caller's duties); on a lenient server that does not, the later
upload would win.

**What "accepted" means.** The driver has seen the server hold exactly
this master key once (the upload's success, or one own-keys answer it read
itself); it is not confirmed again on later syncs. A server that lies once
(answers success, or shows our key, without holding it) is believed. It
gains nothing by that it could not get by withholding the identity: the
device signs with keys others cannot verify, so contacts see an unsigned
device and share it nothing, as they would if the server had refused the
upload. If the server later holds another identity (another client
replaced it), the machine learns that from the own-keys answers syncs
bring, and the device reads `verify-this-device` (above).

**One at a time, and read before sending.** The check and the bootstrap
take turns (each read-then-write of the record runs alone), so a check
reading the server while a bootstrap is accepted cannot write its stale
answer over the bootstrap's. The turn is not bounded by the binding's
guards (they cover binding calls): a sync whose own-identity check waits
behind a bootstrap waits for the bootstrap's requests, at most about six
(the own-keys query, the device keys, the server read, the identity, the
signature, the own-keys query again, and the moving of the machine's
view when another identity is found), each bounded by the transport
deadline (120 s by default behind the worker, so about 12 minutes in the
worst case, and only if the client answers aborted requests; an in-process
transport that never answers has no bound). Meanwhile the caller sees that
`receiveSync` has not answered (another sync answers `sync-in-flight`);
nothing is lost, and the sync answers once the bootstrap ends. Closing the
store ends the turn at once ("Closing while calls wait").

A bootstrap of keys the record does not call accepted reads the server
before uploading them: when an earlier upload went through and
only its answer was lost, the server already holds exactly these keys and
nothing is uploaded again (a server that asks for interactive auth on a
second upload is never asked). A check that fails at `open` (the network,
or a storage error) does not fail the open: keys held are not accepted,
and the next sync checks again.

**What the real binding shows** (`test/probes.test.ts`, "a first identity
the server has not accepted"):

- receiving: contacts share no room key with the device while its
  identity is unaccepted, exactly as with a device whose owner never made
  an identity (the control): they share only with devices their owner's
  identity signed. Messages sent then stay unreadable to this device;
  messages after the bootstrap read. No room key is received and dropped;
- no contact's `identityState` changes and no `identity-changed` event
  fires on either side because of our unaccepted identity;
- others see no identity for the user and the device as one its owner has
  not signed;
- after the bootstrap: the same keys are sent, everything reads `ready`,
  one signature upload in all (after acceptance), and messages read both
  ways;
- another device first: nothing is uploaded over its identity, the device
  reads `verify-this-device`, `heldIdentity: "none"`, and an emoji
  verification from the other device makes it `ready`.

Identity reset (replacing an identity every device lost) is not offered:
see "What the port does not offer".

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

**First login.** `bootstrapCrossSigning` asks the server what identity
exists first. With none, it uploads the device keys, then the identity
(the keys this device already holds, if a first upload failed), then this
device's signature. With one this device holds no keys of, it answers
`identity-exists`: verify this device from another one instead. When no
other device is left, this package offers no way on (identity reset is
absent, below).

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

Because of that one write, a decrypt-only process must hold the store's
lease for the whole of its open: never open it while another process is
constructing a machine on the store, or deleting it. In the browser the
lease is the store's owner lock taken shared (`openReader`, "The owner
lock"), which admits a reader only while no owner has the store; natively
it is S7's.

The `DriverStorage` contract for two processes: a `write` applies all its
entries or none; a `get` after a resolved `write` sees it, in any process
on that storage; only the main process writes. The crypto store itself is
upstream's: a decrypt-only machine reads the sessions the main one wrote
before it opened (keys that arrive later need a reopen).

## The owner lock: one writer per store across tabs

A store must have exactly one writer. Inside one JavaScript realm the
driver keeps that itself (one machine per store, `store-in-use`). Across
the tabs, windows and workers of one origin nothing in the driver can see
the others: two tabs could each start a worker and open the same store,
and the binding's generation check would then refuse the stale writer's
account writes and lose its syncs to contention (`packages/matrix-crypto/README.md`,
"One machine per store"). Two layers keep the rule, both on the Web Locks
API (`navigator.locks`):

- **On the page** (`src/ownership.ts`, the main entry): who OWNS a store.
  The owner lock, and the hand-over ("Use here") over a
  `BroadcastChannel`. This is the cooperative path: an owner asked to
  hand over closes its store, then lets the lock go.
- **In the worker** (`withStoreLocks`, `src/worker-protocol/store-locks.ts`):
  where the writes happen, ownership is enforced. A page whose main thread
  is busy cannot hear that it lost the store, and cannot stop its worker;
  the worker hears it itself and stops.

The danger the second layer closes is a busy page with a live worker, not
a frozen tab: a page stuck in a long task (or a debugger, or a slow
render) does not answer "Use here", so the requester steals; the page
cannot run the code that would stop its worker, and the worker, which is
not blocked, keeps writing. Seat A's review measured 107 writes by such a
worker after the new owner's open began. With the worker's own locks, the
Chrome test measures none (below).

### The locks, their order, and what each excludes

| Lock | Taken by | Mode | Excludes |
|---|---|---|---|
| `chat-crypto-store:<store>` (the owner lock) | the page, first | owner: exclusive; reader: shared | another owner or a reader (an owner); an owner (a reader). Never waited for: `held` at once unless "Use here" |
| `chat-crypto-store-writer:<store>` | the worker, at `open`, before the machine is made | full open: exclusive, taken by **steal**; decrypt-only: shared, waited for (bounded) | any other worker's store open. Losing it (stolen) is how a stale worker learns it lost the store |
| `chat-crypto-store-alive:<store>` | the worker, right after the writer lock | the writer lock's mode, waited for (bounded) | a new machine while the previous worker still runs. Never stolen; let go only at a clean close or with the worker's realm |
| `chat-crypto-store-request:<store>:<id>` | a requester, while its "Use here" is open | exclusive | nothing: the owner checks it (below) |
| `chat-crypto-store-probe:<store>:<id>` | a page, for a moment after it gets the owner lock | exclusive | nothing: its `clientId` in `query()` is how the page learns its own, for the confirm below |

Request ids and tenures are 1 to 64 characters of `[A-Za-z0-9_-]` (the
parser drops anything else), so a request lock's name, whose id comes
last, reads one way only.

The names carry the store's name only: never the passphrase, never a
product name. The hand-over channel is `chat-crypto-store-handover:<store>`.

The order is: the page takes the owner lock; only then does it make the
client and its worker (`newClient`); the worker's `open` takes the writer
lock, then the alive lock, then makes the machine. Why each:

- **The owner lock first, the worker after.** A context that does not get
  the store never starts a worker (`held`, `declined` and `unsupported`
  leave nothing running), and the page that owns the lock is the only one
  whose worker may open: so a worker taking the writer lock **by steal** is
  right, because any other holder is a stale worker of a page that lost the
  store.
- **The writer lock stolen, not waited for.** The steal reaches the old
  worker as its own task, whatever its page is doing. On losing it, the
  worker stops at once by itself: it answers every call in flight
  `not-open`, refuses every call after (`not-open`), drops its instance and
  calls `self.close()`, so no task of it runs again and its machine makes
  no further write. Its answers in flight are posted before it stops
  (Chrome delivers what a worker posts in the task that calls `close()`).
- **The alive lock waited for.** A stolen writer lock says the old worker
  SHOULD stop; only its realm ending says it HAS. The alive lock is let go
  only then (or at a clean close), so the new worker makes its machine
  only once the old one is gone: the platform orders it, not a timer
  standing in for "stopped". A worker that cannot stop (frozen with its
  tab, paused in a debugger, stuck in one long call) keeps it: the new open
  waits up to `previousWriterWithinMs` (10 s by default) and answers
  `store-in-use`; it never opens beside a live writer. The page answers
  `open-failed` with that error and lets the owner lock go.
- **Readers** take all three shared: they share with each other, wait for
  (never steal from) an owner's worker, and an owner's worker steals the
  writer lock from theirs (each reader's worker then stops, as above).

The page lock alone did not suffice (round one): a page that lost it
terminated its worker only when its own code ran. The worker locks alone
would not suffice either: they decide nothing about who should own, and a
second tab's open would steal the store from a working owner with no
hand-over. The page lock says who; the worker locks make the loser stop
and the winner wait for it.

### The helper

`openOwned({ params, newClient, takeOver?, handOver?, decideWithinMs?, closeWithinMs? })`
takes the owner lock, then makes the client, then opens; and keeps the
order of every way out:

```js
import { openOwned } from "chat-crypto";
const newClient = (guard) => new CryptoWorkerClient({ spawn, transport: guard(transport) });
const r = await openOwned({ params, newClient });
switch (r.status) {
    case "opened":      // use r.store.port; watch r.store.ended
    case "held":        // r.holder: "owner" | "readers" | "this-context" | "unknown"
    case "declined":    // the other tab kept it
    case "unsupported": // refuse chat (r.missing)
    case "open-failed": // the lock was taken, the open failed, the lock let go; r.error is the open's
}
// "Use here":
await openOwned({ params, newClient, takeOver: { answerWithinMs: 5_000, releaseWithinMs: 30_000 } });
```

And in the worker:

```js
serveCryptoPort(self, (transport) => withStoreLocks(new WasmCrypto({ binding, transport })));
```

**The worker locks are required.** In a browser worker (a
`WorkerGlobalScope`), `serveCryptoPort` answers `open` of a stored store
(one with a `storeName`) and `destroy` of one `store-unavailable` unless
the port it serves came from `withStoreLocks`. The named opt-out,
`serveCryptoPort(self, makePort, { storesWithoutLocks: true })`, is for
tests and for hosts where nothing else can open the store. Memory stores
(`storeName: null`) are exempt: nothing else can see them. Outside a
browser worker (Node, a native bridge) nothing is required. Adding
`withStoreLocks` changed no wire type or error code, so `PROTOCOL_VERSION`
stayed at 6 at the time (subsequent additions bumped it to 7, below). The Chrome suite's
own workers (`test/chrome/worker.mjs`) open stored stores in real workers,
and some run two workers on one store to test the driver alone, so they
needed the opt-out (the owner-lock tabs use the wrapper).

`newClient` is called only once the lock is held, and again (a new
worker) if a failed hand-over must reopen the store after its worker was
terminated. It **must** pass its transport through the `guard` it
receives: `openOwned` checks that `newClient` called it, and otherwise
terminates the client, lets the lock go and answers `open-failed`
(`invalid-argument`). A factory that calls the guard but then hands the
client another transport is not detected. The guarded transport sends
nothing once this context no longer owns the store, and its refusal is
not retryable.

`r.store.port` is the port to use. It refuses `open`, `close`, `destroy`
and `recreate` (`invalid-argument`): use the store's own `close()`,
`destroy()` and `recreate()`, which run under the lock and in turn with
each other and with a hand-over. Once the hold ends every call answers
`not-open`. `r.store.status()` is `owned`, `handing-over` or `ended`.
`r.store.ended` settles with why the hold ended: `closed`, `destroyed`,
`handed-over`, `hand-over-failed` (below), `stolen`, `context-ending` (the
page is unloading) or `failed` (the platform failed the lock).

`destroyStore(storeName, newClient)`, `takeOverAndDestroy(storeName, { newClient, takeOver })`
and `openReader({ params, newClient })` are the other entry points;
`ownershipSupport()` is the feature check; `OwnershipEnv` makes every
platform object injectable. The rules themselves (`StoreOwnership`,
`WorkerStoreLocks`) are internal.

### Hand-over ("Use here")

Messages carry `v` (`OWNERSHIP_PROTOCOL_VERSION`, 3). A `release` also
carries `reason`: `"use-here"` (from `openOwned`'s `takeOver`) or
`"sign-out"` (from `takeOverAndDestroy`). The owner's `handOver` sees it as
`{ id, reason }`. The requester takes
its request lock (`chat-crypto-store-request:<store>:<id>`), joins the
owner lock's queue (so the lock comes straight to it when let go), asks on
the channel who holds the store, and asks that holder, by its tenure (a
random id per hold), to hand over:

1. **The request is checked.** The owner acts only while the requester's
   request lock is held AND that same context (`clientId` in
   `navigator.locks.query()`) waits in the owner lock's queue. A forged
   release, a replayed one, or one whose requester died closes nothing; an
   unrelated context waiting in the queue is not taken for the requester.
2. **Busy.** While one request is served, others are answered `busy`: they
   read `held` at once, instead of waiting out their bounds.
3. **The decision.** `handOver` (default yes). A synchronous answer goes
   back at once. A promise makes the owner post `deciding` (with its bound,
   `decideWithinMs`, 30 s by default) at once: the requester then waits for
   the decision up to that bound (capped by its own `decideWithinMs`,
   default `DEFAULT_DECIDE_WITHIN_MS`) plus `answerWithinMs`. An owner
   still deciding at that cap is alive and has not said yes: the answer is
   `held`, never a steal. No answer within the owner's bound is a no:
   `declined`. The first check (step 1) comes before the prompt, so a
   forged request never makes the owner prompt or post `deciding`.
4. **Accepted.** The owner checks the requester still waits, posts
   `accepted` with its close bound (`closeWithinMs`, 10 s by default), and
   refuses every port call (`not-open`, saying a hand-over is in progress;
   `status()` is `handing-over`). The requester waits for the lock
   `max(releaseWithinMs, min(closeWithinMs, releaseWithinMs) + RELEASE_MARGIN_MS)`:
   the owner's close bound plus 2 s, capped at the requester's own
   `releaseWithinMs` plus 2 s, so a forged `accepted` carrying an hour
   cannot stall it. Past that wait the answer is `held`: an owner that
   accepted is never stolen from.
5. **Close, then release.** The owner closes the store, bounded by
   `closeWithinMs`; past it the worker is terminated (one whose close does
   not answer cannot be trusted to have stopped writing). The calls in
   flight end without an answer kept: `not-open` ("Closing while calls
   wait"), or `module-stopped` if the worker was terminated first. A sync
   among them is fed again by the next owner from the same position ("A
   stop in the middle").
6. **The requester still there?** If it died meanwhile, the owner opens the
   store again and keeps the lock: on the same worker, or, if it was
   terminated, on a NEW client (`newClient` again). If that open fails, the
   owner lets the lock go and `ended` settles `hand-over-failed`: nobody has
   the store; offer to open it here.
7. Otherwise it lets the lock go, then terminates its worker. The lock
   goes to the head of the queue, which opens from the store.

Every bound (`answerWithinMs`, `releaseWithinMs`, `decideWithinMs`,
`closeWithinMs`, and the worker's `previousWriterWithinMs`) must be from
`MIN_BOUND_MS` (100 ms) to `MAX_BOUND_MS` (3 600 000 ms, one hour), or a
`RangeError` is thrown. A bound of 0 would steal from every owner before it
could answer: browsers fire a 0 ms timer on the next turn. One hour is the
most a message carries (the parser drops more). A larger bound would have
the owner's `accepted` dropped and the requester steal while the owner
closes. A browser timer also takes its delay as a signed 32-bit integer,
so 2^31 ms or more fires at once. The test double's clock wraps the same
way.

**Protocol versions.** A change to these messages bumps
`OWNERSHIP_PROTOCOL_VERSION`. A page ignores messages of another version,
so between pages of mixed versions "Use here" gets no answer and falls
back to a steal. The **worker** lock names (`chat-crypto-store-writer:`,
`chat-crypto-store-alive:`) never change with it: they are what keeps a
new worker from opening beside an old one across mixed builds.

**Forged replies.** Any script of the origin can post on the channel. A
forged `here`, `deciding`, `declined`, `busy` or `accepted` for a
requester's id can make a "Use here" answer `held` or `declined`, or wait
out its bounds. It cannot make an owner close (step 1), and a script that
can post there could take the lock itself, so this is minor.

### Steal

A holder that does not answer within `answerWithinMs` loses the owner lock
to `navigator.locks.request(name, { steal: true })`. Before stealing for
an unanswered request, the requester asks again who holds the store: an
owner that handed over to someone else meanwhile could not answer, and
the new owner is not stolen from (`held`). Only an owner that did not
answer the release at all is stolen from. One that answered `deciding` or
`accepted` in this request is not: past its wait (step 3 or 4) the answer
is `held`. Readers do not hand over: an owner's "Use here" gives them
`releaseWithinMs`, then steals.

On a steal the old page, when its code runs, sees its lock request reject
(`stolen`): synchronously it refuses every call of the old port and
terminates its worker. But the old page may not run for a long time
(that is why it did not answer); the old WORKER stops by itself as soon as
the new owner's worker steals the writer lock, and the new owner's machine
is made only once the old worker is gone (the alive lock). The steal
itself waits for nothing (round one's `stopped` message and
`previousStopped` are gone: a page that could not answer could not say it
stopped either, and the worker locks now give the guarantee).

### What is and is not guaranteed

Guaranteed, where Web Locks behave as specified (Chrome measured; Firefox
and WebKit not run):

- **No two machines.** A full machine is made only after every previous
  worker on the store is gone (its alive lock let go by its realm ending,
  or by a clean close).
- **No write by a stale worker after its loss.** Its loss is its own task;
  from then on it refuses every call, and it calls `self.close()`, so no
  later task runs. In Chrome, across 10 runs of seat A's case (page blocked
  6 s and 20 s, 6 000 calls queued in the worker), an observer that
  survives `self.close()` (synchronous XHR from the worker to the test
  server) saw the old worker make 0 transactions, 0 commits and post 0 `ok`
  results after its loss, and commit 0 after the new owner's open began.
- **No result the old page must not act on.** A call in flight at the
  loss is answered `not-open` by the worker itself. Every `ok` the owned
  port returns, except `health`, is confirmed first: decrypted plaintext,
  ciphertext, `prepareRoom`'s outcome, verification codes and exported or
  derived material. The page checks in `navigator.locks.query()` that this
  context still holds the owner lock, in its own mode, under the
  `clientId` it learned at acquire. If not, the answer is `not-open`. If
  `query()` throws, or does not answer within the store's `closeWithinMs`,
  nothing is confirmed (fail closed). That answer is `not-open` with its
  own message, so `isOwnershipUnknown(error)` tells it apart from a loss.
  The hold has NOT ended and `status()` stays `owned`: retry the call, and
  if it keeps failing, close the store and open it again. A hold whose
  `clientId` could not be read when the lock came is refused at once:
  `openOwned` answers `open-failed` (`store-unavailable`), lets the lock
  go and starts no worker. Confirms waiting together share one `query()`,
  always one started after their answers came. The client's transport,
  through `guard`, sends nothing (key-share requests, uploads) unless the
  same check passes. In Chrome, no `ok` of any kind reached the old page
  after its worker's loss in any run, and the page refused `ok` encrypts
  that a lockless worker did post (step 4e).

Not guaranteed:

- A request already on the network at the loss. The guard confirms before
  it sends; a request that passed it (seat A saw a key upload pass the
  guard) can reach the server after the loss. The server's own rules (one
  upload per key, to-device ids) bound what that does.
- An answer that passed its confirm just before the loss can reach the
  caller after it (the window is one `query()`). Stop acting on answers
  once `ended` settles.
- What the old worker wrote BEFORE its loss is kept: the steal is a steal
  of the store, not a rollback. IndexedDB orders a transaction the old
  worker made before the new worker's on the same object stores.
- A worker that never runs again (frozen for good) keeps the store: every
  new owner answers `store-in-use` until the tab is closed or discarded
  (which ends its realm and lets the alive lock go). The requester's steal
  of the owner lock has already happened by then, so a frozen tab that
  wakes ends `stolen`, although the failed takeover (`open-failed`) left
  nobody owning the store. The UI must not read `stolen` as "another tab
  has it now" (see the duties below).
- A tab that ignores the lock (a bug, an old build).

### What the generation check still backstops

Only the last case: a context that writes without the locks. The
binding's compare-and-swap refuses every account write of a stale machine
that does not follow the stored one, so a first message is never accepted
twice and no prekey is spent twice. It does not cover the rest: Olm
sessions, inbound room keys (added, so harmless), the outbound room key a
stale machine could write back (a later reload of the new owner could
then reuse a message index), and the driver's own storage (replay
records, the sync position, the dedupe window). That is why the locks,
and not the check, are the rule. A frozen tab whose worker runs again
before its page no longer reaches it: the worker hears the steal first
and stops.

### Readers

A decrypt-only reader takes the owner lock shared (`openReader`), and its
worker the writer and alive locks shared: readers share with each other,
are admitted only while no owner holds the store, and an owner only while
no reader is open. So a reader's open (which rewrites the marker in the
crypto store, and in one rare case saves the account: "Two processes on
one store") never overlaps an owner's open, its machine's construction or
a `destroy()`. A reader cannot `destroy()` (`read-only`). The other design
(readers beside a running owner) was not chosen: the web client has no
decrypt-only process (the owner tab shows what arrives). A native
notification extension beside the running app is S7's, with its own lock.

### Destroy and sign-out

An owner deletes its store with `r.store.destroy()`, under its lock.
`destroyStore(storeName, newClient)` from a context that does not have the
store takes the lock if it is free and deletes (its worker takes the
worker locks too, so never beside a live writer); held, it answers `held`
and deletes nothing. A worker that has one store open refuses to delete
another (`already-open`): it would do so without that store's locks.
`takeOverAndDestroy(storeName, { newClient, takeOver })` is sign-out from
a tab that does not own the store: "Use here" with `reason: "sign-out"`
(a steal if the owner does not answer), then the delete under the lock.

**When the owner declines a sign-out.** An owner that answers no keeps
the store, and `takeOverAndDestroy` answers `declined`. The contract:
sign-out is also broadcast by the app (its own channel), and **the owner
tab destroys its own store on that broadcast** (`r.store.destroy()`). Its
`handOver` sees `reason: "sign-out"` and should answer yes, or start that
destroy itself. A tab that keeps a signed-out store is a bug.

### Unsupported

Without `navigator.locks` or `BroadcastChannel` (`ownershipSupport()`),
nothing is opened and no worker started: `unsupported`, with what is
missing. A worker without `navigator.locks` refuses to open a stored store
(`store-unavailable`). The web client then refuses chat (design H9).

### Scope and limits

A Web Lock and a `BroadcastChannel` are scoped like IndexedDB: per origin
and storage partition. The lock's scope is therefore exactly the store's:
two tabs in different partitions have different stores (and locks). That
private windows and partitioned third-party frames get their own is
reasoned from the specifications, not tested. Not run either: Firefox and
WebKit (what must run there: `test/chrome/tabs-runner.mjs`'s steps,
including seat A's busy page, the frozen tab and the paused worker, on
each engine's DevTools or WebDriver equivalent), and tab discard (a
discarded tab's realm ends, which lets its locks go; untested).

### What the web client must do

- Check `ownershipSupport()` first; serve the worker's port through
  `withStoreLocks`.
- Open only through `openOwned` (or `openReader`), with a `newClient` that
  makes a new `CryptoWorkerClient` each time and passes `guard` to its
  transport.
- `held` by `owner` or `readers`: show "Chat is open in another tab" with
  "Use here", which calls `openOwned` again with `takeOver`. `held` by
  `this-context`: this page already has the store; use the store it has
  (a second open is a bug). `held` by `unknown`: the lock manager could
  not be read; offer to try again.
- `held` after "Use here" also says why, in `while`, when the owner did
  answer: `busy` (it is serving another tab's request), `deciding` (it is
  still asking its user, past this tab's `decideWithinMs`), or `closing`
  (it accepted, but the lock did not come within the wait). With no
  `while`, the owner did not ask, or a newer owner answered. This field
  lives in the local result only; nothing on the channel changed.
- `declined`: say that the other tab kept the chat.
- `open-failed`: the lock was released again. With `store-in-use`, a
  frozen or stuck tab still has the store's worker: say "Chat is still
  running in another tab: switch to it or close it, then try again", and
  offer to try again. Do not say another tab took the chat: nobody owns
  it now. The stuck tab, once it runs again, ends `stolen`, though no tab
  may have opened the store since. Its notice should offer to open it here
  rather than claim another tab has it. Otherwise handle `r.error` as an
  open's error ("Opening").
- While `status()` is `handing-over`, calls answer `not-open` for now:
  wait for `ended`; it may still settle with the store kept (the requester
  went away), and `status()` goes back to `owned`.
- When `ended` settles with `handed-over`, `stolen`, `context-ending` or
  `failed`: stop the sync loop, abort the transport's requests, drop any
  answer read after it, and show the notice; never retry with the old
  port. `hand-over-failed`: nobody has the store; offer to open it here.
- `handOver`: answer `false` to keep the store. A promise is bounded by
  `decideWithinMs`; the requester waits for it.
- Sign-out from a tab that does not own the store: `takeOverAndDestroy`,
  and the app's sign-out broadcast, on which the owner tab destroys its
  own store (above). `handOver` with `reason: "sign-out"`: answer yes.
- Handle every `OwnershipEnd` (the consumer fixture's exhaustive `switch`,
  `test/consumer/consumer.ts`, is the pattern).

**What the web app must change** (it cannot be done in this package):

- Its crypto worker (`frontend/src/app/lib/chat/crypto.worker.ts`) serves
  `withStoreLocks(new WasmCrypto({ binding, transport }))`, imported from
  the worker-protocol entry. Once this release is copied in, the bare port
  it serves today answers `store-unavailable` to a stored store.
- Its session module imports `openOwned` (and the rest above) from the
  main entry. The web app's architecture rule
  (`frontend/src/__tests__/architecture.test.ts`, rule 4) lets only the
  worker entry import the vendored release at run time. It must be widened
  to admit the session module's import of the main entry.

**The device secret** (design C.1; decided here). The secret stays off the
page, with no protocol change. The page opens with `passphrase: null`, and
the worker fills it in before the driver sees the call. The web app's
worker wraps the driver's port *inside* `withStoreLocks`, so this runs
under the store's worker locks:

```js
serveCryptoPort(self, (transport) => withStoreLocks(withDeviceSecret(new WasmCrypto({ binding, transport }))));
```

`withDeviceSecret` is the web app's (a few lines in its worker module, not
this package's), and does the following:

- `open(params)` with a `storeName`: refuse a non-null `passphrase` from
  the page (`invalid-argument`): the page never holds the secret, so one
  arriving is a bug or a page trying to choose it. Then read the secret
  from IndexedDB `<storeName>::device-secret`.
- **The store is new** only when none of its databases exist: neither the
  secret's database nor any `<storeName>::*` database of the store
  (`indexedDB.databases()`, read under the worker locks). Only then
  generate 32 bytes with `crypto.getRandomValues`, encode them as unpadded
  base64url, and write them before the first `open`. Then call the inner
  `open` with `{ ...params, passphrase: secret }`. A store that exists
  without its secret (cleared in part) is never given a new one: open
  nothing, and answer as for a lost device (`wrong-passphrase` would follow
  otherwise). If the read fails, open nothing.
- `destroy(storeName)`: delete that database after the inner `destroy`
  succeeds.
- Pass every other method through.

The secret never crosses the worker boundary: the protocol carries the
page's `null`. Inside `withStoreLocks`, a second tab's worker cannot race
the first secret's write.

What this does and does not protect: the secret is at rest in IndexedDB
beside the store it unlocks, and **any script of the origin can read it
from there**. Keeping it off the page keeps it out of the protocol's
messages and out of page memory (logs, crash reports, a page-side bug
that echoes parameters). It does not protect against same-origin code, nor
against anyone who can read the browser profile. That is the browser
limit design C.1 states.

**Without the lock** (the Chrome test's control, two tabs opening one
store directly, with no worker locks either): both machines open
(`store-in-use` is per realm), both write the one crypto store, and the
next syncs of both answer `sync-out-of-order`: the two drivers share one
stored sync position, and each one's release moved it under the other.
The binding's generation check redoes a refused account write inside the
machine, so the syncs before that answered `ok` on both sides: nothing at
the port says that two writers are racing.

Tests: `test/ownership.test.ts` (every rule of both layers with its
control, on a double of Web Locks and `BroadcastChannel` in
`test/support/web-locks.ts` whose contexts can be blocked, killed or
closed and which can drop, hold back and reorder messages and steal
notices; pages and their workers are separate contexts with their own
lock holders, `test/support/owner-rig.ts`) and `test/chrome/tabs-runner.mjs`
(several real tabs in headless Chrome, on the real binding and IndexedDB:
seat A's busy page ×10, a frozen tab, a paused worker with a responsive
and with a busy page, and the control of two tabs and no lock).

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
`store-incomplete`. The rules run on Node with a double of IndexedDB
(`test/idb-storage.test.ts`) and in Chrome.

The order of the two marker writes is pinned: written the other way, a
stop between them would leave the unsealed marker without the sealed one,
and the right passphrase would read `wrong-passphrase` for good. Written
sealed first, a stop between them leaves a store the right passphrase
opens (and completes). Two limits remain:

- **The marker window.** In that same gap (the sealed marker written, the
  unsealed one not, and the machine's store not made yet), an open with a
  *wrong* passphrase finds nothing it can tell apart from a new store, and
  makes one under that passphrase. Nothing is lost (the store held only
  the marker), but the device's store is then sealed under the wrong
  passphrase. The passphrase is the device's own random secret, so this
  needs both a stop in a gap of two writes and a caller bug.
- **Stores from before protocol version 4 are unsupported.** They have no
  unsealed marker, so a wrong passphrase on one reads as `store-incomplete`,
  whose answer is `destroy()`. This is safe because no such store exists
  outside this package's tests: nothing using the package has shipped.

`destroy()` is idempotent, and works after the module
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

### Every sync goes to the machine, quiet or not

A sync with no to-device event, no changed device list and the same key
counts as the last one still goes to the machine, which writes its
account. The driver does not skip it, because it cannot tell from outside
the machine that nothing is due at that sync:

- held messages are released or expire (after 60 s) only at a sync, and
  a sync with no to-device event can create a hold: the machine retries a
  first message it kept (up to three times in one process, for up to 24 h
  across restarts) at each sync, and a retry can be held. The binding
  shows neither the holds nor the kept messages, so a skip could delay a
  release past its 60 s;
- the binding counts syncs while keys wait for upload
  (`waitingReports`), and `upload-stuck` is read from that count;
- prekey upkeep that falls due with time (a used reusable key replaced
  within an hour, the 7-day expiry) runs at a sync.

A rule built on the machine's current constants (no skip for some syncs
and 60 s after any sync with events) would hold only as long as those
constants and the one-retry-per-sync behaviour do, which nothing in the
binding states or checks. What it would save is small: a quiet sync takes
about 12 ms in headless Chrome on IndexedDB, 7 ms of it in the machine,
and about 62 ms (35 ms in the machine) at 6x CPU throttling
(`node test/chrome/run.mjs --measure --quiet [--throttle=6]`), once per
long-poll (typically 30 s).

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
the writes). The bounds are tested by behaviour at small configured
values (20 held events stop normally and 25 are `sync-unprocessable`; a
byte bound of 8 KiB ends a sync of forty 1 KiB events), and a driver
given no limits is checked to hold the default of 50,000.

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

## Closing while calls wait

`close()`, `recreate()` and a store deleted under the port end the open:
every call still waiting from it (on the network, the machine or
storage) stops at its next wait and answers `not-open` ("the store was
closed while this call ran"), and nothing of it reaches the next open,
even one of another user on the same instance. An open is a session: its
machine, its storage and the answers to its requests are bound to it, the
queues it started (the identity turn, the request drain, a room's shares)
run a queued step only in the open it was queued in, and a `finally` that
clears a flag clears only its own open's. The next open never waits for
anything of the last one. The rule for new code in the driver: every wait
in an operation is on the open's core, storage or transport, or goes
through `bound()`. An open that ends while its machine is being made
closes that machine itself and never puts it in place of the next
open's; an open whose own first drain is cut short answers `not-open`
rather than opened.

The request loop takes the operation's own core (`flush`,
`sendAndMark`, `prekeyHealthNow`): each checks at its start that this
core's open is the current one, so a new caller cannot send for an ended
open by forgetting a check of its own.

Most of these guards have a test that fails without them (see the rules
table), because a step after a wait reaches the instance's current
storage and state, which by then may belong to the next open. Some are
kept although another guard covers them today, each with a comment in
the code that says so; no test can fail without one of these alone:

- the start checks in `sendAndMark` and `transportSend`, and the core
  that `flush`, `sendAndMark` and `prekeyHealthNow` take as a parameter
  rather than read from the instance: every caller reaches them only
  after a wait bound to its open, so they are defence in depth for a
  future caller;
- the lifecycle turn and session check around the drop after an open's
  first operation fails (only a current open's failure gets there);
- in an open's part of the lifecycle turn: its number taken before its
  first wait, the checks after its storage opened, its keys were derived
  and its storage was read, and its closing of a storage connection not
  yet in place. With lifecycle calls taking turns, nothing can end an
  open before its storage is in place (a deleted store is seen only
  through it).

### What belongs to an open

Everything the driver keeps for an open (its machine and storage, the
sync state, the request loop's state, the verification flows and
snapshots, the key counts, the events not yet taken) is reset in one
place, `resetOpenState`, when the open ends. Events not taken by then are
dropped: the next open, of the same user or another, starts with none. A
test walks the instance's own fields and fails on one that is neither
reset there nor named as the instance's own (fixed options, the open's
number, the parameters `recreate()` reopens, a stopped module, a deleted
store until `close()`, a failed sync that `recreate()` must feed again).

### Lifecycle calls overlapping

`open`, `close`, `destroy` and `recreate` run one at a time per instance,
in call order. The worker runs calls as they arrive, so the order must
hold on the way there too: `CryptoWorkerClient` posts its lifecycle calls
in the order they were made (each after the one before it has posted,
a destroy's own health check included, not after its answer), and every
pair below answers the same through the worker as in process. An
open's part in that order ends when its machine is in place; its first drain and identity check run after it,
as its first operation, which a later lifecycle call ends rather than
waits for. An open takes its number before its first wait; one that finds
itself ended at any wait closes the storage connection and machine it
made and removes its realm entry, and answers `not-open`.

| First call (held at any of its waits) | Second call | First answers | Second answers | Afterwards |
|---|---|---|---|---|
| `open(A)` | `open(B)` | ok | `already-open` (it waited) | A open; one machine, one connection; B never marked open |
| `open(A)` | `close()` | `not-open` | ok (it waited, then ended the open) | nothing open, nothing left |
| `open(A)` | `destroy(A)` | `not-open` | ok (it waited, ended the open, deleted A) | no store A; a later open makes a new one |
| `open(A)` | `recreate()` | `not-open` | ok (it waited, ended the open, opened A again) | one machine, one connection |
| `destroy(A)` | `open(A)` | ok | ok (it waited: a new store A) | the new store only |
| `recreate()` | `open(A)` | ok | `already-open` (it waited) | A open; one machine, one connection |
| `recreate()` | `recreate()` | `not-open` | ok (it waited, ended the first's open, opened again) | one machine, one connection |
| `close()` | `close()` | ok | `not-open` (nothing is open) | nothing open |

Tests: "lifecycle calls on one instance…" in `test/rules.test.ts` holds the
first call at each of an open's waits (its storage opening, a storage
read, its machine being made, the identity restore), and destroy and
close at theirs, with controls that take the lifecycle turn away (and,
for destroy and recreate, the open's own number too, since either alone
keeps them right). `test/protocol.test.ts` checks every row through
`CryptoWorkerClient`, by a MessageChannel and by the JSON channel (control:
a destroy whose health check is not ordered lets a later open overtake
it). The Chrome page checks open + destroy and open + recreate on real
IndexedDB.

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
`WasmCore`, the worker protocol, `StoreOwnership` (`src/ownership.ts`) or `WorkerStoreLocks` (`src/worker-protocol/store-locks.ts`). Each has a test that runs a control (a
subclass with that method's rule taken out, or the limit set to the unsafe
value) and requires the same check to fail; the report prints what the
control broke.

A test that waits for a step that never comes fails on its own, by an
event and not a clock: `test/support/bounded.ts` watches for the moment
nothing is left to run (no timer, immediate, socket, port or WebCrypto
call of anyone else's) and fails the test then, instead of leaving the
runner to cancel it and every test after it. Waits that are meant to be
seen not to end ("the bootstrap waited for the check", "the open did not
wait for the old request") use the same signal rather than a count of
turns. Each test also has its own time limit, 10 minutes, reported under
its name; the file limit is an hour, for a loaded machine.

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
| The device acts only on an identity the server holds: one row per method | `UNACCEPTED_IDENTITY_POLICY`, `gated` | "the device acts only on an identity the server holds…": the table against the test's own copy, every method refused or allowed as its row says, refusals reaching neither machine nor transport, a method with no row refused; "closed, the port answers not-open…" |
| The identity record written before the upload, read again at open and after each sync | `keepOwnIdentity`, `checkOwnIdentity`, `setUpIdentity` | "the record survives a restart…"; "reopened while the server cannot be read…"; "an upload accepted whose answer was lost…"; "identity keys that arrive from another device…"; Chrome reload |
| An unaccepted identity reported not verified and not trusted | `crossSigningNow`, `identityNow` | "an identity the server does not hold: reported not verified…" (the record not kept in memory) |
| The bootstrap sends the same keys, never a second identity | `setUpIdentity`, `CryptoCore.bootstrapCrossSigning` | "the bootstrap again sends the same keys…" (and none once accepted); probes (d); Chrome |
| No signature upload while unaccepted | `flushNow` | "while the identity is not accepted, the request loop never sends a signature upload…" (the record not kept in memory) |
| Never uploaded over another identity; the machine moved to it, checked | `setUpIdentity`, `checkOwnIdentity` | "another of our devices set up an identity first…"; probes (e) |
| No identity reset in the live machine: the binding's bootstrap only ever called with `false` | `WasmCore.bootstrapCrossSigning` | `architecture.test.ts` "the binding's bootstrap is reached only by the exact call with false" and its control (every other form) |
| The check and the bootstrap take turns | `inIdentityTurn` | "a bootstrap accepted while a sync's check reads the server…" (with a control without the turns); probes (g) |
| A bootstrap reads the server before uploading keys not known accepted | `setUpIdentity` | "an upload delivered whose answer was lost, then a server demanding interactive auth…"; probes (f) |
| A failed check at open: open succeeds, keys held not accepted | `open` | "open survives a failure inside the own-identity check…" (the network, storage) |
| Never uploaded over another identity, never blind | `setUpIdentity`, `settleWithServer` | "the bootstrap with the machine still holding its keys…" (with a control); "the bootstrap whose read of the server fails uploads nothing…"; probes (h), (i) |
| The gate restored before open flushes or admits a call | `restoreOwnIdentity` | "open restores the gate from the record…" (with a control without the restore) |
| Interactive auth on an identity upload is a failure, never answered | `transport.ts`, the caller's duties | "an identity upload carries no hint of interactive auth…"; probe (i) (the test homeserver demands it by default) |
| The own-keys answer is untrusted | `serverMaster` | "the own-keys answer is untrusted…" |
| Replay records under the store's own digest key | `open` (`ReplayGuard`) | "the driver's replay records use the store's own digest key…" |
| An operation of an ended open stops and writes nothing to the next | `sessionCore`, `GuardedStorage`, `transportSend`, `afterQueue`, `bound`, `dropInstance` (`flush`/`sendAndMark`/`prekeyHealthNow` taking the operation's core is defence in depth: see "Closing while calls wait") | "an open that ended…": the bootstrap held at its upload (the next open answers at once), a different user opened in between (control: the answer unbound), a held sync, a key upload's late answer; held inside the machine and at a storage read with another user opened after; closed with nothing opened after (a bootstrap, a sync in its digest, the open's own drain); a queued step (control: the same open); "each remaining guard on its own": a bootstrap waiting for an upload, a queued drain, the release write's failure, a failing machine call, a room's share, a request id in flight; probe (j) |
| Lifecycle calls run one at a time; an open that ends part way closes what it made | `inLifecycle`, `openLocal`, `openAlive` | "lifecycle calls on one instance…": each overlapping pair at each wait (control: no turn, and for destroy and recreate no open number either); Chrome: open + destroy, open + recreate |
| Nothing of one open reaches the next | `resetOpenState` | "nothing of one open reaches the next…": the field walk (control: a field left out), events dropped, flows, key counts (each with a control) |
| The identity record is written before a bootstrap's first request | `setUpIdentity` | "the identity record is written before the first request…" |
| No room event of the machine's reaches the transport (no plaintext into an encrypted room) | `refusedRequest` (`sendAndMark`) | "a room event the machine hands out…" (control: sent as given; also reported apart from failures, and counted once per id in `health()`); through the worker, "health carries the refused room events"; the real-binding verification between two users captures every request, and its `health()` counts none |
| Keys held and no record: shut by default at open | `restoreOwnIdentity` | "keys held and no record at all…" (controls: the missing record read as accepted, and as none) |
| The server read immediately before the identity upload | `setUpIdentity` | "another identity that appears while the device keys upload…" |
| A genuine change of our own identity is an event | `checkIdentities` | "a genuine change of our own identity…" |
| A failed request named in `transport-failed`, with a fixed message | `TransportFailure` | "a transport failure's own text never reaches an answer…" (every path: queries, uploads, the identity upload) |
| The markers written sealed first, then unsealed | `open` | "the markers are written sealed first…" (a stop between the two) |
| A wrong passphrase is `wrong-passphrase` and writes nothing | `open` (`PRESENT_KEY`) | "the driver's storage is sealed…"; `idb-storage.test.ts` "a store opened before is reopened…"; Chrome (driver database read before and after) |
| An interrupted first open is retried | `open` (markers before the machine) | "a first open stopped after the machine made its store…"; `idb-storage.test.ts`; Chrome |
| An omitted in-flight event carried again is fed and counted once | `feedSync` (`returned`) | "an event left out at a stop and carried again…" (both orders) |
| Default bounds pinned by behaviour | `DEFAULT_LIMITS` | "the default bound on stops from any cause…"; "a driver given no limits holds at most the default 50,000…"; at small configured values, "the bound on events held…" (no event bound) and "the bytes held… are bounded too" (no byte bound) |
| Drop details stored bounded at the trapped-drop site; release clears stop counts and chunks | `feedSync`, `releaseSync` | "a trapped drop stores at most 32 details…"; "release clears the stop counts…" (both read storage) |
| The isolation record written only when it changed | `keepProgress` | "the isolation record is written only when it changed…" |
| A sync's digest is canonical | `syncDigest` | "a sync's digest is of its canonical JSON…" |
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
| One owner per store across contexts: taken before the worker starts, never queued, `held` at once | `StoreOwnership.lockMode`, `waitWhenHeld`, `lockBeforeOpen` | `ownership.test.ts` "one owner: a second context reads `held` at once, makes no worker…" (controls: queued; the owner's lock shared; no lock); Chrome 1, and the control 9 (two tabs, no lock: two machines, both writing) |
| No lock, no chat, no worker | `StoreOwnership.support` | "unsupported: …nothing is opened and no worker is made" (no detection) |
| A hand-over closes the store, then releases the lock | `handOverSteps` | "a hand-over: the owner stops its calls, closes, and only then releases…" (released first; the old port not refused); "a hand-over during a sync…" (released first); Chrome 2, 3 |
| The owner's answer is followed | `handOverAgreed` | "a declined hand-over…" (answer ignored) |
| A deciding owner is waited for, never stolen from; its decision is bounded | `waitForDecision`, `boundDecision` | "an owner still deciding is not stolen from…" (no wait; unbounded) |
| The requester waits the owner's close bound, capped at its own `releaseWithinMs`, plus a margin; exactly | `waitForOwnersClose`, `capReceivedBound` | "an owner that accepted is waited for…" (the close bound ignored; not capped); Chrome 4e (margin) |
| An owner that accepted is never stolen from | `stealAfterAccepted` | "an owner that accepted is waited for…" (a steal after accepted) |
| An owner still deciding at the requester's cap: `held`, never a steal; exactly | `holdWhileDeciding`, `capReceivedBound` | "an owner still deciding at the requester's own cap…" (a steal; the bound not capped); Chrome 4e |
| A forged request never reaches the owner's prompt | `checkRequesterFirst` | "a forged release…" (checked only after the prompt); Chrome 4e |
| Every bound from `MIN_BOUND_MS` to `MAX_BOUND_MS`; carried bounds and ids checked | `bound`, `parseOwnershipMessage` | "every bound over MAX_BOUND_MS…", "a malformed or foreign message is ignored" (mutations: no maximum; ids of any text) |
| Every `ok` but `health` confirmed before the page sees it; nothing confirmed without a `clientId` or with a failing `query()` | `confirmEveryResult`, `confirmWithoutClientId`, `Hold.confirm` | "every `ok` carrying plaintext or key material…" (only ciphertext; nothing confirmed); "an owner whose `clientId` could not be read…"; "query() throwing…"; Chrome 4b, 4e |
| A client whose transport skipped the guard is refused; the guard's refusal is final | `requireGuard` | "a client whose transport did not go through the guard…" (any client accepted); "the guard's refusal is final…" |
| A browser worker serves a stored store only through `withStoreLocks` (or the named opt-out) | `serveCryptoPort` | "serveCryptoPort in a browser worker…" (mutations: no check; port not marked; opt-out ignored); Chrome 4e (a bare worker) |
| The alive lock goes only with the realm, even when its teardown is slow | `WorkerStoreLocks.stopOnLoss` | "a stolen worker whose realm takes a while to end…" (alive lock let go at the loss; both let go) |
| A worker deletes another store only after closing its own | `refuseOtherStoreDestroy` | "a worker with one store open refuses to delete another…" |
| A confirm uses a query begun after its answer arrived; the hold re-checked after the query; the mode compared | `Hold.confirm`, `queryHeld` | "an answer that arrives while a query() runs…", "a hold that ends while its confirm's query runs…", "the confirm checks the lock's mode…" |
| A confirm the lock manager cannot answer (throws, or past the close bound) fails closed, told apart from a loss | `queryHeld`, `isOwnershipUnknown` | "query() throwing…", "a query() that never settles…" |
| A hold without a `clientId` is refused at open | `refuseUnidentified` | "an owner whose `clientId` could not be read is refused at open…" (opened with every ok refused) |
| One request served at a time, the others answered `busy`; then the next is served | `busyWhileHandingOver`, `resetAfterHandOver` | "two requesters racing…" (no busy answer); "after one hand-over request is served, the owner serves the next" (never reset) |
| A stale WORKER stops by itself at the steal: no call after, its calls in flight answered `not-open`, the new machine only once it is gone | `WorkerStoreLocks.writerOptions`, `failInFlight`, `stopOnLoss` | "a busy page with a live worker (seat A's case): the old worker stops by itself…" (no worker lock; calls in flight not failed; not stopped; the writer lock waited for, not stolen); Chrome 4, 4b ×10 |
| A worker that cannot stop keeps the store: the new open answers `store-in-use` | `WorkerStoreLocks.waitForPreviousWorker` | "an old worker that cannot stop (hung, or frozen with its tab)…" (no wait); Chrome 4c, 4d |
| No ciphertext or send from a page that lost the store | `confirmBeforeSending` (the owned port and `guard`) | "a busy page with a live worker (seat A's case): the page side refuses ciphertext and key shares…" (not confirmed; the page's side not stopped); Chrome 4b |
| On a loss the page stops its worker at once | `stopOnLoss` | "a context being unloaded…", "readers do not hand over…" (not stopped) |
| After a loss every call refused, `recreate()` too; lifecycle calls only through the owned store | `refuseAfterEnd` (`guardedPort`) | "after a loss, the old context never reaches the store again…" (not refused); "the port refuses open, close, destroy and recreate…" |
| Readers and an owner never at once | `lockMode` | "readers and an owner are never open at once…" (the owner's lock shared); Chrome 7 |
| Racing requesters: no steal from a new owner | `askAgainBeforeSteal` | "two requesters racing…" (no second ask) |
| A request is acted on only while its requester holds its request lock and waits in the queue (forged, stale or dead requesters close nothing) | `requesterWaiting` | "a requester that dies mid-hand-over…" (no check); "a forged release…" (any waiting context counts) |
| A request is for one hold only (its tenure) | `addressedToThisHold` | "a stale request cannot release a later owner…" (any tenure) |
| One hold of a store per context | `heldInThisContext` | "no deadlock when both sides call each other's operations" (not kept); "two holds of one store in one context…" |
| `destroy` under the lock: refused while another context owns or reads | `StoreOwnership.destroy`, `lockBeforeOpen` | "destroyStore() while another context owns or reads…" (no lock); "takeOverAndDestroy…"; Chrome 8 |
| Listed refused recipients never receive a key share or query | `checkRefusedUsers`, `setRefusedUsers`, `DriverOptions.refuseUsers`, `OpenParams.refuseUsers` | `rules.test.ts` "listed refused recipients…": predicate, open config, dynamic list, no user ids in message, zero requests, `userDevices` and `identityState` still allowed (control: no check); `integration.test.ts`; `fake-crypto.test.ts` |
| Discarding a room key forces a fresh outbound session on the next share | `discardRoomKey`, `WasmCore.discardRoomKey` | `rules.test.ts` "discarding a room key…" (serialized in room queue, writable, closed/stopped state); `wasm-core.test.ts`; `integration.test.ts` (next encrypt creates a new session and excludes removed members); `fake-crypto.test.ts` |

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
| Identity reset (a new identity when every device is lost) | Not sound inside the live machine: the machine moves to the new identity before the server accepts it, and what it computes on its own then runs against an identity nobody else has. It needs the new identity staged outside the machine, which needs binding support (`docs/staged-identity-reset.md`). Until then, a person who has lost every device cannot recover the account's chat identity from this client |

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
  mode, and only under the store's owner lock (`openOwned`, "The owner
  lock"), its worker serving the port through `withStoreLocks`; without
  Web Locks, chat is refused. A decrypt-only reader holds the same locks
  shared for the whole of its open. The answers to each of `openOwned`'s
  results and ends are listed under "What the web client must do".
- **The store errors**, and what the UI does for each:

  | Error | What happened | What the UI does |
  | --- | --- | --- |
  | `wrong-passphrase` (from `open`) | the passphrase given is not this store's; nothing was read or written | never `destroy()`: find the right passphrase (the device keeps it) and open again. It is a bug in the client, not a state of the store |
  | `store-incomplete` (from `open`) | a crypto store without its driver storage: a `destroy()` that did not finish | `destroy()` again, then sign in as a new device |
  | `store-unavailable` | recoverable: an open that timed out, another tab's upgrade, a connection the browser closed | `recreate()`, or close and open; do not delete anything |
  | `store-unavailable` from a decrypt-only `open` | the main process has not opened this store yet | wait for the main process to open it, then open again; not `recreate()` (nothing was open), and never delete |
  | `store-deleted` | the store's databases are gone (cleared site data) | close the port, `destroy()` what is left, and sign in again as a new device |

- **`own-identity-not-ready` with `reason: "identity-not-accepted"`**: this
  device's identity was made here and its upload has not been accepted
  ("The device acts only on an identity the server holds"). Keep the
  message being sent, say that the device is not set up yet, and offer
  `bootstrapCrossSigning` (it sends the same keys). Do not show the device
  or its identity as trusted. With `status: "verify-this-device"` instead,
  another of our devices made the identity: offer verification from it.
- **No device left.** A person who has lost every device (and so every
  copy of the identity's private keys) cannot recover the account's chat
  identity from this client: identity reset is not offered ("What the
  port does not offer"). Say so plainly rather than offer a way that does
  not exist.
- **`sync-unprocessable`** means start over with an initial sync
  ("Starting over"). After it, content may be lost uncounted (the held
  results cleared at the bound): retry decrypting the timeline's pending
  events.
- **`sync-failed`**: keep the old position and feed the same sync again
  (or a re-fetch from the same `since`); it resumes where it stopped.
  **`module-stopped`**: `recreate()`, then the same.
- **`possiblyProcessedToDevice`**, or **`droppedToDevice.refused` or
  `.trapped`**, above zero: what those events carried is lost to the
  client. Retry decrypting the timeline's pending events, and say that a
  verification in progress may need restarting ("Large syncs"). Log
  `droppedToDevice.details`.
- **A hang only the page timeout catches** costs up to about 96 minutes
  (sixteen stops × 360 s) before the event is dropped ("Large syncs"):
  say that syncing is held up rather than fail silently.
- **The transport's failures** reach the UI only as the fixed message of
  the request kind: the transport logs its own text itself, redacted.
- **Never complete interactive auth on `signing-keys-upload`.** A 401 with
  interactive-auth flows on that request is a failure to report
  (`{ ok: false, retryable: false }`), never a challenge to run: a
  homeserver asks for it only when the upload would replace the account's
  identity, and this package never asks for that. A transport that
  completed it (for example by following the backend's "Identity reset"
  flow in `docs/matrix-identity.md`) would turn an upload into a reset.
- **The transport never sends a room event for the port.** The request
  kinds it is handed are `keys-upload`, `keys-query`, `keys-claim`,
  `to-device`, `signature-upload` and `signing-keys-upload`. The
  `room-message` kind exists in the type (the binding has it) but carries
  no event type the port sends: the machine makes room events only for a
  verification in a room, as plaintext (`m.room.message` with
  `msgtype: m.key.verification.request`, then `m.key.verification.*`),
  and this port verifies over to-device only. `startVerification` asks
  for to-device requests (another user's device, or our own other
  devices), and nothing gives the machine a room's verification event
  (`receiveVerificationEvent` is outside the binding surface), so no
  in-room flow exists. The driver also refuses a `room-message` should
  one appear (`refusedRequest`), so a transport may refuse the kind
  outright. A refused room event is reported apart from failures to
  deliver: a drain's (and a sync's) `requests.refusedRoomEvents`, and in
  `health()` as `refusedRoomEvents`, counted once per request id since
  the store was opened. It is left unfinished in the machine, which
  hands it out again on every drain. The binding's only way to finish a
  request is `markRequestAsSent` with the server's answer; for a room
  event that answer names the event the server stored, and the flow of
  an in-room verification is named by that event. Marking it sent would
  tell the machine a verification request was delivered when nobody can
  see it, and leave a flow waiting on an event that does not exist, so
  it is not done. Cancelling the flow would not help either: the
  machine's cancel of an in-room flow is itself a plaintext room event.
  Observed with the real binding: a verification between two
  users sends `to-device` `m.key.verification.request`, `.ready`,
  `.start`, `.accept`, `.key`, `.mac` and `.done`, a `keys-query` and a
  `signature-upload`, and no room event (`test/integration.test.ts`,
  "verifying another user by emoji").
- **The passphrase** is a per-device random secret (32 random bytes,
  encoded), made when the device first opens its store, kept on this
  device only (the browser's storage for it, the platform keychain) and
  never sent anywhere. It is not the account password. Losing it loses the
  device: its store cannot be read, and the device must be replaced by a
  new one (verified from another device).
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
protocol version `v` (7) and survive both structured cloning and JSON:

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
  On each sync: `receiveSync`,
  then store `nextBatch`, then `takeEvents`. Feed every `m.room.encryption`
  state event to `setRoomEncryption`. To send: `encryptRoomEvent` with the
  room's joined members, then send the content it returns. To show a
  message: `decryptRoomEvent`, then render by `kind`, `trust` and
  `replayCheck`. It develops against `FakeCrypto` until the build lands.
- **S6 (agents)**: an agent is excluded from a room's keys by the
  client's member list filter and backed up at the port by `refuseUsers`
  (a predicate on `DriverOptions`/`WasmCryptoOptions`/`FakeCryptoOptions`,
  plus serializable `OpenParams.refuseUsers` `{ localpartPattern, userIds }`
  (where `localpartPattern` must be `^`-anchored with at most one
  variable-length quantifier) and `setRefusedUsers(userIds)` across the worker boundary): `prepareRoom`
  and `encryptRoomEvent` return `recipient-refused` (with no user ids in the
  message) before any query, claim, or share, while `userDevices` and
  `identityState` stay allowed so the client can inspect agent devices and
  identities. `discardRoomKey(roomId)` invalidates a room's active outbound
  session so the next share creates a fresh one.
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

## The release (`release/`)

`release/` is the checked-in, built module the web app is to ship (S3.7f;
**nothing imports it yet**: the web app's copy step, package F2, is
next). It is generated, never edited by hand, and is the only build of the
binding checked into the repository:

| Path | What it is |
|---|---|
| `release/binding/` | The release binding package (`../matrix-crypto/wasm-binding/build.sh`): only the files its `package.json` `files` ships, plus `package.json`; `BUILD-INFO` inside names its pins, hashes and tools. No `*.debug.wasm` or `*.symbols` |
| `release/js/` | This package's emit (`npm run build`), without `testing/`: `FakeCrypto` cannot be imported from the release |
| `release/THIRD-PARTY-NOTICES.txt` | Every crate linked into the module (the Cargo graph's, and the Rust standard library's from the toolchain) and every crate used only to build it, with its version, source and declared licence; the licence texts the crates ship (each distinct text once); the Rust project's notice for the standard library's own files; the gaps to review; and this repository's licence (AGPL-3.0-only) for the first-party crates and the combined work. A record, not a legal opinion (D-LICENCE) |
| `release/release-manifest.json` | Every other file's sha256 and size; the inputs (the build container's base image digest and Dockerfile hash, the upstream commits and patch-series hashes, hashes of the sources the build reads in `packages/matrix-crypto`, `packages/pqolm` and this package, of the repository's `LICENSE`, and of each lockfile); that the build was a clean one; and the tool versions |

**Regenerate it** (one command, from the repository root; it needs Docker,
and runs under amd64 emulation on an Apple-silicon Mac: 7 to 17 minutes
from cold, about 5 with its cargo volume warm):

```bash
packages/matrix-crypto/wasm-binding/build-release.sh
```

It builds only in the pinned container (`../matrix-crypto/README.md`,
"The release build"), never on the host, and replaces `release/`. It is a
clean build: it empties its cargo volume first and compiles from cold.
**Only a clean build's output may be committed**; `--warm` (faster) can
only write elsewhere (`--out DIR`), and the check below refuses a release
whose manifest does not record a clean build. Commit the result on its
own, apart from the source change that made it stale.

**What checks it.** `verify.sh` (and CI's `chat-crypto-release.yml`,
job `stale`) runs `release-manifest.mjs check` with no build: every file
must match the manifest, no file may be missing or extra, the manifest
must record a clean build, and its inputs must equal this checkout's. So a change to any source
the release is built from (this package's `src/`, `package.json`,
lockfile or tsconfigs; the binding crate, the patch series, the pins,
`packages/pqolm`'s sources, the build scripts or the Dockerfile) fails
until the release is regenerated; a README or test edit does not. CI's
job `rebuild` rebuilds it from cold in the same container and fails
unless every byte is the same (`docs/ci.md`).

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

`verify.sh` also checks the release against its manifest (above), the
package's wording (no product name, no claim the audit has not cleared;
not inside `release/`, which carries upstream and third-party text, but
its file names are checked), and that a consumer typechecks against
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
