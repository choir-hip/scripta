# Chat client library

The chat client on top of the transport (`matrix/`, C1) and the crypto port
(`packages/chat-crypto`, injected). It runs the sync loop, keeps the room
list and timelines, decrypts, sends encrypted text, and publishes typed
events. It renders nothing and uses no React, `window` or DOM. The UI (C4)
and the session package (C3) are built on it.

| File | What it holds |
| --- | --- |
| `client.ts` | `ChatClient`: the sync loop, the decrypt pipeline, the send queue, the subscription API. One class on purpose (see "Ambiguities"). |
| `roomState.ts` | The pure reducer: a sync body or a `/messages` page in, room records out. |
| `decisions.ts` | Exhaustive switches: what the loop and the send path do with every transport code and every port error. The tables below are these functions. |
| `eventKinds.ts` | The event-kind registry, the `senderKind` seam, and decrypt outcome → per-event state. |
| `store.ts` | `ClientStore`: IndexedDB and memory implementations, and the checks on what is read back. |
| `model.ts` | The public types. |
| `cryptoPortTypes.ts` | A local copy of the port's types. `cryptoPortTypes.test.ts` checks it against `packages/chat-crypto/src/port.ts` at the type level. |

## Public API

```ts
const client = new ChatClient({ session, crypto, store, clock?, random?, log?, classifySender?, filterRecipients?, tuning? });
client.subscribe((e: ChatEvent) => …) // returns unsubscribe
await client.start()                  // { ok } | already-running | not-signed-in | client-store | cancelled (a stop() came first)
await client.stop()                   // aborts what is in flight; nothing is applied afterwards
await client.destroy()                // stop, then delete the client store (sign-out)
client.status()                       // SyncStatus
client.rooms(); client.room(id); client.members(id); client.timeline(id)
await client.loadOlder(id)            // older events, held in memory only
client.focusRoom(id)                  // this room is decrypted first
client.sendText(id, text)             // { ok, key } | { ok: false, code: SendRefusal }
client.retrySend(id, key); client.discardSend(id, key)
client.acknowledgeContentLoss()
```

`ChatEvent` is one of:

- `rooms`;
- `timeline` (with `roomId`);
- `send-state` (with `roomId` and `key`);
- `status`;
- `session`: a `SessionSignal` for C3. The loop has stopped when one is
  emitted, and every stop the loop makes on its own emits one;
- `crypto-events`: the port's `takeEvents`, for verification and identity UI;
- `to-device`: application to-device events the port decrypted.

## A sync, step by step

1. Upload the filter once and keep its id. The filter has presence off,
   `m.direct` only, lazy-loaded members and private receipts.
2. Run `sync`. The `timeout` is 0 on an initial sync, and `pollTimeoutMs`
   otherwise.
3. Pass the to-device events, device lists, one-time-key counts and
   fallback-key types to `receiveSync` first. After any start-over, every
   member of every encrypted room is added to `deviceLists.changed`. User
   ids are checked against the port's own rules and bound.
4. Reduce the room changes. Pass every `m.room.encryption` to
   `setRoomEncryption`.
5. Commit the position and the changed rooms in one transaction. Only now
   does `since` advance. An empty answer (see step 8) at the same position
   is not committed: there is nothing to write. An empty answer with a new
   token is committed, because the port has already taken that position;
   the wait in step 8 limits how often that happens.
6. Run `followUpError`, then `takeEvents`, then the to-device events.
7. Retry events waiting for keys, decrypt new events, and pump the send
   queues.
8. A sync that made no progress waits before the next request: `idleMinMs`
   (1 s), doubling while it repeats, capped at `pollTimeoutMs`. An answer
   with something in it, or a poll the server held, resets it. "No
   progress" means both: nothing in the answer, and an answer back in less
   than half the long-poll timeout (`NO_PROGRESS_FRACTION`, measured on the
   injected clock). "Nothing in the answer" is decided from what the server
   SENT as well as from what the port handed back, because the driver keeps
   much to-device traffic to itself (forwarded room keys, withheld notices,
   key requests, secrets, verification messages, held or undecryptable
   messages, room keys from a new contact held until their device keys
   arrive). It is empty only when ALL of these hold: no room changed or
   went, `m.direct` is unchanged, the answer carried no to-device event
   (whatever the port did with it), the port handed back no to-device event
   and no room key, no device-list change or departure, and the one-time
   key counts and unused fallback key types did not change. Synapse repeats
   the two key fields on every answer, so their mere presence is not
   progress; only a different value from the last answer that carried them
   is (the first one in a run is a baseline; an answer without the field
   changes nothing). The token does not matter: a server that answers at
   once with nothing in it and a new `next_batch` each time waits like one
   that repeats its `since`. An idle poll that ran its timeout (Synapse
   answers it with the same `next_batch`) is normal, and the next request
   goes at once: a quiet room's next message is never delayed. A server
   answering at once with nothing new is never asked again in a tight loop.

