# Mission 21, S5 and S3.7f: the web chat client and the delivery of the crypto module

Design and sizing, 2026-12-12, from `origin/main` at `c579c64f`. Research only:
nothing here is built. The authority is `goals/mission-21-group-chat.md`; where
another document disagrees, the goal file wins.

**Evidence marks.** A claim about this repository carries a file reference and
was read there. **[inferred]** marks a conclusion I drew but did not read or
run. **[external]** marks a fact about browsers, the Matrix specification or a
library that I did not check against this repository. Every size and duration
I give is marked **(est.)**. Nothing was built or run for this report except
`grep` and `git`.

---

## Summary

**What S5 is.** A text-only, human-only encrypted chat client inside the web
app: 1:1 rooms and group rooms, invites that need acceptance, a timeline,
unread state, device verification by emoji, identity-change blocking, and
plain statements of what the design cannot do (no history on a new device, no
recovery when every device is lost). It runs on `packages/chat-crypto`'s
`CryptoPort` and adds no cryptography of its own.

**Recommendations.**

1. **Client stack: a thin client of our own over `fetch` (D-WEBSTACK default,
   ratified 2026-12-11; the evidence supports it).** matrix-js-sdk ignores the
   hybrid room algorithm and advances its sync token before crypto processing
   (`docs/reports/mission-21-s3-bindings-design-2026-12-11.md` §1.2), and the
   S7 native path needs the client logic above a port. With the crypto driver
   already on `main`, what remains to write is about 1,500 to 1,900 lines of
   non-UI TypeScript (est.) plus about 2,500 to 3,500 lines of UI (est.).
2. **Process model.** The crypto runs in one dedicated worker in one owner tab
   per account, held by a Web Lock; other tabs say the chat is open elsewhere
   and offer "Use here". No shared worker, no service worker. Browsers without
   Web Locks get no chat.
3. **Store passphrase.** 32 random bytes made in the worker on first open,
   kept in their own IndexedDB database on this origin, never sent anywhere,
   deleted by sign-out. Say plainly that a browser cannot protect it from
   someone who can read the browser's profile on disk.
4. **Sign-out destroys the chat device** (Matrix `/logout`, then `destroy()`),
   as `docs/matrix-identity.md` ("Devices") and the chat-crypto README already
   require. The owner has not ratified this one by name (section H).
5. **Verification on the web: emoji only in S5.** QR scanning needs a camera
   and a byte-mode decoder; QR showing is useful only once a phone can scan
   (S7).
6. **S3.7f: a checked-in artefact built only in a digest-pinned container in
   CI**, with CI rebuilding it and comparing every file's sha256. The
   repository's own evidence says the module is **not** reproducible across
   machines today (path hashes and the host C compiler,
   `packages/matrix-crypto/README.md` "S3.7f's entry criteria"), so the
   container is a requirement, not a convenience.
7. **How the web app gets it.** Turbopack's root is `frontend/` and, by the
   repository's own comment, it resolves nothing outside it
   (`frontend/next.config.ts`, the `BRAND_JSON` comment and
   `turbopack.root`). The bindings design's `paths`-alias plan (§7) has not
   been checked against that. Recommend a prebuild copy that checks hashes,
   like the existing `copy-voice-web.mjs`, unless a probe shows the alias works.
8. **All of it off by default**: the chat appears only when the backend bridge
   reports `enabled: true` (`GET /matrix/account`) **and** a new server-read
   setting turns the client on.

**The first three work packages** (section G):

- **C1: Matrix transport and client-server API layer** (`frontend/src/app/lib/chat/matrix/`):
  login through the backend's token, refresh, every request kind the port
  emits, the error mapping, never interactive auth. Tested against an
  in-memory fake homeserver. No dependency on anything unbuilt. **Start here.**
- **F0: delivery probe**: can Next 16 with Turbopack bundle a module worker
  that loads the binding from a copy inside `frontend/`, and from an alias
  outside it? And does a build in a digest-pinned container give the same
  bytes on two hosts? Small, and it settles the design of S3.7f.
- **E1 (S3.7e): the owner lock and hand-over in `packages/chat-crypto`**, in
  a new file, with its two-tab Chrome test. It does not touch
  `src/driver.ts`, which a follow-up branch is editing.

---

## A. The Matrix client-server layer (D-WEBSTACK)

### A.1 What exists

Nothing in the repository speaks the Matrix client-server API from a browser.
There is no Matrix call in `frontend/src/app/lib/mikeApi.ts`. The only
browser-facing Matrix piece is the backend bridge's routes
(`docs/matrix-identity.md` "Routes"; wire types `Matrix*` in
`packages/contracts/index.d.ts:1001` onward). The port never talks to the
network: every request goes through a `CryptoTransport` that the client
supplies (`packages/chat-crypto/src/transport.ts`). The README says "The real
transport (auth, rate limits, the Matrix endpoints) is S5's"
(`packages/chat-crypto/README.md` "Requests").

### A.2 The options

| | (1) Thin client of ours over `fetch` | (2) matrix-js-sdk without its crypto | (3) Rust SDK higher layers (`matrix-sdk`, `matrix-sdk-ui`) |
|---|---|---|---|
| What S5 must still write | The HTTP layer, sync loop, room state, timeline window, invites, unread state (est. 1,500–1,900 lines; below) | A crypto adapter from js-sdk's `CryptoBackend` to `CryptoPort`, plus patches: the sync token after crypto (`sync.ts:882`, `:2017` in js-sdk), the algorithm checks (`rust-crypto.ts:1846`, `RoomEncryptor.ts:197`) (bindings design §1.2) | A third binding, and patches to ruma's typed algorithm enums and to dehydration (bindings design §1.3) |
| Keeps the sync token behind crypto processing | Yes, by construction | Only with a patch to js-sdk's sync loop, in the v2 and sliding-sync paths | Unknown; not built |
| Works for S7 (native crypto behind the same port) | Yes: the client codes against `CryptoPort`; a native plugin implements it (`packages/chat-crypto/README.md` "How S5, S6, S7 and S8 use it") | No: js-sdk's crypto backend consumes the WASM classes directly (bindings design §1.2) | Would need a new FFI binding on mobile |
| Surface we must keep switched off | None: we write only what we call | Key backup, secret storage, dehydration, QR login, RTC, threads (bindings design §1.2) | Large; dehydration patch needed |
| Containment (the 2,000-line limit on the upstream patch) | No upstream lines | No upstream lines, but a second patch series against an SDK that releases about every two weeks (bindings design §1.2) | Counts against the limit; rejected on containment alone (bindings design §1.3) |
| Licence | AGPL-3.0, ours | Apache-2.0 [external] | Apache-2.0 [external] |
| Bundle | Small (est. 40–80 KB of JS before compression) | js-sdk is large [external; not measured here] | Another WASM module beside ours |
| Risk | We own correctness of the HTTP and sync code | Rebasing the patches; a js-sdk change silently breaking the token rule | Containment failure |

**The D-WEBSTACK default** (goal file, `decisions_for_the_owner`): "Thin client
of our own. One owner tab holds the crypto store at a time, with hand-over;
other tabs say the chat is open elsewhere. The built WASM is checked in with a
reproducibility check, so the frontend image needs no Rust toolchain." The
owner ratified it on 2026-12-11 (`owner_rulings`, "And it's good."). **The
evidence supports it.** One reason is new since the bindings design: the
driver (`packages/chat-crypto/src/driver.ts`) now holds the sync ordering,
the slicing, replay records and the identity gate. Option (2) would need
js-sdk's own sync and crypto paths bent around a driver that already does
those jobs.

### A.3 Size of option (1)

The bindings design estimated about 2,250 lines excluding UI, of which 400 were
the crypto driver and 300 the verification flows (§1.4). Both are now in
`packages/chat-crypto` (the driver is 2,474 lines and the port 823, by `wc -l`
of `src/`). What S5 still writes (est.):

| Part | Lines (est.) |
|---|---|
| HTTP client: login with the bridge's token, refresh, the request kinds below, errors | 400–500 |
| `CryptoTransport` over it (the seven request kinds, abort, the interactive-auth refusal) | 120–160 |
| Sync loop: single flight, `since` handling, backoff, hand-over stop | 250–350 |
| Room state reducer: membership, invites, encryption state, names, DMs (`m.direct`) | 300–400 |
| Timeline window and backfill (`/messages`), decrypt pipeline, retry on `roomKeys` | 250–350 |
| Unread state and read markers | 80–120 |
| Session lifecycle: device secret, open, first run, sign-out, store errors | 200–300 |
| **Total, non-UI** | **about 1,600–2,200** |

UI is separate (section D and G).

### A.4 The transport contract

`CryptoTransport.send(request, { signal })` answers
`{ ok: true, body }` (the response body as JSON text) or
`{ ok: false, retryable, message }` (`packages/chat-crypto/src/transport.ts`).
The mapping from each request kind:

| `kind` | HTTP | Notes |
|---|---|---|
| `keys-upload` | `POST /_matrix/client/v3/keys/upload` | Body unchanged |
| `keys-query` | `POST /_matrix/client/v3/keys/query` | Body unchanged |
| `keys-claim` | `POST /_matrix/client/v3/keys/claim` | Body unchanged |
| `to-device` | `PUT /_matrix/client/v3/sendToDevice/{eventType}/{txnId}` | Path segments URL-encoded |
| `signature-upload` | `POST /_matrix/client/v3/keys/signatures/upload` | `id` may be null |
| `signing-keys-upload` | `POST /_matrix/client/v3/keys/device_signing/upload` | **A 401 carrying `flows` is answered `{ ok: false, retryable: false }`. It is never completed.** |
| `room-message` | `PUT /_matrix/client/v3/rooms/{roomId}/send/{eventType}/{txnId}` | Emitted by the binding (`packages/chat-crypto/src/wasm/core.ts:224`, `:241`), for example for in-room verification |

