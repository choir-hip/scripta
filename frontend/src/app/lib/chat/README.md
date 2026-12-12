# Chat client library

The chat client on top of the transport (`matrix/`, C1) and the crypto port
(`packages/chat-crypto`, injected). It runs the sync loop, keeps the room
list and timelines, decrypts, sends encrypted text, and publishes typed
events. It renders nothing and uses no React, `window` or DOM. The UI (C4)
and the session package (C3) are built on it.

| File | What it holds |
| --- | --- |
| `client.ts` | `ChatClient`: the sync loop, the decrypt pipeline, the send queue, the subscription API. |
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
await client.start()                  // { ok } | already-running | not-signed-in | client-store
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
- `session`: a `SessionSignal` for C3. The loop has stopped when one is emitted;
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
   does `since` advance.
6. Run `followUpError`, then `takeEvents`, then the to-device events.
7. Retry events waiting for keys, decrypt new events, and pump the send
   queues.

`since` advances in step 5, only after `receiveSync` answered ok. The client
keeps its own position. It never takes one from a port error (for example,
`expectedSince`).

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
| `redirect` | Stop with `redirect`. Redirects are never followed. |
| `invalid-argument`, `unencrypted-refused`, `device-left-over` | Stop with `internal`; this is a bug. |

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
| `sync-unprocessable` | Start over. `contentMayBeLost` is set, and every waiting event is retried after the initial sync. On an initial sync this backs off instead. |
| `storage-failed` | Show storage full and stop sending. Back off, then feed the same input again. |
| `module-stopped`, `not-open`, `store-*`, `wrong-passphrase`, `already-open`, `read-only`, `protocol-mismatch` | Emit `crypto-unavailable` and stop. For `module-stopped`, three times on the same sync sets the status to `heldUp`. |
| `internal` | Back off, then retry the same sync. |
| `sync-in-flight`, `invalid-argument` and the rest | Stop with `internal`; this is a bug. |

`followUpError` follows the same split: stop codes emit a signal; anything
else is logged.

`takeEvents` failing is logged; stop codes emit a signal.

### Decryption: `outcomeState` and `decryptErrorAction`

| Outcome or error | Event state |
| --- | --- |
| `decrypted` | `decrypted`, with the kind, `senderKind`, trust, strict shield, and the `unverifiable` caution. |
| `replay` | `replay-hidden`. When it is earlier than the copy first seen, it shows the message and the later copy is hidden. |
| `undecryptable` with `missing-key` | `undecryptable` with retry `waiting`. Retried when `roomKeys` names its session, and when to-device content may have been lost (`possiblyProcessedToDevice`, refused or trapped). `syncsWaited` counts up. |
| `undecryptable` with any other reason | `undecryptable` with retry `none`. |
| `storage-failed` | `storage-full`; retried after the next stored sync. |
| A stop code | Emit `crypto-unavailable` and stop. |
| Any other code | `error`, logged. |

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
| `room-not-encrypted` | The room's encryption is fed to the port again, once. A second time fails. |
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

1. `GET /members`.
2. Compute the recipients: joined members, plus invited members unless the
   history visibility is `joined` (or a value the client does not know).
3. Apply the `filterRecipients` seam.
4. `prepareRoom`.
5. `encryptRoomEvent` with `{ msgtype: "m.text", body, "m.mentions": {} }`.
   An `@` stays plain text; there is no mention API.
6. `putOutbox`: the ciphertext and the transaction id.
7. `sendEncrypted`.

The transaction id is made once per message, with `newTxnId`. Every retry
and every reload sends the same id and the same ciphertext bytes.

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
- After a reload, a resent message shows as sending, without its text.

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
| Open failed or blocked | `unavailable` | Emits `client-store-unavailable` and stops. |
| Another tab's upgrade, or the browser closed the connection | `closed` | Emits `client-store-unavailable` and stops. |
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
- it answers `fromStore` on a repeat;
- it enforces the replay rules.

`FakeCrypto` from `packages/chat-crypto/src/testing` does run under Vitest,
but importing it fails the frontend typecheck (TS5097: the package uses
`.ts` import extensions). This is why the tests use the double.

## What C3 (session package) must do

- Construct the client:
  - with the `MatrixSession`;
  - with the open crypto port;
  - with `new IndexedDbClientStore(userId, indexedDB)`.
- Call `start()`.
- On a `session` event, act on the signal. The loop has already stopped.
  - `session-ended`: destroy the device's data, as the transport README
    says. Call `client.destroy()` too.
  - `sign-in-needed`: sign in again with the same device id, then call
    `start()`.
  - `crypto-unavailable` with `module-stopped`: recreate the module, then
    call `start()`. Other codes follow the design's C.5.
  - `client-store-unavailable`: reopen, or tell the person.
- On sign-out: call `stop()`, then `destroy()`.
- Supply `classifySender` when agents exist (S6).
- Pass `crypto-events` and `to-device` on to verification and identity
  handling.

## What C4 (UI) must do

- Render from `rooms()`, `timeline(id)` and `status()`, re-reading them on
  `rooms`, `timeline`, `send-state` and `status` events.
- Render text only for `decrypted` with `content.kind === "text"` and
  `senderKind === "human"`.
- Never render `agent-content` as a person's message.
- Show these states, each as its own case: `hidden-plaintext`,
  `undecryptable` (by reason), `storage-full`, `replay-hidden`, `error`.
- Show invites with the inviter only. There is no join call: joining is
  out of scope.
- Show the server's unread counts as hints. `unread.local` counts decrypted
  human messages after the fully-read marker.
- Map every `SendRefusal` and `SendFailure` code to its own message. For
  `identity-needs-acknowledgement`, offer acknowledgement through C6, then
  `retrySend`.
- Show `contentMayBeLost` until `acknowledgeContentLoss()` is called.
  Also show `cannotReach`, `heldUp` and `verificationMayNeedRestart`.

## Ambiguities and the choices made

- **A server that silently answers a stored `since` like an initial sync.**
  The client cannot detect this. The port's own position rules are the
  guard.
- **Older pages.** They are kept in memory only, up to `olderMax` events.
  A gap or an initial sync discards them, and a page that arrives after a
  gap is dropped.
- **History visibility values the client does not know.** They are treated
  as `joined`, the strictest. Invited members get no key.
- **Recipients.** They come from `/members` on every send, not from the
  lazy-loaded sync state, which may be incomplete.
- **`already-open`, `store-in-use`, `read-only`.** For decryption, these
  are stop codes, consistent with the sync path.
- **`not-recorded` replay checks.** They are logged and shown as recorded.
  A web client never has a decrypt-only reader.
- **Edits (`m.replace`).** They are `unsupported`, so an edit never
  silently changes a message.
- **`sendText` during the first sync after a reload.** It starts that
  room's queue at once. The restored messages it resends use the same
  transaction id, which the server treats as idempotent.