`since` advances in step 5, only after `receiveSync` answered ok. The client
keeps its own position. It never takes one from a port error (for example,
`expectedSince`).

`start()` after a stop (the caller's, or one the loop made itself) first
waits until every step of the previous run has settled, so the port never
sees two `receiveSync` calls at once. A `stop()` while that wait is on (or
while the store is read) ends the start there, and `start()` answers
`cancelled`. An unexpected exception anywhere in the loop or in work
nobody awaits stops the loop with the `sync-stopped` signal (`internal`,
code `exception`); nothing is left as an unhandled rejection.

### Re-fetching after a restart

The raw sync is not persisted before `receiveSync`. A restart in the window
after the port has taken a sync and before the client's commit asks for the
same sync again; the port answers it `fromStore`, or with
`sync-out-of-order`, and the client then starts over with an initial sync.
That extra request is accepted. Persisting the raw response first would put
a second copy of the to-device ciphertext and the key-exchange messages on
disk, in a store whose job is only the room list, and doubt about what lands
on disk is reason enough not to.

### Room and invite bounds

At most `LIMITS.rooms` (2,000) joined rooms and, separately, `LIMITS.invites`
(500) invites are kept, so joined rooms never crowd out an invite. A room
left, kicked or banned, or an invite rejected, goes with the sync that says
so, which frees its place. A new room past its bound is not kept: it is
counted in the status (`roomsNotShown`, `invitesNotShown`), never dropped
silently, until it is kept later or an initial sync counts afresh. An
initial sync counts only the rooms it names.

### The timeline window

The stored window keeps the newest 200 events. A sync without `prev_batch`
never empties it: it appends, keeps the newest 200, and the first event kept
carries the nearest pagination token at or after the cut (none if there is
none, and the window is still kept).

## Outcome → action

### Transport results (`sync`, filter upload): `transportAction`

| Code | Action |
| --- | --- |
| `network`, `deadline`, `token-missing`, `aborted` (not from our `stop()`) | Back off and retry. After 5 failures in a row the status shows `cannotReach`. |
| `aborted` from our own `stop()` | Stop quietly. |
| `server-error` | Back off and retry. |
| `rate-limited` | Wait the server's `retryAfterMs`, then retry. |
| `bad-response` | Back off at the long (maximum) delay. |
| `token-rejected` | Back off. Three in a row emit the `sign-in-needed` signal and stop. |
| `renewal-failed`, `bridge-failed` | Retryable: back off. Not retryable: `sign-in-needed`, then stop. |
| `invalid-homeserver`, `not-signed-in` | `sign-in-needed`, then stop. |
| `logged-out`, `session-mismatch` | `session-ended`, then stop. |
| `since-refused` | Start over: an initial sync. |
| `refused`, `forbidden`, `not-found`, `interactive-auth-required` | Climb the start-over ladder. |
| `response-too-large` | Once: a smaller timeline limit (`SHRUNK_FILTER_LIMIT`), a new filter and an initial sync. Again: stop with `sync-too-large`. |
| `redirect` | Stop with `redirect` and the `sync-stopped` signal. Redirects are never followed. |
| `invalid-argument`, `unencrypted-refused`, `device-left-over` | Stop with `internal` and the `sync-stopped` signal; this is a bug. |

Backoff is `base/2 + random·base/2`, where `base` doubles per failure from
`backoffBaseMs` up to `backoffMaxMs`. The clock and the random source are
injected.

The start-over ladder has three rungs:

1. An initial sync with the filter.
2. An initial sync without the filter.
3. Stop with `sync-refused`.

The ladder resets after any sync is stored.

### `receiveSync` errors: `syncErrorAction`

| Code | Action |
| --- | --- |
| `sync-failed` | Back off, then refetch from the same `since`. |
| `sync-out-of-order` | Start over. |
| `sync-unprocessable` | Start over. Once the initial sync of the start-over is stored (not before), `contentMayBeLost` is set and every waiting event is retried. On an initial sync this backs off instead. |
| `storage-failed` | Show storage full and stop sending. Back off, then feed the same input again. |
| `module-stopped`, `not-open`, `store-*`, `wrong-passphrase`, `already-open`, `read-only`, `protocol-mismatch` | Emit `crypto-unavailable` and stop. For `module-stopped`, three times on the same sync (the same `since`; a stored sync resets the count) sets the status to `heldUp`. |
| `internal` | Back off, then retry the same sync. |
| `sync-in-flight`, `invalid-argument` and the rest | Stop with `internal` and the `sync-stopped` signal; this is a bug. |

`followUpError` follows the same split: stop codes emit a signal; anything
else is logged.

`takeEvents` failing is logged; stop codes emit a signal.

### Decryption: `outcomeState` and `decryptErrorAction`

| Outcome or error | Event state |
| --- | --- |
| `decrypted` | `decrypted`, with the kind, `senderKind`, trust, strict shield, and the `unverifiable` caution. |
| `replay` | `replay-hidden`, whatever its timestamp (see "Replays"). |
| `undecryptable` with `missing-key` | `undecryptable` with retry `waiting`. Retried when `roomKeys` names its session, and when to-device content may have been lost (`possiblyProcessedToDevice`, refused or trapped). `syncsWaited` counts up. Only these are retried: a final verdict or an `error` never is, so the retry set stays bounded by the loaded events. |
| `undecryptable` with any other reason | `undecryptable` with retry `none`. |
| `storage-failed` | `storage-full`; retried after the next stored sync. |
| A stop code | Emit `crypto-unavailable` and stop. |
| Any other code | `error`, logged. |

### Replays

Of the copies of one message (one room key and index), the copy first shown
stays shown and every other copy is hidden, whatever its timestamp. What
this does and does not stop: the server chooses which event id and which
position in the timeline carry a message the sender really sent. A hostile
server that puts its copy BEFORE the genuine one in the same sync gets its
copy shown, as an ordinary message with the same shield, and the genuine
one hidden; the client cannot tell them apart (the port's first-seen rule
has the same edge). It cannot alter the content, the sender, or the trust
shown: every copy decrypts to the same message under the same key. Only when
the first copy is not loaded (a gap or a reload kept only the other copy)
does a replayed copy show, with the caution `replayed-copy`, a shield
derived from its trust (red unless `verified`, never weaker), and
`senderKind` `unknown` (the port names no device for it). If the first copy
comes back, it takes the place again. When the port could not record a copy
(`unverifiable`), the client applies the same rule itself.

### Who wrote it: `classifySender`

`senderKind` comes from the `classifySender(userId, deviceId)` seam. It
fails closed: a `null` device is never `human`, whatever the classifier
says, and any answer other than `human` or `agent` reads as `unknown`. The
default (S5) calls every known device a human's.

Other events never reach the port:

- a plaintext message in any room is `hidden-plaintext`; its content was
  never stored;
- membership events are `member`;
- redactions are `redacted`;
- anything else is `unknown`.

### Sending: `sendErrorAction` and `sendTransportAction`

| Answer | Action |
| --- | --- |
| `identity-needs-acknowledgement` | Fails with `users`, and waits for `retrySend` or `discardSend`. |
| `own-identity-not-ready` | Fails with `reason`. |
| `room-unsupported` | Fails, and the room is marked unsupported. |
| `room-key-not-shared`, `claims-did-not-settle` | Fails with `could-not-reach-devices`. |
| `room-not-encrypted` | The room's encryption is fed to the port again, once. A second time fails. If the room is gone meanwhile, fails with `room-gone`. |
| `transport-failed` | Retryable: retried with backoff, up to `sendRetries`, then fails with `not-sent` (retryable). Not retryable: `not-sent`. |
| `storage-failed` | Paused, with the status `storage-full`. Resumes after a stored sync. |
| A stop code | Emit `crypto-unavailable`; the message waits. |
| Any other code | Fails with `internal`. |
| HTTP `logged-out`, `session-mismatch` | Emit `session-ended`; the message waits in the outbox. |
| HTTP `invalid-argument` on `content` | Fails with `too-long` (the ciphertext exceeds 60,000 bytes). |
| HTTP `rate-limited` | Retried after the server's wait. |
| Any other HTTP failure | Retried if retryable, otherwise fails with `not-sent`. |

A failed message blocks the messages after it in that room until it is
retried or discarded. Other rooms' queues are independent.

A room that goes while one of its messages is on the way (left, or
forgotten by an initial sync):

- before the message is encrypted (also while `/members` is out): it fails
  with `room-gone`, nothing is encrypted or sent. It stays in memory, shown
  again if the room comes back; `discardSend` removes it;
- after the request was sent: it is done (the server has it); there is no
  room to show it in.

A queued message whose room's encryption is `pending` (new settings the
port has not taken yet) waits, unencrypted, until a sync settles them; it
is never encrypted under the old settings.