The rules for every request:

- **Auth.** `Authorization: Bearer <access token>`, never a query parameter,
  so no token reaches a logged URL.
- **Body.** Sent byte for byte as the machine wrote it; the transport never
  parses and re-serialises it.
- **Success.** 2xx and a body that parses as a JSON **object**; anything else
  is a failure. The driver checks this too (`isAnswer`, README rules table).
- **Retryable.** A network error, an abort, 5xx, 429 (after honouring
  `retry_after_ms`, inside the deadline), and a 401 `M_UNKNOWN_TOKEN` that a
  refresh did not fix in time.
- **Not retryable.** Any other 4xx, and every 401 carrying `flows`, whatever
  the request kind. S5 has no code that completes interactive auth at all. The
  backend's reset flow (`POST /matrix/identity-reset`) must not be reachable
  from the chat client while the port offers no reset
  (`docs/matrix-identity.md` "Identity reset"; chat-crypto README, "Never
  complete interactive auth on `signing-keys-upload`").
- **Token refresh.** On 401 `M_UNKNOWN_TOKEN` with `soft_logout` or an expired
  access token: one `POST /_matrix/client/v3/refresh`, then the request once
  more. Only the owner tab refreshes (one tab, so no refresh-token race). If
  the refresh token is dead, ask the bridge for a new login token
  (`POST /matrix/session`) and `POST /login` with **this device's own
  `device_id`**, so the keys and the store still match
  (`docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md` §2.4).
- **Abort and deadline.** The worker protocol aborts `signal` at its
  transport deadline (120 s; README "Timeouts"). The transport passes
  `signal` to `fetch`, then answers a retryable failure once `fetch` has
  settled. **Every `send` settles**: the one-key-upload gate stays closed
  until it does. The transport adds no deadline of its own longer than 120 s.
  A hand-over or sign-out aborts every request in flight.
- **Messages.** The `message` in a failure is a fixed text per kind (for
  example "keys-claim failed: 503"). It carries no URL, no user id and no
  body. The transport logs its own detail through the redacting logger; the
  port already replaces it with its own fixed text
  (README, "The transport's failures reach the UI only as the fixed message
  of the request kind").

### A.5 The client-server calls S5 itself makes

Login and session: `GET /_matrix/client/versions` and `GET …/v3/capabilities`
at start; `POST …/v3/login` (`org.matrix.login.jwt`, `refresh_token: true`,
`initial_device_display_name`); `POST …/v3/refresh`; `POST …/v3/logout`.
Rooms: `POST …/v3/createRoom`; `POST …/v3/rooms/{id}/invite`;
`POST …/v3/join/{id}`; `POST …/v3/rooms/{id}/leave`; `…/forget`;
`GET …/v3/rooms/{id}/messages`; `GET …/v3/rooms/{id}/members` (or
`joined_members`); `PUT …/v3/rooms/{id}/send/m.room.encrypted/{txnId}`.
Read state: `POST …/v3/rooms/{id}/read_markers`; receipts. Account data:
`PUT …/v3/user/{id}/account_data/m.direct`. Profile:
`GET …/v3/profile/{id}` (to confirm an exact id entered for another home).
Devices: `GET …/v3/devices` (names and last-seen of our own devices; removal
goes through the backend, `docs/matrix-identity.md` "Devices"). Filter:
`POST …/v3/user/{id}/filter`.

**Never called**: `/room_keys/*` (key backup), `/dehydrated_device`,
`/_matrix/media/*` and `/_matrix/client/v1/media/*` (no attachments in S5;
see D.6), `preview_url`, `/register`, `/user_directory/search` (no directory;
`docs/matrix-identity.md` "Finding colleagues"), `/keys/changes`. A unit test
should list every path the HTTP layer can build and fail on any outside an
allowlist.

**Room creation.** `createRoom` with `preset: "private_chat"`,
`is_direct: true` for a DM, and `initial_state` holding
`m.room.encryption` with the hybrid algorithm (the binding names it:
`hybridRoomAlgorithm()`, `packages/matrix-crypto/README.md` "What it adds"),
`m.room.history_visibility` `joined` (D-ORG-POLICY: no prior history for new
members), `m.room.guest_access` `forbidden`, and `join_rule: invite`. The
client feeds the room's encryption state to `setRoomEncryption` before the
first send, and sends to `members` = the joined members only (the port's
`EncryptInput.members`: "joined, and invited where history visibility
allows", `packages/chat-crypto/src/port.ts:370`). [inferred: the exact
preset and state set; the harness's proof uses plain rooms.]

### A.6 The sync loop

- **Filter.** Presence off (`presence.not_types: ["*"]`); timeline `limit`
  about 20; `lazy_load_members: true`; account data `m.direct` (and, from
  S8, `m.ignored_user_list`); ephemeral receipts only (no typing by default;
  section H). Event fields are not trimmed: the crypto needs whole events.
  The filter id is stored with `since`.
- **Long poll.** `GET /v3/sync?since=…&timeout=30000&set_presence=offline&filter=…`.
- **Order of work for one response**, the README's order
  ("How S5, S6, S7 and S8 use it"):
  1. `receiveSync({ since, nextBatch, toDevice, deviceLists, oneTimeKeyCounts, unusedFallbackKeyTypes })`.
     Only after it answers `ok`:
  2. feed every `m.room.encryption` state event (state and timeline) to
     `setRoomEncryption`;
  3. apply room state, invites, timelines and account data to the client's
     own store, and **persist `nextBatch` in the same IndexedDB transaction**
     as those room changes;
  4. `takeEvents()`, and dispatch verification, identity-change, prekey and
     module events to the UI;
  5. for each `roomKeys` entry, retry decrypting that session's pending
     events;
  6. decrypt new timeline events for visible rooms.
- **Two positions.** The driver keeps its own released position and refuses a
  sync whose `since` is not it (`syncGate`, `packages/chat-crypto/src/driver.ts:834`).
  It hands back the same result for the **same** sync after a lost answer
  (`storedResult`, `driver.ts:1170`, matched by a digest of the sync's
  contents). The client's `since` is authoritative for room data. If the
  client's own write in step 3 fails, its next request uses the old `since`.
  If the server returns the identical batch, the driver answers from storage.
  If not, the driver answers `sync-out-of-order`. **The client then starts
  over with an initial sync (`since: null`), which is always accepted
  (README "Starting over"). It never adopts `expectedSince` blindly**, because
  that would skip room data the client never stored. [inferred from the code
  read; a test in C2 must pin it.]
- **To-device and device lists** go only to `receiveSync`. The client never
  reads `to_device` itself. It reads the port's `toDevice` output (each event
  once, with a stable `id`).
- **One-time-key counts** go through `receiveSync` unchanged. The driver
  carries the last known counts on earlier slices (README "Large syncs").
- **Errors.** `sync-failed`: keep `since`, refetch from the same `since`
  (it resumes). `sync-unprocessable`, `M_UNKNOWN_POS`: initial sync.
  `module-stopped`: `recreate()` (the worker client starts a new worker),
  then the same sync. `storage-failed`: stop and show "storage full" (D.5),
  retry with backoff. `store-deleted`: stop and run the store-deleted flow
  (C.4). `followUpError` on an `ok` result: persist `nextBatch`, then handle
  the error (README, `SyncOutput.followUpError`).
- **Backoff.** On a retryable network failure: 1 s, doubling to 60 s, with
  jitter; `retry_after_ms` honoured; reset on success. A
  `module-stopped` from the page's timeout on the same sync more than twice:
  show "syncing is held up" (README "A hang only the page timeout catches").
- **Keep syncing.** The loop runs whenever the owner tab is open and the chat
  is unlocked or waiting for verification: held first messages are released
  only by a later sync (README "Held first messages"), and verification
  needs to-device delivery.
- **A tab that is not the owner** runs no sync, no crypto and no Matrix
  calls (B).

### A.7 Every caller duty, mapped to a component

From `packages/chat-crypto/README.md` "The caller's duties" and the rules
elsewhere in it:

| Duty | Component (section G package) |
|---|---|
| Keep syncing | Sync loop (C2) |
| Trust fixed at first use; never upgrade an old message after a verification | Timeline renderer stores `trust` with the decrypted event and never re-reads it (C4, C6) |
| One owner per store; decrypt-only holds the same lease | Owner lock (E1) and session lifecycle (C3); S5 opens no decrypt-only reader |
| Store errors: `wrong-passphrase`, `store-incomplete`, `store-unavailable` (both forms), `store-deleted` | Session lifecycle (C3), table in C.5 |
| `own-identity-not-ready` (`identity-not-accepted`): keep the message, offer the bootstrap; `verify-this-device`: offer verification | Composer and lock screen (C4, C6) |
| No device left: say so plainly; offer no reset | Lock screen copy (C6) |
| `sync-unprocessable`: initial sync, retry pending decryptions | Sync loop (C2) |
| `sync-failed`: same sync again; `module-stopped`: `recreate()` then the same | Sync loop (C2) |
| `possiblyProcessedToDevice`, `droppedToDevice.refused/trapped` > 0: retry pending decryptions, say a verification may need restarting, log details | Sync loop (C2) and verification UI (C6) |
| A hang only the page timeout catches: say syncing is held up | Status line (C4) |
| Transport failures reach the UI only as fixed text | Transport (C1) |
| Never complete interactive auth on `signing-keys-upload` | Transport (C1), with a test that a 401 with flows is a non-retryable failure and nothing else is sent |
| Passphrase: per-device random secret, kept on the device, never sent | Device secret (C3) |
| A unique field in every to-device event the client sends | S5 sends no to-device event of its own; all come from the machine. C1 has a test that the transport sends no to-device body it did not get from the port |
| `destroy()` at sign-out and when the store's data was found lost | Session lifecycle (C3) |
| `forbidTestDoubles()` at start-up in every realm | Page bootstrap and worker entry (C3, F2) |
| Storage full fails closed: say storage is full, not "undecryptable" | Timeline and status (C4) |
| Replay records grow and are never pruned | Nothing to build; the valve is an open owner decision (README; section H) |
| Notifications are hints | S5 shows no notifications from a decrypt-only reader (none exists on web) |
| `unverifiable` needs its own caution | Message renderer (C4) |
| Sealed storage's limits (local write access out of scope) | Threat-model text in the device settings help (C6) |
| QR scanning needs a camera and a byte-mode decoder | Deferred: emoji only in S5 (D.4) |
| Decryption cost about 6.6 ms per message: budget, decrypt ahead of the scroll | Timeline window (C2) |
| Feed every `m.room.encryption` to `setRoomEncryption` | Sync loop (C2) |
| Send the content `encryptRoomEvent` returns, with the joined members | Send path (C2) |
| S6's seam: agents are kept out of room keys only by the member list | Send path takes members from one function that S6 will filter (C2; D.7) |

---

## B. The process model in the browser

### B.1 Where the crypto runs: a dedicated worker

The package is built for a dedicated worker. `CryptoWorkerClient` spawns and
terminates it, and `recreate()` after a stop with `restartRealm: true` replaces
the worker, because a WebAssembly module cannot be unloaded
(`packages/chat-crypto/README.md` "A stopped module and `recreate()`", "The
worker protocol"). The web app already starts module workers this way
(`frontend/src/app/lib/voice/browserModels.ts:221`,
`new Worker(new URL("./browserModels.worker.ts", import.meta.url), { type: "module" })`).

A **shared worker** is not recommended. It would let several tabs share one
machine, but the client protocol assumes it can terminate and replace the
worker, and shared workers are missing from Chrome on Android
[external]. The bindings design rejected the related "leader tab with
proxies" design as more code and more failure modes for a feature S5 does not
need (§3.5).

### B.2 One owner per store across tabs (S3.7e)

The design is the one probed in the bindings design §3.5 [BUILT there in
scratch]:

- A tab that opens the chat requests a Web Lock named per account and free of
  the product name, for example `chat-crypto:<matrix user id>`. It holds the
  lock for as long as it owns the store. Inside the lock it spawns the worker
  and opens the store.
- A second tab waits on the same lock. It shows "Chat is open in another
  tab" and a "Use here" button.
- "Use here" posts a release request on a `BroadcastChannel`. The owner stops
  its sync loop, aborts transport requests, lets in-flight port calls answer,
  calls `close()`, terminates the worker and releases the lock. If that does
  not happen within about 5 s, the new tab requests the lock with
  `steal: true`. A tab whose lock is stolen gets an `AbortError` on its lock
  promise; it stops making port calls at once and shows the notice.
- The new owner always opens from the store (no cached machine survives a
  hand-over).
- Background tabs keep the lock: Web Locks do not depend on timers (probe in
  the bindings design §3.5).
- Without `navigator.locks` (Safari before 15.4, some private modes), the
  chat refuses to open with "This browser can't run encrypted chat" rather
  than run without the lock (bindings design §9 risk 11).

**What a tab that is not the owner can do**: nothing with chat but show the
notice and the "Use here" button. It cannot open the store decrypt-only. That
needs the owner's lease while it opens, and keys that arrive later need a
reopen (README "Two processes on one store"). It must not call the
homeserver either, which also keeps refresh-token rotation in one tab.

**Tab close or crash.** The browser releases the lock with the tab. Whatever
sync was in flight is in the driver's in-flight record and resumes in the
next owner (README "A stop in the middle"). A transport request in flight at
the crash may have reached the server. The driver's one-upload gate and its
"read the server before uploading again" rule cover the identity upload
(README, "One at a time, and read before sending").

**Sign-out in another tab.** The app already broadcasts auth state between
tabs (`frontend/src/app/contexts/AuthContext.tsx:111`). The owner tab must
treat a sign-out broadcast as a sign-out of the chat (C.3).

### B.3 Service worker

None exists. There is no service-worker registration in `frontend/src`
(searched for `serviceWorker`; the only `sw.js` files are dayjs locales under
`node_modules`). S5 adds none. Web push is out of scope: content-free push is
S7's, and on the web there is no app to decrypt a notification while closed.
The owner tab may show an in-page unread count and title change. A system
notification from an open tab would be optional and content-free ("New
message"). [recommendation]

### B.4 What S3.7e adds to the package, and what S5 does

| `packages/chat-crypto` (S3.7e) | `frontend/` (S5) |
|---|---|
| An `ownership` module: acquire (with feature detection), release, hand-over request and answer over `BroadcastChannel`, steal after a bound, the "lost" signal | Calling it before spawning the worker; the notice and "Use here" UI; stopping the sync loop and transport on release or loss |
| Its two-tab headless-Chrome test: wait, release hand-over with re-creation from the store, steal, background hold (bindings design §8 row S3.7e) | The two-tab flow in the opt-in browser test (F) |
| A rule in the README's rules table with its control test | |

E1 should live in a new file (for example `src/ownership.ts`) with an export
from `src/index.ts`, and leave `src/driver.ts` alone, because a follow-up
branch is editing it (the goal file's `now.next_action`).

### B.5 Firefox and Safari: unproven

- **Firefox**: IndexedDB compare-and-swap in Firefox is unproven (goal file
  `now.belief.main_uncertainty`). The series' IndexedDB tests could not start
  Firefox on the build machine (`packages/matrix-crypto/README.md`, around
  line 1810). `WasmCrypto` reads `indexedDB.databases()` to refuse an
  incomplete store (`packages/chat-crypto/src/idb-storage.ts:155`). Where the
  platform cannot list databases, that check is skipped (README "Two tabs and
  `destroy()`"). Firefox has had `databases()` since version 126 [external].
- **Safari**: WebKit closes IndexedDB connections when a page is backgrounded
  (`port.ts:128`, `store-unavailable`). Web Locks need Safari 15.4 or later
  (bindings design §9). Safari also deletes a site's script-writable storage
  after seven days without a visit, for sites not added to the home screen
  [external: WebKit's tracking-prevention policy, not checked here]. For chat
  that means a lost device and no history. `navigator.storage.persist()` may
  not prevent it [external].
- **Recommendation.** S5 supports Chrome and Edge first and gates the chat on
  feature detection (Web Locks, module workers, `indexedDB`,
  `crypto.subtle`). Run Firefox and WebKit through the opt-in browser test as
  soon as it exists (Playwright drives both [external]). Until they pass, say
  in the chat's help text which browsers are tested. Do not block them by
  user-agent.

---

## C. The store passphrase and the device lifecycle

### C.1 The passphrase

The duty: "a per-device random secret (32 random bytes, encoded), made when
the device first opens its store, kept on this device only … and never sent
anywhere. It is not the account password. Losing it loses the device"
(`packages/chat-crypto/README.md` "The caller's duties"). HKDF, not a slow
hash, derives the sealing keys, because the secret is random (README "What
the driver stores").

**Recommendation.**

- Generate it in the **worker** with `crypto.getRandomValues`, encode it as
  unpadded base64url, and keep it in its own IndexedDB database (for example
  `<storeName>::device-secret`) on the app's origin. Write it **before** the
  first `open`, and read it back before `open`. If the read fails, open
  nothing. **Never** generate a second one for an existing store; that is
  the `wrong-passphrase` case, which is a client bug (README, store-errors
  table).
- The page never sees the secret. Only the worker reads it and passes it to
  `open` inside the worker. (`CryptoWorkerClient.open` takes `OpenParams`
  including `passphrase` from the page, `port.ts:164`, so either the worker
  entry fills it in, or E1/F2 add a small hook to the worker side. Decide
  that in E1; it must not touch `driver.ts`.) [design choice]
- **Wrapping it with a non-extractable WebCrypto key** stored in IndexedDB
  adds little. Such a key is still written to the browser profile on disk,
  and any script running in the origin can use it to unwrap the secret
  [external]. It stops only a raw copy of the IndexedDB files from being read
  without the browser. Recommend **no wrapping** in S5, and an honest
  statement instead.

**What a browser can and cannot protect** (for the device help text and the
threat model):

- It protects the store against the **homeserver and the operator**: they
  never see the secret, so they cannot read the sealed driver records or
  grind replay digests (README "The replay records", "The digest").
- It does **not** protect against someone who can read the browser profile
  on disk, malware on the computer, or script injected into the app's origin.
  Script injected into the origin is a total compromise of any web-delivered
  crypto client. This is why the goal file forbids calling the mobile shell
  that loads server code end-to-end encrypted (`value.goodharting_would_be`),
  and the same limit applies to the web client. Say so in plain words.
- Sealing does not detect a deleted or rolled-back bucket (README "Sealed
  storage's limits"): local write access is out of scope.

**Clearing site data** deletes the store, the driver's database and the
secret together. An open port answers `store-deleted` to every call (README
"Two tabs and `destroy()`"). The flow: `close()`, `destroy()`, then sign in
again as a new device (README's table). The old Matrix device still exists on
the homeserver, with its keys. Offer to remove it in the device list (C.6),
because the client no longer knows its id.

### C.2 Store naming

One store per Matrix account: `storeName` derived from the Matrix user id in
a name-neutral form (for example `chat:<url-encoded user id>`). Store the
device id, access token and refresh token in the client's own IndexedDB
database beside it (the S4b design left the location to S5, §2.4). Seal them
with keys derived from the device secret through the same HKDF approach, or
keep them in the worker's database. They are bearer tokens for this device.
[recommendation]

### C.3 Relation to the app session

- **Sign-out here** (the app's own sign-out): the owner tab calls Matrix
  `POST /logout` with its own access token, which deletes the device on the
  homeserver, then `destroy(storeName)`, then deletes the device secret. If
  `/logout` fails (offline), still destroy locally, and leave the stale device
  for removal from another device's list (`DELETE /matrix/devices/:id`) or by
  account-wide removal. This is D-S4-SIGNOUT
  (`docs/matrix-identity.md` "Devices"; S4b design §2.4 and §10), and the
  chat-crypto README's "`destroy()` at sign-out". The sign-out dialog says
  that messages received on this browser will not come back (S4b §2.4
  gives the wording).
- **The app session expires** (not a sign-out): stop syncing and lock the
  chat. Do **not** destroy. Resume after the person signs in again as the
  **same** app user. If a different app user signs in on the same browser,
  the first user's store must already be gone (sign-out destroyed it). If it
  is not (an expiry, then another user), refuse to open the other account's
  store and offer to remove it. [recommendation]
- **"Sign out everywhere"** here does not remove chat devices today
  (`docs/matrix-identity.md` "Devices"). The chat's device settings offer
  `POST /matrix/devices/remove-all` explicitly.
- **D-FRESH-SIGNIN**: removing devices needs a sign-in in the last five
  minutes and no credential change in the last 24 hours. The client maps
  `403 recent_sign_in_required` to a "sign in again to continue" prompt
  (`docs/matrix-identity.md` "Fresh sign-in", "Cooling-off").

### C.4 First run on a device

1. `GET /matrix/account`. `enabled: false` hides the chat.
2. `POST /matrix/session` gives a 60-second login token. `POST /login` with
   `org.matrix.login.jwt`, `refresh_token: true`, and a generic
   `initial_device_display_name` (section H: device names are visible to
   contacts through `/keys/query`).
3. Acquire the owner lock, spawn the worker, read or make the device secret,
   `open`.
4. `crossSigningStatus()`:
   - `needs-bootstrap` with `heldIdentity: "none"`: call
     `bootstrapCrossSigning()` automatically, without asking (D-TRUST-RULE
     default: "S4 bootstraps cross-signing automatically at first login";
     `packages/matrix-crypto/README.md` "Product consequences").
   - `needs-bootstrap` with `heldIdentity: "unaccepted"`: an earlier upload
     did not land; call it again (it sends the same keys).
   - `identity-exists` from the bootstrap, or `verify-this-device`: show the
     lock screen "Approve this browser from another device of yours" and
     start `startVerification(ourUserId, null)` (S4b design §5).
   - `waiting-for-secrets`: "Finishing set-up…"; keep syncing.
   - `ready`: unlock the chat.
5. On first unlock of a new device: the no-history notice, "This browser can
   read messages from now on. It cannot show earlier ones" (S4b §5;
   D-RECOVERY default).

### C.5 The store errors in the UI

From the README's store-errors table, unchanged in meaning:

| Error | What the UI does |
|---|---|
| `wrong-passphrase` | Never destroy. Log it as a client bug and show "Chat couldn't be opened on this browser" with a "Try again" button. This should not happen, because the device keeps its own secret. |
| `store-incomplete` | `destroy()` again, then sign in as a new device; say "Chat was reset on this browser". |
| `store-unavailable` (full open) | `recreate()` (or close and open). Delete nothing. After three failures: "Chat storage isn't available right now" with "Try again". |
| `store-unavailable` from a decrypt-only open | Not used on the web. |
| `store-deleted` | Close the port, `destroy()` what is left, sign in as a new device; say "This browser's chat data was cleared. Messages you received here can't be shown again." |

### C.6 The lost-all-devices case

Identity reset is absent from the port (`packages/chat-crypto/README.md`
"What the port does not offer"; design in
`packages/chat-crypto/docs/staged-identity-reset.md`). D-EMAIL-SENDER keeps
resets unavailable even on the backend until the owner chooses a sender
(goal file). So the lock screen says, in plain words:

> "To use chat here, approve this browser from another device where your chat
> is open. If you no longer have any such device, your chat can't be
> recovered on this account. Your past messages can't be recovered either."

It offers: "Show my devices" (the backend's list, `GET /matrix/devices`, so
the person can remove ones they lost) and "Contact your administrator". It
does **not** offer "Reset" while the port lacks one. When S3.7g lands, this
screen is where the reset goes, behind the fresh sign-in.

### C.7 Account deletion

The backend closes the chat account first, before any other data
(`docs/matrix-identity.md` "Account deletion"). The client's part: the
existing delete-account flow signs the person out, and the owner tab's
sign-out path destroys the store. The in-app deletion wording is S8's.
`docs/app-store-readiness.md` records that the current dialog's wording is
untrue (Account deletion row).

---

## D. The product surface for S5 (web only)

### D.1 Where it lives

- **Route**: a new route group under `frontend/src/app/(pages)/chat/`
  (`/chat` for the room list and an empty room pane, `/chat/[roomId]` for a
  room). The existing `/assistant/chat/[id]` is the AI assistant and is not
  reused (D.8).
- **Navigation**: one entry in `frontend/src/app/components/shared/AppSidebar.tsx`,
  shown only when the feature is on (G.0).
- **Feature code**: `frontend/src/app/components/directchat/` (a new feature
  folder; the name only needs to stay clear of `components/chat/`, which
  holds an icon). Logic in `frontend/src/app/lib/chat/` and hooks in
  `frontend/src/app/hooks/`, each with a colocated test (AGENTS.md "Frontend
  Structure").
- **Backend calls** for the bridge go in `frontend/src/app/lib/mikeApi.ts`,
  with the `Matrix*` types from `@mike/contracts` (AGENTS.md). Homeserver
  calls are **not** backend calls and live in the chat's own HTTP layer.

### D.2 Primitives reused, in AGENTS.md's search order

1. `frontend/src/app/components/ui/`: `search-bar` (room list filter,
   colleague search), `input` and `form-field` (exact-id entry, room name),
   `empty-state` (no rooms, no messages), `liquid-dropdown` over
   `dropdown-menu` (room and message menus), `liquid-surface` constants.
2. `frontend/src/shared/ui/`: `PillButtonUI` (primary actions: Accept
   invite, Start chat, Accept identity change), `TextButtonUI` (secondary:
   Decline, Details, Show my devices), `GlassCardUI` (lock screen, invite
   card, verification card), `GlassIconButtonUI` (icon buttons, with
   `aria-label`), `TextSlabUI` (old and new safety codes side by side),
   `ModalUI` (via the web adapter), `ToggleSwitchUI` (settings), `CloseButton`.
3. `frontend/src/app/components/shared/`: `PageHeader`, `ChatPanelHeader`
   (if its props fit a room header; read it first), `FullScreenLoader` (store
   opening), `TablePrimitive`'s `SkeletonLine` and `SkeletonDot` (room list
   and timeline loading states), `AddUserInput` (read it first: it may fit
   the invite field).
4. `frontend/src/app/components/modals/` and `popups/`: `Modal`,
   `ConfirmPopup` (leave room, sign out of chat everywhere), `WarningPopup`
   (identity change details).
5. `frontend/src/app/components/directchat/`: the feature's own pieces
   (room list row, timeline, message, composer, member list, verification
   flow, lock screen).

Informational state (verified, not verified, invited, encrypted) is plain
text with a Lucide icon and an accessible label, not a pill (AGENTS.md "UI
and Design"). Full user ids (`@name:server`) stay fully visible and wrap
(AGENTS.md content-fitting rules).

### D.3 Screens and states (the minimum)

| Screen | States |
|---|---|
| Gate | Feature off (no entry at all); unsupported browser; open in another tab ("Use here"); store opening (loader); session expired (locked) |
| Lock screen (this device) | Setting up (bootstrap running); bootstrap failed (retry; the message is kept); approve this browser (verification waiting); no other device (C.6); waiting for keys; storage full; store cleared |
| Room list | Rooms with name or the other person's id, last activity time, unread count; invites in their own section; loading skeleton; empty state; filter |
| Invite card (consent before contact) | Who invited (display name **and** full id), their server, "Accept" and "Decline". Nothing from the inviter (no message, no avatar) shows before accepting [recommendation] |
| New chat | Colleague picker (`POST /matrix/contacts/resolve`, one organisation at a time); exact-id entry for another server, checked with `/profile`; DM or group with a name |
| Room view | Header (name, member count, encryption statement); timeline with day separators; composer; banners (identity change, own device not ready, storage full, syncing held up); the "no earlier messages" line at the start of what this device can read |
| Member list | Each member's display name, full id, and identity state in plain text (verified, not verified, changed); "Verify" per member; invite, leave |
| Verification | Request sent or incoming; the seven emoji with their names; confirm or "They don't match"; done; cancelled with the reason in plain words |
| Identity change | Banner in each affected room's composer; Details with old and new codes; Accept (pinned contact) or Accept and verify again (verified contact) |
| Devices (chat settings) | This device; other devices of mine (name, last seen; "Remove"); "Sign out of chat everywhere"; the no-recovery statement |

### D.4 Verification on the web: emoji, not QR, in S5

The port offers both (`port.ts:575-616`). QR scanning needs a camera and a
decoder that returns raw bytes. A text-mode decoder corrupts the binary
payload (README, "QR scanning"). QR showing needs only an encoder, but its use
is a phone scanning the browser, which arrives with S7. `FakeCrypto` cannot
show a QR code (README "`FakeCrypto`"), so a QR UI could not be unit-tested
the usual way. **Recommend emoji only in S5**: request, accept, compare
seven emoji, confirm or reject. Never offer "sign in with QR": QR login is
refused (`packages/matrix-crypto/README.md` "Product consequences"). Showing
a QR code moves to S7 (section H).

### D.5 Every verdict and error the port returns, as a person sees it

**Decryption outcomes** (`DecryptOutcome`, `port.ts:417-473`):

| Outcome | What the person sees |
|---|---|
| `decrypted`, `replayCheck: "recorded"` or `"same"` | The message. A sender-trust mark from `trust` (below) |
| `decrypted`, `replayCheck: "unverifiable"` | The message with a distinct caution line: "This sender's device is not following the rules for this conversation. Copies of this message can't be detected." (README "`unverifiable` needs its own caution") |
| `decrypted`, `replayCheck: "not-recorded"` | Cannot happen in the web client (no decrypt-only reader). Treat as `recorded` and log |
| `replay` | Show only the earliest copy by `origin_server_ts` (when `earlierThanFirstSeen`, this one, with `earlierCopy`'s content). Hide the other, with a line "A repeated copy of a message was hidden" (README "The first-seen edge") |
| `undecryptable`, `missing-key` | "Waiting for this message's key…". If it persists after a few syncs: "This message can't be read on this device", plus "It was sent before this device joined or was approved" when that is the case |
| `undecryptable`, `not-hybrid` | "This message wasn't sent with this app's encryption and can't be shown" |
| `undecryptable`, `sender-mismatch` | "This message's sender couldn't be confirmed, so it isn't shown" |
| `undecryptable`, `failed` | "This message can't be read" |
| `withheldCode` present | Use it to choose the text above where it says more (for example, the sender's device didn't share the key) |

**Sender trust** (`SenderTrust`, `port.ts:393`), fixed at first use, never
upgraded: `verified` shows a check icon with the label "Verified";
`unverified` shows nothing on each message, and "Not verified" in the member
list; `identity-changed`, `unsigned-device`, `unknown-device` and
`insecure-source` each show a warning icon with a short plain reason ("sent
from a device its owner hasn't approved", and so on). Use `shieldStrict`'s
colour only together with text (AGENTS.md accessibility baseline).

**Send-path errors** (`CryptoError`, `port.ts:41-158`):

| Error | What the person sees |
|---|---|
| `identity-needs-acknowledgement` (`users`) | The composer keeps the text. Banner: "<name>'s identity changed. Messages in this room are paused until you accept the change." Accept, Details |
| `own-identity-not-ready`, `identity-not-accepted` | "This device isn't set up yet." Retry set-up (the bootstrap); the message is kept |
| `own-identity-not-ready`, `device-not-verified` | "Approve this browser from another device to send messages" |
| `own-identity-not-ready`, `cross-signing-not-set-up` | "Setting up chat on this account…" (runs the bootstrap) |
| `room-not-encrypted` | Never send in plaintext. "This room isn't encrypted, so messages can't be sent from this app" |
| `room-unsupported` | "This room uses encryption this app doesn't support" |
| `room-key-not-shared`, `claims-did-not-settle` | "Couldn't reach everyone's devices. Try again" (message kept) |
| `transport-failed` (retryable) | "Not sent. Retrying…" then "Not sent. Retry" |
| `transport-failed` (not retryable) | "Not sent" with Retry; logged |
| `storage-failed` | "Storage on this device is full. Free some space to keep reading and sending." Never shown as "can't be read" (README "Storage full fails closed") |
| `module-stopped` | Automatic `recreate()`, then one automatic retry; if it fails again, "Chat stopped unexpectedly. Reload" |
| `store-deleted`, `store-unavailable`, `store-incomplete` | The lock-screen flows in C.5 |
| `not-open`, `already-open`, `store-in-use`, `invalid-argument`, `sync-in-flight`, `protocol-mismatch`, `internal` | Client bugs or races: log, "Something went wrong. Try again", never the message text (AGENTS.md: no raw errors in the UI; `frontend/src/app/lib/userFacingError.ts`) |

**Sync-side outputs**: `possiblyProcessedToDevice` or a `refused`/`trapped`
drop above zero shows a quiet line in any open verification: "If a
verification was in progress, start it again." Events `replay-detected`,
`prekey-health` (problems: show "This device's encryption keys need
attention" in device settings, and log), `module-stopped` and
`events-dropped` (log) are handled as listed.

**Unsent messages** stay in memory only. A plaintext outbox written to
IndexedDB would be a copy outside the sealed store [recommendation]. Closing
the tab loses an unsent draft; say so only if a draft exists.

### D.6 Text only; what S5 leaves out

The port has no attachment encryption ("Encrypted media" in "What the port
does not offer"). S5 therefore sends `m.room.message` with `msgtype: "m.text"`
and a plain `body` only, inside `m.room.encrypted`. No formatted HTML is
rendered (no `formatted_body` rendering; links are linkified text with no
preview). No avatars or media are fetched (no media endpoints). No
reactions, edits, replies or threads in S5. They are ordinary later work and
need no new crypto [recommendation; leave room in the event-kind registry,
D.7].

**Plaintext events in an encrypted room.** A stock client, or a hostile
member, can send an unencrypted `m.room.message` into the room; the server
accepts it [inferred]. The client never renders one as a normal message. It
shows "A message was sent without encryption and isn't shown" (section H for
the option of showing it with a warning). This is part of the "stock client
… cannot send" acceptance item (goal file `finish.acceptance`, third row).

### D.7 Seams for S6, S7 and S8

- **S6 (agents and embeds).** One event-kind registry decides how a decrypted
  event renders. In S5 it knows exactly one human kind (`m.room.message` /
  `m.text`). Every other decrypted type renders as "This content can't be
  shown here yet". S6 registers `x.artifact.embed` with the uniform URL embed
  renderer. **The renderer for human prose takes a `senderKind` argument
  that S5 always sets to `"human"`, and refuses to render prose for any other
  kind.** So when S6 classifies agent devices, agent prose can never fall
  through to a human bubble (goal `must_preserve`, the fourth item). The send
  path takes its member list from one function (`recipientsFor(roomId)`) that
  S6 will filter to exclude agent devices from human Megolm keys (README "S6
  (agents)"). The composer has **no mention autocomplete and no `@`
  handling**. `@text` stays text, and `m.mentions` is sent empty (goal
  `must_preserve`, the third item; the owner's 2026-12-10 clarification).
  A test asserts that typing `@` opens nothing.
- **S7 (mobile).** All client logic depends on `CryptoPort` only, never on
  `WasmCrypto` or the worker (the README's S7 plan). The worker spawn and
  the owner lock sit behind one `openCryptoPort()` factory that S7 replaces.
- **S8 (safety).** Room and message menus get a slot for "Report" and
  "Block" that S5 leaves empty. The room-list query reads
  `m.ignored_user_list` through the same account-data reducer so S8 can add
  blocking. Invites already need acceptance. The terms-acceptance gate is a
  step in the Gate screen that S8 fills.

### D.8 What not to reuse from the assistant chat

The assistant UI (`frontend/src/app/components/assistant/ChatInput.tsx`,
2,042 lines; `ChatThread.tsx`, 1,118; `ChatView.tsx`, 1,524;
`frontend/src/app/hooks/useAssistantChat.ts`, 687) is built around one
person talking to a model. It has model selection, voice, slash-command
workflows (`ChatInput.tsx:36-48`), a queue, branching, citations and an SSE
stream. **None of its state or input model is reused for people talking to
people**: reusing the composer would bring slash commands, and the thread
model would bring assistant turns into a human room. What can be reused is
presentational: the liquid-glass constants (`LIQUID_GLASS_TRANSLUCENT_ACTION_CLASS`,
used by `ChatThread.tsx:22`), the scroll-to-bottom affordance pattern, and
day-separator and timestamp formatting if they are factored out of the
assistant code first (a small separate refactor, not part of S5).

### D.9 Federation and server wording (self-hosting posture)

The web client never asks for a server. It uses the install's own homeserver
through the bridge (`homeserver_base_url` from `POST /matrix/session`). The
owner's 2026-12-11 ruling places server selection on the mobile sign-in
screen (S7). Wording rules:

- People on another server are added by their full id only. Say "Their
  full chat address, like @name:their-server".
- A refused invite or join to a server not on the allowlist (Synapse answers
  502 or 403, and the two cannot be told apart, `infra/matrix-local/README.md`
  proof item 7): "That person's server can't be reached from here. It may not
  be connected to this one." (S4b design §8.1).
- Nothing presents this server as a public service
  (`docs/app-store-readiness.md`, "No public consumer chat server").
- No "end-to-end encrypted with …" claim beyond "Messages in this room are
  end-to-end encrypted"; nothing about the kind of cryptography (goal
  `must_preserve`, the first item).

---

## E. S3.7f: delivering the WASM module

### E.1 What there is to deliver

- **The binding**: built by `packages/matrix-crypto/wasm-binding/build.sh`
  into the shared build folder, ignored by git (`packages/matrix-crypto/README.md`
  "Building it"). Release module 5,371,170 bytes raw, 2,000,610 gzip -9,
  1,450,379 brotli 11 ("Sizes"). About 0.5 MB of JS beside it (bindings design §7).
- **The driver package**: `packages/chat-crypto`, consumed through its
  `exports`, which point at `dist/`, the TypeScript emit. `dist/` is ignored
  by git (`.gitignore` line 3). The README says never to import `src/`,
  whose relative imports end in `.ts` (README "Consuming it").

So **two** artefacts must reach the web build: the binding package and the
driver's JavaScript emit. The bindings design's §7 sketch
(`"@chat-crypto": ["../packages/chat-crypto/index.ts"]`, with the WASM under
`packages/chat-crypto/dist/`) predates the package and does not match its
layout. See the list of contradictions at the end.

### E.2 Where it is built: three options

| | Checked into git (built in a pinned container in CI) | Built in the frontend image | CI-published, fetched at image build |
|---|---|---|---|
| Image build | No Rust; a COPY | Rust, wasm-pack, wasm-opt 133, clang, two upstream clones: est. 10–15 min cold (bindings design §7); about 13 GB of `target/` (`docs/ci.md`, matrix-crypto row) | A download with a hash check |
| Disk rules (`AGENTS.md` "Build Output and Disk") | No cargo build outside CI | Every image build is a cargo build; the shared folder rule cannot apply inside Docker | None at build |
| Reproducibility | CI rebuilds and compares every file's sha256 | Each image gets its own bytes; nothing to compare against | The published bytes are trusted by hash; a separate check must prove they come from the source |
| Review | A binary diff of about 6 MB per rebuild (est.); reviewers review `BUILD-INFO` and the source change, and CI proves the bytes | Review the source | Review the source; trust the publisher |
| Supply chain | GitHub and crates.io only in CI | On every image's critical path (bindings design §7) | A new artefact host on every image's critical path |
| Repository size | About 6 MB per rebuild into history (est.); rebuilds are rare (only when the series, the pins or the wrapper change) | None | None |

**Recommendation: check it in**, as D-WEBSTACK's default says ("The built
WASM is checked in with a reproducibility check, so the frontend image needs
no Rust toolchain").

### E.3 The reproducibility evidence, and what it does not show

- Same machine, same path: the release `.wasm` was byte-identical across two
  builds (the brief's statement; the README records it only implicitly).
- **Across machines: not reproducible today.** "The module is
  byte-reproducible only from the same absolute checkout path: cargo's hashes
  of path dependencies include the path, and `--remap-path-prefix` fixes
  strings, not symbol hashes. It also embeds the host C compiler in its
  `producers` section (Apple clang 21 on the macOS build; Ubuntu's clang 18 in
  CI, which also compiles ring's wasm32 C differently)"
  (`packages/matrix-crypto/README.md` "S3.7f's entry criteria"). The sizes
  also move by about ±1.6 KB with the checkout path and the C compiler
  ("Sizes").
- So the rule is the README's: **build only in CI or a pinned container, from
  a fixed path, with a pinned clang, never on a laptop, with CI rebuilding the
  same bytes.**

**What proves the shipped bytes are the reviewed source's:**

1. A container image pinned by digest that holds rustc (the
   `rust-toolchain.toml` version), wasm-pack 0.14, the wasm-bindgen CLI
   0.2.130, binaryen `version_133`, clang, Node 22 and the two upstream clones
   at their pins. The build runs at a fixed path (for example `/build/src`).
   The image's own Dockerfile is in the repository.
2. `build.sh` inside it writes the package and `BUILD-INFO` (it already
   records the pins, series hashes, input hash, toolchain and every file's
   sha256, "Building it" step 4).
3. A `release-manifest` beside the checked-in files lists each file's sha256
   and the source inputs' hash. A CI job (in `matrix-crypto.yml`, or a small
   new workflow on the same paths) rebuilds in the same container and fails
   unless every sha256 matches. A second job fails if the checked-in
   manifest's input hash differs from this checkout's (stale artefact).
4. Consider stripping the `producers` section, as the README suggests. Then
   the clang version stops mattering for that section, though not for the
   compiled C itself.
5. **Not yet known**: whether the same container on an arm64 host (an Apple
   silicon laptop) and on CI's x86_64 runner gives the same bytes. Rust's wasm
   output should not depend on the host architecture, but ring's C is
   compiled by the container's clang, and that is unproven [inferred]. F0
   measures it. If they differ, the artefact producer is CI's x86_64 runner
   only, and a laptop checks under emulation (slow: the emulated Linux
   container took about 2.5 hours for the full matrix-crypto run, `docs/ci.md`).

### E.4 How `frontend/` consumes it

The rules: production code reaches outside `frontend/` only through a `paths`
alias that the Dockerfile copies to the same path. The architecture test
enforces both (`frontend/src/__tests__/architecture.test.ts`, rules 1 and 2;
`AGENTS.md` "Frontend Structure"). Today the image copies only
`packages/contracts` and `packages/brand` (`frontend/Dockerfile`).

**The constraint the earlier designs did not meet.** `turbopack.root` is
`frontend/` (`frontend/next.config.ts`), and the repository's own comment
says "Turbopack resolves nothing outside its root (frontend/)". The one alias
used today, `@mike/contracts`, is imported with `import type` only and so
never reaches the bundler. A runtime import of the binding through an alias
outside the root is the case the bindings design flagged as unverified ("For
an aliased path outside `frontend/`, `turbopack.root` may need to be the
repository root. This must be checked", §7).

**Two ways, to be settled by F0:**

- **(a) Prebuild copy, recommended.** A `frontend/scripts/copy-chat-crypto.mjs`
  run from `predev` and `prebuild` (the pattern of `copy-voice-web.mjs`,
  `frontend/package.json` lines 6 and 8) copies the checked-in release into
  `frontend/src/vendor/chat-crypto/` (ignored by git). It **refuses** if any
  file's sha256 differs from the release manifest. The Dockerfile gains
  `COPY packages/chat-crypto/release /packages/chat-crypto/release`; in the
  image `../packages` from `/app` is `/packages`, so the script's relative
  path works there as on a laptop. The worker imports from
  `@/vendor/chat-crypto/…`, inside the root. Add an architecture-test rule:
  the vendor folder is ignored by git, and the Dockerfile copies its source.
- **(b) An alias with a wider Turbopack root.** Only if F0 shows that
  changing `turbopack.root` to the repository root has no side effects on
  resolution, `node_modules` lookup, or the image layout (`/app` against
  `/packages`).

**Where the release lives.** `packages/chat-crypto/release/` (a new,
tracked folder; `dist/` stays ignored) holding:

- `binding/`: the built binding package, with `BUILD-INFO`, `LICENSE`
  (upstream's Apache-2.0), the AGPL text, `NOTICE`, and a generated
  third-party notice;
- `js/`: the driver's TypeScript emit (`main`, `wasm`, `worker-protocol`
  entry points only; **not** `testing`). The emit is deterministic for a pinned
  TypeScript, and CI rebuilds and compares it;
- `release-manifest`: sha256 of every file, and the input hashes.

Frontend **tests** may import `FakeCrypto` from
`packages/chat-crypto/src/testing` directly: test files may import from
outside `frontend/`, and `tsconfig.build.json` keeps them out of `next build`
(`AGENTS.md`). The vitest transform handles the `.ts` extensions [inferred;
C2 confirms].

### E.5 Licence notices (D-LICENCE)

The package declares `AGPL-3.0-only` but ships only upstream's Apache
`LICENSE`. The linked graph includes MPL-2.0, BSD-3-Clause, `ring` (Apache-2.0
AND ISC), Unicode-3.0 and BSL-1.0 crates, and today's `NOTICE` names only the
main components (`packages/matrix-crypto/README.md` "S3.7f's entry criteria",
"Licences"). S3.7f must:

- generate the third-party notice from the resolved `Cargo.lock` graph (each
  crate, version, licence and its licence text), in the container, and check
  it in with the artefact;
- ship the AGPL-3.0 text and the notice with the served files;
- make the notice reachable from the web app (for example an "Open-source
  licences" link in the chat's help). AGPL section 13 also asks for a source
  offer to network users [external]; the source address in the brand setting
  does not exist yet (goal file,
  2026-12-12 ruling), so the offer is dead until the owner creates it.

D-LICENCE's default (change no licence; counsel before S10) is unchanged.

### E.6 Bundle size and loading

- **Lazy only.** Nothing chat-related loads on other routes. The worker
  starts when a person opens `/chat` and the feature is on. The worker
  module imports the binding, and the binding's loader fetches the `.wasm`
  with `new URL(…, import.meta.url)`, which Next 16 with Turbopack bundled in
  the bindings design's scratch probe (§7) [built in scratch, not in this
  app].
- **Cost.** About 1.45 MB brotli or 2.0 MB gzip for the module (measured,
  "Sizes") plus about 0.5 MB raw JS (est. 120–150 KB compressed). Compile
  time on a slow phone is unmeasured. The worker's `ready` message gates the
  first call (README "The worker protocol").
- **Caching.** Next fingerprints bundled assets, so they can be cached long
  [inferred]. Whether `next start` compresses `.wasm` is unmeasured
  [inferred: Next compresses responses by default].

### E.7 CSP and cross-origin isolation

- **No CSP today**: `frontend/next.config.ts` sets no `headers()`, and
  `frontend/src/proxy.ts` sets only `Cache-Control` on `/`. If a CSP is added
  later it must allow `script-src 'wasm-unsafe-eval'` (WebAssembly
  compilation), `worker-src 'self'` and `connect-src` to the homeserver's
  origin [external].
- **No cross-origin isolation needed**: nothing here uses `SharedArrayBuffer`
  or threads. The voice feature also runs ONNX with one thread
  (`frontend/src/app/lib/voice/web/vad.worker.ts:44`) [inferred for the
  binding: built without the atomics feature].
- **CORS is unproven**: the browser calls the homeserver on another origin.
  The harness's proof runs from Node (`infra/matrix-local/proof.mjs`), so no
  browser has called it yet. Synapse is generally permissive on the client
  API [external]; C7's browser test is the first proof.

### E.8 What `next build` and the image need

`prebuild` runs the copy script (a). `next build` bundles the worker entry
(`frontend/src/app/lib/chat/crypto.worker.ts`), which imports the vendored
binding and `chat-crypto/wasm` and `chat-crypto/worker-protocol`, and calls
`forbidTestDoubles()`. The Docker image gains one COPY. F2 ends with
`docker build -f frontend/Dockerfile .` passing (AGENTS.md "Verification":
a Dockerfile or cross-boundary change must be verified by an image build), and
a page-free smoke import in the build (bindings design §8, row S3.7f).

---

## F. Testing strategy

| Layer | What it covers | Where it runs | Cost |
|---|---|---|---|
| Unit, against `FakeCrypto` and an in-memory fake homeserver | Transport mapping (every kind, 401-with-flows refusal, abort, retry, refresh); the sync loop's order, `since` handling and every sync error; room reducer; invites; send path and every send error's UI state; decrypt outcomes to UI; identity-change blocking; emoji verification flow; lock-screen states; store errors; owner-lock UI with a fake lock; feature flag off hides everything; `@` opens nothing; plaintext in an encrypted room is not rendered | Gating `CI` (frontend vitest) | Seconds; no new service |
| Node, against the real binding | The client's sync loop and send path against the real `WasmCrypto` and the in-memory homeserver of `packages/matrix-crypto/test-support/`: two clients exchange a message; a replay; an identity change | `matrix-crypto.yml` (not gating, needs the Rust build), or opt-in locally | Needs the binding build (about 35 minutes cold on a laptop, `docs/ci.md`) |
| Headless Chrome, package level | E1's two-tab lock and hand-over | `packages/chat-crypto` Chrome test in `matrix-crypto.yml` | As today's Chrome test |
| Browser, against the two-home harness | The acceptance evidence below | Opt-in script (for example `npm run test:chat-e2e`), and a non-gating workflow on chat paths; nightly once stable | The harness is about a minute warm (`infra/matrix-local/README.md`); plus the backend with the bridge on and the web app |

**What `FakeCrypto` cannot ship and cannot prove.** It refuses to construct
under `NODE_ENV=production`, after `forbidTestDoubles()`, or with a transport
not marked by `testTransport()`. Nothing in the main or `wasm` entry imports
it (README "`FakeCrypto`"). Its "ciphertext" carries the plaintext in a
field named `chat_crypto_test_double_NOT_ENCRYPTED` and its algorithm names
are its own. It proves none of these: real encryption, the hybrid algorithm
names, IndexedDB behaviour, QR, timing, CORS. The browser test must also
grep the production bundle for `chat_crypto_test_double` and fail on a hit
[recommendation].

**The acceptance evidence S5 needs** (goal file `finish.acceptance`, third
row, web half):

1. Two browser contexts (or Chromium plus a second engine once supported),
   one signed in to home A and one to home B, through the bridge's token
   login.
2. A 1:1 room and a group room created, invited, **accepted** (an unaccepted
   invitee cannot read or send), messages both ways, ordering kept across a
   stop and restart of home B (the harness already does the stop for plain
   messages, proof item 6).
3. **Ciphertext only on both servers**: the `events`/`event_json` query
   through `psql` (`infra/matrix-local/README.md` "For later packages")
   finds no plaintext marker.
4. **A stock client shut out**: an unmodified stock Matrix client joins the
   group room; it receives no room keys, cannot decrypt, and anything it sends
   in plaintext is not shown as a message by our clients. Which stock client
   is a choice: an unmodified matrix-js-sdk script is cheap and scriptable;
   Element Web is more convincing and heavier (section H).
5. An unverified second browser of the same person can neither send nor read
   until verified by emoji from the first, then can (S4b §5).
6. An identity change of a contact blocks sending until accepted.

The existing e2e workflow boots Postgres, GoTrue and RustFS
(`docs/e2e-ci.md`). Adding two homeservers to it would slow every pull
request. Keep the chat browser test separate and non-gating, as
`matrix-local.yml` is. Playwright is justified here because the flow needs a
real browser (Web Locks, workers, IndexedDB, CORS), which `AGENTS.md`
"Verification" asks for.

**What runs in CI today without new cost**: the unit layer (gating), and the
package-level Chrome test inside `matrix-crypto.yml` (not gating; the
chat-crypto step "has not run on GitHub yet", `docs/ci.md`). The browser
acceptance needs a new non-gating workflow: Docker for two Synapses, the
backend with the bridge on, the web app built with the checked-in artefact,
and Playwright with Chromium. That is est. 10–15 minutes per run.

---

## G. Work packages

### G.0 The feature flag

The chat is off unless **both** hold:

- the backend bridge is on (`MATRIX_IDENTITY_ENABLED=true`,
  `backend/src/lib/matrixIdentityConfig.ts:136`), which `GET /matrix/account`
  reports as `enabled`;
- a new web-app setting, read by the Next server at request time like the
  public pages' settings (`docs/public-pages.md`), for example
  `CHAT_CLIENT_ENABLED`, default off. A server-read setting needs no image
  rebuild to switch.

With either off: no sidebar entry, `/chat` answers not-found, no worker and
no WASM is ever fetched. A test covers each of the two off states.

### G.1 The packages

Mutation class follows the goal file: S5 is **red** (two review seats);
S3.7f was marked "one (orange-ish, mechanical)" in the bindings design §8.
Sizes are estimates of non-test lines.

| # | Scope | Files | Depends on | Class / review | Tests | Size (est.) | Must not |
|---|---|---|---|---|---|---|---|
| **F0** | Probe: Turbopack bundling of a module worker loading the binding from (a) a copy inside `frontend/` and (b) an alias outside; and the pinned-container build's bytes on two hosts. Report only | Scratch in a lane; a short report in `docs/reports/` | none | green (report) / none | n/a | report | Change `turbopack.root` on `main`; run cargo outside the shared build folder |
| **F1** | The pinned build container, the release folder (`binding/`, `js/`, manifest), the generated third-party notice, the CI rebuild-and-compare and staleness jobs | `packages/matrix-crypto/wasm-binding/` (container Dockerfile, script), `packages/chat-crypto/release/`, `.github/workflows/matrix-crypto.yml` | F0 | orange / one seat (red if the owner prefers; it ships crypto bytes) | CI compare; a mutated byte fails it; a stale input hash fails it | 300–500, plus the artefact | Check in a laptop build; touch the patch series |
| **F2** | Web consumption: copy script with hash check, Dockerfile COPY, architecture-test rule, worker entry with `forbidTestDoubles()`, page-free smoke import, licence link | `frontend/scripts/`, `frontend/Dockerfile`, `frontend/src/__tests__/architecture.test.ts`, `frontend/src/app/lib/chat/crypto.worker.ts` | F1 | orange / one seat | Architecture test; `docker build -f frontend/Dockerfile .`; a tampered file refuses the build | 150–250 | Load the worker on any route but `/chat`; ship `testing` |
| **E1** (S3.7e) | Owner lock, hand-over, steal, feature detection; worker-side device-secret hook if chosen | `packages/chat-crypto/src/ownership.ts` (new), `src/index.ts` (export), README rules row, `test/chrome/` | none | red / two | Chrome two-tab test with controls (no lock: two machines; no hand-over: stale machine) | 250–400 | Edit `src/driver.ts` (a follow-up branch is editing it) |
| **C1** | Matrix HTTP layer and `CryptoTransport`: login via bridge token, refresh, re-login with own device id, every request kind, error mapping, abort, path allowlist, no interactive auth | `frontend/src/app/lib/chat/matrix/`, `mikeApi.ts` (bridge calls) | none | red / two | Fake homeserver; 401-with-flows on each kind; abort settles; path allowlist; token never in a URL | 550–700 | Complete interactive auth anywhere; call media, backup, dehydration, directory |
| **C2** | Sync loop, room reducer, client store (`since` with room data in one transaction), timeline window, decrypt pipeline with retries, send path with `recipientsFor()`, unread state | `frontend/src/app/lib/chat/` | C1 (interface), port types | red / two | Against `FakeCrypto`: every sync error; lost client write leads to an initial sync; `roomKeys` retry; plaintext event not rendered; unread counts | 900–1,200 | Read `to_device` itself; advance `since` before `receiveSync` ok; persist plaintext |
| **C3** | Session lifecycle: device secret, store naming, owner-lock wiring (stub until E1), first run and bootstrap state machine, sign-out and destroy, store errors, session expiry, other-user guard | `frontend/src/app/lib/chat/session/`, hooks | C1; E1 for the real lock | red / two | Every store error; sign-out with `/logout` failing still destroys; auth broadcast; never a second secret | 400–550 | Offer identity reset; destroy on `wrong-passphrase` |
| **C4** | UI shell: route group, sidebar entry, gate, room list, room view, composer (no `@`), message renderer with the event-kind registry and `senderKind`, status banners, loading states | `frontend/src/app/(pages)/chat/`, `frontend/src/app/components/directchat/` | C2 interfaces (can start on fakes) | red / two | Component tests per state; flag off; `@` inert; agent-kind prose refused | 1,200–1,600 | Reuse the assistant composer or thread model; pills for status |
| **C5** | Rooms and people: new chat (colleague lookup, exact id with `/profile`), create DM and group, invite, accept and decline, leave, member list, federation wording | `components/directchat/`, `lib/chat/` | C2, C4 | red / two | Invite needs acceptance; refused server wording; long ids wrap | 600–800 | Auto-join; show inviter content before acceptance |
| **C6** | Trust: emoji verification (own device and other users), lock screen texts including no-device, identity-change banner and details, device list (Matrix `/devices` and backend remove), fresh-sign-in prompt | `components/directchat/`, `lib/chat/` | C3, C4 | red / two | Each phase; reject; cancel reasons; acknowledgement unblocks; verified contact's stronger wording | 700–900 | Offer QR login or reset |
| **C7** | Real crypto in the app and the acceptance run: worker on the real binding behind the flag; opt-in browser test on the two-home harness with ciphertext check and stock client; Firefox and WebKit runs reported | `e2e/chat/` (or a separate config), a non-gating workflow | F2, C1–C6, E1 | red / two | Section F's six items | 400–600 | Gate CI on it before it is stable |

### G.2 What can run in parallel now

```
now ──► F0 ──► F1 ──► F2 ─────────────────────────┐
now ──► E1 ───────────────────────► C3 (real lock) │
now ──► C1 ──► C2 ──► C3 ──► C6 ───────────────────┤
              └──► C4 ──► C5 ──────────────────────┴──► C7 (acceptance)
```

- Start now, independently: **C1**, **F0**, **E1**. C4 can start on fakes
  once C2's interfaces are sketched.
- E1 and the driver follow-up both touch `packages/chat-crypto`; E1 adds a
  file and one export line, so a conflict is unlikely but possible in
  `src/index.ts` and the README. Merge the driver follow-up first if both are
  ready together.
- **First package to start: C1.** It has no dependency, it is the base of
  every other client package, and its rules (no interactive auth, fixed
  errors, abort) are the ones most costly to get wrong.

Total for S5 and S3.7f together: about 5,500 to 7,500 lines of non-test code
(est.), plus tests of about the same size (est.), in ten packages.

---

## H. Open decisions for the owner

Each with options and a conservative default. None is decided here.

| # | Question | Options | Conservative default |
|---|---|---|---|
| H1 | Does a signed-out browser keep its chat store? | Destroy (Matrix `/logout` then `destroy()`); keep it locked for the same person | **Destroy.** Already the S4b default D-S4-SIGNOUT and the chat-crypto README's duty, but not in the owner's 2026-12-11 list of ratified decisions |
| H2 | Verification on the web in S5 | Emoji only; emoji plus QR show; emoji plus QR show and scan (camera, byte-mode decoder, a new dependency) | **Emoji only**; QR show arrives with S7 |
| H3 | One member's unaccepted identity change pauses sending in every room they share with you (ambiguity 10, `packages/matrix-crypto/README.md` "Product consequences") | Keep the pause; leave that member out and keep sending to the rest | **Keep the pause** (as built; D-TRUST-RULE default) |
| H4 | Sending to people whose identity is seen but not verified | Allowed, with "Not verified" shown in the member list; require verification first | **Allowed** (as built: the trust rule shares with devices their owner signed) |
| H5 | An unencrypted message in an encrypted room | Hide it with a line saying so; show it with a warning | **Hide** |
| H6 | Read receipts and typing (visible to the servers) | Private receipts only, no typing; public receipts and typing | **Private receipts only, no typing** |
| H7 | Decrypted messages kept on the device between visits | None (decrypt again from the server's ciphertext); a sealed cache | **None** in S5 |
| H8 | Safari, given its seven-day storage removal | Allow, with a plain statement; refuse chat in Safari until S7 | **Allow, with a plain statement**, after the browser test passes there |
| H9 | Browsers without Web Locks, and private windows | Refuse chat; run without the lock | **Refuse** |
| H10 | Device display name sent to the homeserver (contacts see it through `/keys/query`) | Generic "Web browser"; browser and system name | **Generic** |
| H11 | Room names and topics (visible to the servers) | Allowed with a note; DMs only unnamed and group names allowed | **DMs unnamed; group names allowed with "Room names are visible to the servers"** |
| H12 | The contact link that verifies by key fingerprint (S4b design §8.2) | Add a port method to verify by master-key match; defer | **Defer**: the port has no such method, and adding one is a crypto change |
| H13 | Which "unmodified stock client" the acceptance uses | A stock matrix-js-sdk script; Element Web | **matrix-js-sdk script** in the automated test; an Element check by hand once, recorded |
| H14 | The replay-record valve (already open in the chat-crypto README) | No valve; stop recording past a size (fails open) | **No valve** |
| H15 | What a person on the lock screen with no other device is offered while reset is absent | The statement and "contact your administrator" only; also a new-account path | **Statement only** (D-RECOVERY, D-IDENTITY-RESET, D-EMAIL-SENDER as they stand) |

---

## Found wrong or contradictory while reading

1. **The goal file's S4 entry is stale.** `stations` S4 `carrier` says the
   identity bridge is "not started, waits on S3" (`goals/mission-21-group-chat.md:214`),
   while the `now` card says the identity bridge's backend is landed and off
   by default (`:409`, `:441`), as `docs/matrix-identity.md` confirms.
2. **The bindings design's packaging plan does not match the package.**
   §7 puts the built WASM in `packages/chat-crypto/dist/` and aliases
   `../packages/chat-crypto/index.ts`. In the package, `dist/` is the
   TypeScript emit and is ignored by git (`.gitignore:3`), the WASM lives in
   the shared build folder (`packages/chat-crypto/binding.sh`), and the
   README forbids importing `src/` (README "Consuming it").
3. **The alias plan is unverified against Turbopack's root.** The
   repository says Turbopack resolves nothing outside `frontend/`
   (`frontend/next.config.ts`, the `BRAND_JSON` comment, and
   `turbopack.root: __dirname`). No runtime import outside `frontend/` exists
   today; `@mike/contracts` is type-only.
4. **Where the lock lives.** The bindings design says `WasmCrypto` "adds the
   Web Locks ownership" (§1.5). The chat-crypto README says the cross-tab
   lock is S3.7e's and not in the package yet ("One owner per store").
5. **S4b design and the implementation disagree on sign-out everywhere.**
   The design says revoking sessions here (password change, "sign out
   everywhere") also deletes Matrix devices (S4b §2.4, line 428). The
   implementation document says global sign-out does **not** remove chat
   devices today (`docs/matrix-identity.md`, line 617).
6. **The S4b design's lost-device path offers a reset** ("Reset your chat
   identity", S4b §5, line 690). The port no longer offers one (chat-crypto
   README; `docs/staged-identity-reset.md`), and D-EMAIL-SENDER keeps the
   backend's resets unavailable. The backend still exposes
   `POST /matrix/identity-reset` (`docs/matrix-identity.md` "Routes"), which
   is correct for S3.7g later but must not be wired into S5.
7. **The S4b design's contact link marks an identity verified by fingerprint**
   (§8.2). `CryptoPort` has no method that does that (`packages/chat-crypto/src/port.ts:648-724`).
8. **The harness has never been called from a browser.** Its proof runs from
   Node, so CORS on the homeserver's client API is unproven for the web
   client (`infra/matrix-local/proof.mjs`; E.7).
9. **Unread counts are in S5's scope** (goal file S5 `scope`), but the
   server computes them from push rules over `m.room.encrypted` events it
   cannot read [inferred]. Counts will include messages a device cannot
   decrypt and, after S6, agent embeds. S5 should treat the server's counts
   as a hint and count locally from decrypted events after the read marker.
10. **An internal identifier still carries the former product name**: the
    auth-state `BroadcastChannel` is named `mike-auth-state`
    (`frontend/src/app/contexts/AuthContext.tsx:39`). It is not user-facing.
    The chat's lock and channel names must be name-free.
11. **A typo in the chat-crypto README**: "with the binding S3.7f checks in,
    and its own transport over the Matrix API On each sync" is missing a full
    stop (`packages/chat-crypto/README.md`, around line 951).