`sendText` refusals are returned before anything is queued:

- `not-running`
- `unknown-room`
- `not-joined`
- `room-not-encrypted`
- `room-encryption-pending`
- `room-unsupported`
- `storage-full`
- `empty`
- `invalid-text` (lone surrogates)
- `too-long` (over 30,000 UTF-8 bytes)

## The send path

1. The room's members: `GET /members?at=<the applied sync token>` once per
   run, so the answer is the membership as of the point the client has
   applied, and exactly the changes of the syncs applied after it (those
   that arrive while the request is out) go on top. Then kept current from
   each sync's membership changes. A gap (a limited timeline), a start-over
   or a new run fetches the list again; an answer that was out during a gap
   is not trusted and is asked for again. A server that refuses `at` (a 4xx)
   is asked without it for the rest of the run; such an answer's position is
   unknown, so it is used only when no sync was applied while it was out,
   and otherwise asked for again once the next sync has been applied. The
   fallback lasts the run: a new run asks with `at` again. Every member-list
   request for a message counts (the first, one asked again after a gap or
   an overlapping sync, one after encrypting): after `recipientRounds` (3)
   requests the message fails with `recipients-changing` (retryable), so a
   busy room never makes the client ask forever.
2. Compute the recipients: `recipients()` in `roomState.ts`, the JOINED
   members only, whatever the room's history visibility says (see "Owner
   decisions"). The room's `historyVisibility` is in its summary for the UI.
3. Apply the `filterRecipients` seam.
4. `prepareRoom` with that list.
5. Check the list again, with no await before encrypting: a sync may have
   applied a leave or a join while `prepareRoom` was out. If it changed,
   `prepareRoom` again with the new list (the port rotates the room key
   whenever a recipient is dropped). After `recipientRounds` (3) changes in
   a row the message fails with `recipients-changing` (retryable), never
   encrypted for a list already known to be stale. A member who has left by
   the time the list is checked never gets the key; one who joined does.
6. `encryptRoomEvent` for exactly the list just checked, with
   `{ msgtype: "m.text", body, "m.mentions": {} }`. An `@` stays plain
   text; there is no mention API. The ciphertext is kept, with the list it
   was made for, even if a stop lands while the call is out (it is the only
   copy of that index's ciphertext).
7. Check the list before the ciphertext is stored, with no await between
   this check and the decision to store: the port shares the room key again
   inside `encryptRoomEvent`, with the list fixed when it was called, so a
   leave applied while it was out would otherwise be stored and sent. If
   the list changed, or the room is gone, the ciphertext is discarded and
   never stored or sent, and the message goes round again from step 4 (the
   share drops the leaver and rotates the key; it counts against
   `recipientRounds`). If the list was dropped meanwhile (a gap, or a new
   run), it is fetched again first. A ciphertext kept across a stop is
   checked the same way after the restart; unchanged, it is stored and sent
   without encrypting again.
8. `putOutbox`: the ciphertext and the transaction id. A message encrypted
   but not stored yet (the store was closed, or full) is stored before it
   is sent, without encrypting again (after the check in step 7). The
   check of step 7 runs again once `putOutbox` has resolved, with no await
   between it and the request.
9. `sendEncrypted`.

   **The check is repeated before every attempt while the plaintext is in
   memory** (the message was typed in this run, so the client knows the list
   its ciphertext was made for): the first attempt, an in-run retry after a
   transport failure, a `retrySend` hours later, and the one after
   `putOutbox`. If the members are no longer that list, the stored
   ciphertext is discarded, its outbox record is deleted (so a reload never
   sends it either), and the message is encrypted again for the new list
   under the SAME transaction id, after a share that drops the leaver and
   rotates the key. Matrix de-duplicates a `PUT` by transaction id per
   device: if an earlier attempt already reached the server, the server
   answers with that original event (that leak had already happened and
   cannot be undone); otherwise the new ciphertext is stored. The message
   appears once either way. The budget of rounds (`recipientRounds`) is per
   `#sendOne` call: it starts again with an in-run retry and with
   `retrySend`. On a server that refuses `at` on `/members`, a list is
   trusted only when no sync was applied while it was out, and a sync from
   ANY room counts, so an active account can reach `recipients-changing`
   with nobody joining or leaving.

   What no client can do, and what therefore remains:
   - a leave the client has not applied when the ciphertext is stored or
     sent (still on its way in the next sync) is not known; the message is
     encrypted for that member, as the stream the client has seen says;
   - a key already shared at encrypt time stays shared: a later rotation
     protects later messages, not that one;
   - an attempt whose `PUT` reached the server (the answer was lost, or the
     request was still in flight when the leave was applied) has been
     delivered to that list, and a re-encrypt under the same transaction id
     does not replace it (the server returns the original event);
   - after a reload only ciphertext survives (the text is never kept): an
     outbox entry restored from the store is sent as stored, to the list it
     was made for, even if a leave is applied first. See "Owner decisions".

The transaction id is made once per message, with `newTxnId`. Every reload
sends the same id and the same ciphertext bytes; an in-run retry or
`retrySend` sends the same id, and the same ciphertext bytes unless the
room's members changed while the plaintext is in memory.

Matching the server's copy back to the queued message:

- The server's copy is matched by `unsigned.transaction_id` or by event id.
  It replaces the local entry, whether it arrives before or after the PUT
  answers.
- A stored outbox record whose echo is already in the stored window is
  deleted on load, not sent again.
- A restored outbox is sent only after the first sync of the run, so that
  any echo is seen first.

Plaintext:

- The text of an unsent message lives only in memory.
- **Unsent text is lost on reload.** A message whose ciphertext is not in
  the outbox yet (typed, not encrypted; or encrypted and not stored) is
  gone if the page closes. `status().unsentAtRisk` counts them; the UI
  should warn before unload while it is above 0. A message already in the
  outbox survives a reload and is resent, but shows as sending without its
  text.
- Whether unsent text may be kept sealed at rest (encrypted, in the store)
  is an owner decision still open. Until then it is not.

## Client store

The client store is a separate database per account:
`chat-client:<percent-encoded user id>`. The name carries no product name.

| Object store | Key | Record |
| --- | --- | --- |
| `meta` | `"meta"` | `{ schema, since, filterId, filterLimit, direct: [roomId, userId][] }` |
| `rooms` | room id | `RoomRecord`, which has these fields: <ul><li>membership and encryption status, algorithm and content;</li><li>name, topic and history visibility;</li><li>members (membership and display name);</li><li>power levels;</li><li>heroes and member counts;</li><li>invite details;</li><li>the window of at most 200 events;</li><li>the token before an empty window;</li><li>unread hints, the fully-read marker and the private receipt.</li></ul> |
| `outbox` | txn id | `{ txnId, roomId, seq, content }`: the `m.room.encrypted` content |

The window holds these event kinds:

- `encrypted`: the whole event as received, ciphertext included;
- `plaintext`: id, sender and time only, never the content;
- `member`;
- `redacted`;
- `other`: the type only.

The store never holds:

- decrypted content;
- an unsent message's text;
- a token.

Decrypted states (`#states` in `client.ts`), older pages and queued text
are in memory only.

Writes and reads:

- A sync's position and rooms are written in one transaction.
- Every record read back is checked. A damaged room record, a damaged
  meta record, or another `schema` drops the position. The client then
  starts with an initial sync. The outbox is kept.
- A failed commit (a "lost write") leaves the position where it was. The
  loop then starts over with an initial sync, so nothing is skipped.

Migrations: `STORE_SCHEMA_VERSION` (1) versions the record format. A store
written with another version is read as empty, and the next sync rebuilds
it. The IndexedDB version (1) changes only when object stores change.

IndexedDB failures:

| Failure | Result | What the client does |
| --- | --- | --- |
| `QuotaExceededError` | `quota` | Storage full. |
| Open failed or blocked | `unavailable` | Emits `client-store-unavailable` and stops. A connection that opens after a blocked open is closed at once; the next call opens again. |
| Another tab's upgrade, or the browser closed the connection | `closed` | Emits `client-store-unavailable` and stops. `reopen()` the store, then `start()` the same client: its queues (with their text) are still in memory and go out. |
| Another tab deleted the database (a version change naming no version: a sign-out there) | `deleted` | Emits `client-store-unavailable` and stops. `reopen()` refuses; sign out here too. |
| A deletion this connection did not see (it was already closed) | `deleted` | Caught by the instance id: a random id in `meta`, written only when a database has none. A store's first open adopts the id it finds (another tab's, an earlier page's), never overwrites it, and keeps it in memory; every later open (and `reopen()`) compares it. A database without it, or with another, was replaced: `deleted`, and nothing is written to it. |

A connection the store closes itself (on `versionchange`) lets a write
already in flight finish, as IndexedDB does; the next call answers
`closed`. A connection the browser closes aborts what is in flight.
| Any other failure | `failed` | Starts over. |

## The crypto port

`ChatCryptoPort` in `cryptoPortTypes.ts` is a local copy, with this subset
of `CryptoPort`:

- `receiveSync`
- `setRoomEncryption`
- `prepareRoom`
- `encryptRoomEvent`
- `decryptRoomEvent`
- `takeEvents`

The test proves `ChatCryptoPort` equals `Pick<CryptoPort, …>`, and checks
every shared type. A real port instance is assignable as it is.

Tests use `src/__tests__/support/chatPortDouble.ts`, a double built to the
port contract:

- `receiveSync` is single flight and keeps its own position;
- it answers `fromStore` on a repeat, an initial sync too;
- a refused sync that leaves the sync to do again (`sync-unprocessable`,
  `sync-failed`, `storage-failed`, `module-stopped`) fixes the position:
  another `since` is out of order;
- it has the identity gate (a member's changed identity, or our own
  identity not ready, blocks `prepareRoom` and `encryptRoomEvent`);
- a ciphertext decrypts only in its own room;
- it enforces the replay rules.

The double also shares room keys as the real port does: each room's
outbound key has holders; `prepareRoom` and `encryptRoomEvent` add the
listed members, and a holder missing from a list rotates the key.
`holdersOf(content)` says who held the key a message was encrypted with,
and `markLeft` makes a key given to a member who had left a violation.

`chatPortDouble.test.ts` checks these rules. The client tests run on the
IndexedDB double (`fakeIndexedDb.ts`), which serialises read-write
transactions and models a deletion, an upgrade, a blocked open, and an
owner's close (in-flight writes finish) against the browser's (they
abort). After every client test a scan checks that no message text reached
a request body, any store write as it was made, the store's final
contents, or a log line. Each harness allows at most 1,000 requests and
20,000 rounds of waiting; past the request limit every request hangs until
aborted, so a loop that spins on requests fails the test by name at once.
`until()` moves no clock: a wait the client makes fails the test (nothing
left to run). `through(condition, what, waits)` is for the tests whose
instant empty answers make the client wait while the wait is not the topic:
the test states each wait it expects, in ms, and the harness moves the
clock to one millisecond short of it (no request may go out), then past
it; any other wait, a missing one, or an extra one fails. The expected
wait is never computed from the client's formula, so a wrong wait cannot
pass silently. Each part of "no progress" has its own test using `until()`
only, written to fail when that part is removed (`client.rules.test.ts`,
"what counts as progress").

`FakeCrypto` from `packages/chat-crypto/src/testing` does run under Vitest,
but importing it fails the frontend typecheck (TS5097: the package uses
`.ts` import extensions). This is why the tests use the double.

## What C3 (session package) must do

- Construct the client:
  - with the `MatrixSession`;
  - with the open crypto port;
  - with `new IndexedDbClientStore(userId, indexedDB)`.
- Call `start()`. `cancelled` means a `stop()` came first: nothing runs.
- On a `session` event, act on the signal. The loop has already stopped.
  - `session-ended`: destroy the device's data, as the transport README
    says. Call `client.destroy()` too.
  - `sign-in-needed`: sign in again with the same device id, then call
    `start()`.
  - `crypto-unavailable` with `module-stopped`: recreate the module, then
    call `start()`. Other codes follow the design's C.5.
  - `client-store-unavailable`: with `closed`, call `store.reopen()`, then
    `start()` the same client (its queues survive; a new client would lose
    the unsent text). With `deleted`, sign out here too. With `unavailable`
    or `failed`, tell the person and offer a retry (`start()`).
  - `sync-stopped`: report it (a bug, a misconfigured homeserver, or a
    server that refuses every sync). `start()` again only after a fix or a
    new session; it would most likely stop again.
- On sign-out: call `stop()`, then `destroy()`.
- Supply `classifySender` when agents exist (S6).
- Pass `crypto-events` and `to-device` on to verification and identity
  handling.

## The session (`session/`, C3)

`frontend/src/app/lib/chat/session/` and `frontend/src/app/hooks/useChatSession.ts` implement the C3 session lifecycle over `ChatClient`, `MatrixSession`, and `packages/chat-crypto`:

- **Per-device secret inside the crypto worker (`deviceSecret.ts`, `crypto.worker.ts`)**: `crypto.worker.ts` wraps `WasmCrypto` with `withDeviceSecret(...)` inside `withStoreLocks(...)`. On first open (no existing store databases), it generates 32 random bytes (base64url) inside the worker and persists them in `<storeName>::device-secret` via IndexedDB (`idbTransact.ts`). It never sends the secret to the server, never exposes it to the page, and never creates a second secret for an existing store (missing secret on an existing store fails with `store-deleted`). `crypto.worker.ts` calls `forbidTestDoubles()` and serves only lock-wrapped ports.
- **Name-free store & other-account guard (`deviceRecord.ts`, `session.ts`)**: Store names are name-free and bound to Matrix identity (`chatStoreName(userId, deviceId)` = `chat:<encoded user id>:<encoded device id>`). The app user record tracks ownership; a store belonging to another signed-in app user is never opened (`other-account` state, offering `removeOtherAccountData()`).
- **Single-tab owner lock (`browserDeps.ts`, `session.ts`)**: Uses the release's `openOwned` / `ownershipSupport` Web Lock. Lacking required browser features enters `unsupported`; lock contention enters `elsewhere` (`useHere()` triggers hand-over); losing or handing over the lock immediately stops syncing and transport.
- **First-run & cross-signing bootstrap (`session.ts`)**: Checks `GET /matrix/account` (`enabled: false` -> `chat-off`) -> `POST /matrix/session` -> Matrix JWT login (`org.matrix.login.jwt`, `refresh_token: true`) -> crypto `open` -> `crossSigningStatus()`:
  - `needs-bootstrap` (`heldIdentity` is `"none"` or `"unaccepted"`): runs automatic `bootstrapCrossSigning()`.
  - `verify-this-device`: `locked` (`reason: "approve-this-browser"`). No identity reset is ever offered or wired (`POST /matrix/identity-reset` is unused).
  - `waiting-for-secrets`: `locked` (`reason: "finishing-setup"`) while keeping sync running.
  - `ready`: `ready` (exposing `newDevice: boolean`, rendered by C4/C6).
- **Sign-out vs app session expiry (`authEvents.ts`, `authSignals.ts`, `AuthContext.tsx`, `session.ts`)**:
  - Explicit sign-out (local or via cross-tab auth broadcast): calls Matrix `/logout`, destroys the local crypto store and device secret, and clears client state—still destroying locally even if `/logout` fails.
  - App session expiry (or `setAppUser(null)` without sign-out): stops syncing and enters `expired` without destroying local crypto or client stores, resuming when the same user signs back in.
- **Store error handling (`session.ts`, Design §C.5)**:
  - `wrong-passphrase`: never destroys the store; logs and enters retryable `failed`.
  - `store-incomplete` / `store-deleted`: closes/destroys local leftovers and signs in as a new device with a plain notice.
  - `store-unavailable`: attempts `recreate()` / `reopenStore()` without deleting; after 3 failures enters retryable `failed`.
- **Leftover device cleanup (`leftovers.ts`, `mikeApi.ts`)**: Retries pending stale device removals via `DELETE /matrix/devices/:id` and surfaces `403 recent_sign_in_required` cleanly via `cleanup` (`needs-fresh-sign-in`, `waiting-cooling-off`, `retry-later`) without blocking chat use.

## What C4 (UI) must do

- Render from `rooms()`, `timeline(id)` and `status()`, re-reading them on
  `rooms`, `timeline`, `send-state` and `status` events.
- Render text only for `decrypted` with `content.kind === "text"` and
  `senderKind === "human"`.
- Never render `agent-content` as a person's message.
- Show these states, each as its own case: `hidden-plaintext`,
  `undecryptable` (by reason), `storage-full`, `replay-hidden`, `error`,
  and `unknown` (an event type this client does not show).
- Edits (`m.replace`) show as `unsupported`: the original message stays as
  it was sent, and the edit is not applied.
- Show invites with the inviter only (from our own member event in the
  invite, never another member's). There is no join call: joining is out
  of scope.
- Show the server's unread counts as hints. `unread.local` counts decrypted
  human messages after the fully-read marker; our own messages never count.
- Map every `SendRefusal` and `SendFailure` code to its own message
  (`room-gone`: the room is no longer in the list; `recipients-changing`:
  the room's members kept changing while sending, offer a retry). For
  `identity-needs-acknowledgement`, offer acknowledgement through C6, then
  `retrySend`.

### Trust, per message and per device

- The shield beside a message is the port's strict shield for that
  message: no warning only when the sender is `verified`; red otherwise,
  with the trust as the reason. A replayed copy shown in place of a missing
  original carries the caution `replayed-copy` and its own red shield.
- Trust is fixed per room key when the key is first used (the port decides
  it then). A sender verified later does not turn earlier messages from
  that key green, and a sender whose identity changes does not turn them
  red; say "verified at the time this was sent" if anything.
- A member's new, unverified device: our messages are still sent, and that
  device cannot read them (the port shares keys only with devices it
  trusts). The library reports nothing per message. The UI learns of the
  device through the port's `userDevices` (C6) and should say there that
  this device will not get messages until it is verified.

### The status, flag by flag

| Field | What to show |
| --- | --- |
| `phase: "connecting"` | Connecting (first load). |
| `phase: "live"` | Nothing. |
| `phase: "backing-off"` | Only once `cannotReach` is set, or with `backoff.reason` `rate-limited` or `storage`, a quiet "retrying". |
| `phase: "storage-full"` | Storage is full: sending is refused until space returns. |
| `phase: "stopped"` with `stopReason` | `stopped`: nothing (the app stopped it). `session`, `crypto`, `client-store`: what C3 decides after its signal. `sync-refused`, `sync-too-large`, `redirect`, `internal`: chat is unavailable; report it. |
| `cannotReach` | Can't reach the server (retries go on). |
| `contentMayBeLost` | Some messages may be missing, until `acknowledgeContentLoss()`. |
| `heldUp` | Syncing is held up. |
| `verificationMayNeedRestart` | A verification in progress may need to start again. |
| `roomsNotShown`, `invitesNotShown` | "N more rooms (or invites) are not shown": the bounds were hit. |
| `unsentAtRisk` | N messages are not saved yet: warn before the page closes. |

## Owner decisions raised

- **Keys for invited members.** The default is conservative: room keys go
  to JOINED members only, whatever the room's history visibility says, so
  an invited member reads from the point they join (the mission's default:
  no prior history for new members; unaccepted invites are refused). Rooms
  created elsewhere often have `shared` (or no) history visibility, which
  the spec reads as letting invited members read. The alternative, raised
  for the owner: honour `invited`, `shared` and `world_readable` by also
  sending keys to invited members. It is one function (`recipients()` in
  `roomState.ts`) and its tests.
- **Keeping unsent text sealed at rest.** Still open; until decided, unsent
  text lives in memory only (see "Plaintext").
- **A stored message and a leave applied after a restart (a trade-off to
  accept or change).** While a message's text is in memory, its ciphertext
  is checked again before every send and replaced when the members changed
  (see "The send path"). After a reload only ciphertext survives: an outbox
  entry stored before a stop and sent after a restart whose first sync
  applies a leave is sent as stored, and the member who left can read that
  one message. Re-encrypting it for the new list would mean keeping its
  plaintext, which the outbox deliberately does not. The alternative, if the
  owner prefers it: drop such an entry and fail the message (its text is
  already gone, so the person would have to type it again). What stays
  unavoidable even with the text in memory: a key already shared at encrypt
  time, and a `PUT` that reached the server before the leave was applied.

## Ambiguities and the choices made

- **A server that silently answers a stored `since` like an initial sync.**
  The client cannot detect this. The port's own position rules are the
  guard.
- **Older pages.** They are kept in memory only, up to `olderMax` events.
  A gap or an initial sync discards them, and a page that arrives after a
  gap is dropped.
- **History visibility values the client does not know.** They are treated
  as `joined`, the strictest. Invited members get no key.
- **Recipients.** They come from `/members` once per run (the lazy-loaded
  sync state may be incomplete), as of the applied sync token, then from
  the sync's membership changes, and from `/members` again after a gap, a
  start-over or a restart.
- **`already-open`, `store-in-use`, `read-only`.** For decryption, these
  are stop codes, consistent with the sync path.
- **`not-recorded` replay checks.** They are logged and shown as recorded.
  A web client never has a decrypt-only reader.
- **Edits (`m.replace`).** They are `unsupported`, so an edit never
  silently changes a message.
- **Keeping unsent text across a reload of the store.** A closed store is
  reopened in place (`reopen()`, then `start()` the same client) rather
  than handed to a new client: the queue, with its text, lives in the
  client, so a hand-off would have to pass plaintext between objects or
  lose it. Reopening keeps it where it is.
- **One class in `client.ts`.** Splitting the sync loop, the decrypt
  pipeline, the send queue and the views into files would not make it
  clearer: they share the rooms, the event states, the generation counter
  and the abort signal, and every split would pass a context object of
  private state around (and make the `gen` checks after each `await`
  harder to see). The file is sectioned instead; the pure parts are
  already apart (`roomState.ts`, `decisions.ts`, `eventKinds.ts`).
- **`sendText` during the first sync after a reload.** It starts that
  room's queue at once. The restored messages it resends use the same
  transaction id, which the server treats as idempotent.
