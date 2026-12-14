# The chat client's Matrix layer

The HTTP layer between the web chat client and its homeserver: the session
(sign-in through the backend bridge, token renewal, sign-out), the
`CryptoTransport` the crypto port sends its requests through, and the
client-server calls the client makes itself. Design: S5 report sections
A.4 and A.5 (`docs/reports/mission-21-s5-web-client-design-2026-12-12.md`).

It runs on the page or in a dedicated worker (`fetch` and Web platform APIs
only; no `window`, no DOM). Nothing in a route imports it yet.

| File | What it holds |
|---|---|
| `session.ts` | `MatrixSession`: sign-in, renewal, sign-out, every request |
| `transport.ts` | `createCryptoTransport(session)`: the port's request kinds |
| `api.ts` | Typed client-server calls |
| `endpoints.ts` | The endpoint allowlist; URLs built from typed parts |
| `http.ts` | One exchange: fetch options, bounded body read, error mapping |
| `baseUrl.ts` | The homeserver address check |
| `result.ts` | Result and failure types, the log entry |
| `validate.ts` | Identifier checks (the crypto package's rules) |
| `cryptoTransportTypes.ts` | The port's transport types, copied; a test fails on drift |

## Endpoints

The layer can request these and nothing else. Paths are below
`/_matrix/client/`; identifiers are percent-encoded single segments.

| Caller | Method and path | Token | Response bound |
|---|---|---|---|
| `getVersions` | GET `versions` | no | 1 MiB |
| `getCapabilities` | GET `v3/capabilities` | yes | 1 MiB |
| session: sign-in | POST `v3/login` (`org.matrix.login.jwt`, `refresh_token: true`) | no | 1 MiB |
| session: renewal | POST `v3/refresh` | no | 1 MiB |
| session: `logout()` | POST `v3/logout` | yes | 1 MiB |
| transport `keys-upload`, `keys-query`, `keys-claim` | POST `v3/keys/upload`, `query`, `claim` | yes | 64 MiB |
| transport `to-device` | PUT `v3/sendToDevice/{eventType}/{txnId}` | yes | 64 MiB |
| transport `signature-upload` | POST `v3/keys/signatures/upload` | yes | 64 MiB |
| transport `signing-keys-upload` | POST `v3/keys/device_signing/upload` | yes | 64 MiB |
| transport `room-message` | never sent (below) | | |
| `sync` | GET `v3/sync?timeout&set_presence=offline[&since][&filter][&full_state]` | yes | 64 MiB |
| `uploadFilter` | POST `v3/user/{own id}/filter` | yes | 1 MiB |
| `createRoom` | POST `v3/createRoom` | yes | 1 MiB |
| `invite`, `leave`, `forget` | POST `v3/rooms/{roomId}/invite`, `leave`, `forget` | yes | 1 MiB |
| `join` | POST `v3/join/{roomId}` (room ids only) | yes | 1 MiB |
| `messages` | GET `v3/rooms/{roomId}/messages` | yes | 16 MiB |
| `members` | GET `v3/rooms/{roomId}/members` | yes | 16 MiB |
| `roomEncryption` | GET `v3/rooms/{roomId}/state/m.room.encryption` | yes | 1 MiB |
| `setAgentGrant` | PUT `v3/rooms/{roomId}/state/x.agent.grant/{own id}` | yes | 1 MiB |
| `sendEncrypted` | PUT `v3/rooms/{roomId}/send/m.room.encrypted/{txnId}` | yes | 64 MiB |
| `setReadMarkers` | POST `v3/rooms/{roomId}/read_markers` | yes | 1 MiB |
| `setDirectRooms` | PUT `v3/user/{own id}/account_data/m.direct` | yes | 1 MiB |
| `setIgnoredUsers` | PUT `v3/user/{own id}/account_data/m.ignored_user_list` | yes | 1 MiB |
| `profile` | GET `v3/profile/{userId}` | yes | 1 MiB |
| `devices` | GET `v3/devices` | yes | 4 MiB |

An error answer's body is read up to 64 KiB, for `errcode`, `soft_logout`,
`flows`, `session` and `retry_after_ms` only.

Never requested, by construction: media, key backup (`room_keys`),
dehydrated devices, the room and user directories, account data other than
`m.direct` and `m.ignored_user_list`, registration, password and third-party-id changes, presence,
typing, public read receipts, `keys/changes`, the admin API, and anything
that completes interactive auth.

**Only encrypted room events are sent.** The `room-send` endpoint takes the
event type `m.room.encrypted` only (in its type and at run time). The only
state send in the allowlist is `agent-grant-state` (`setAgentGrant`), which is
pinned to `x.agent.grant` and the signed-in session's own user id as state key.
The crypto port's `room-message` kind is refused (`unencrypted-refused`,
not retryable): the binding emits it only for an in-room verification flow,
whose content is a plaintext `m.key.verification.*` event that matrix-rust-sdk
expects its room layer to encrypt, and the port starts verifications only
over to-device and has no way to feed in-room verification events. Sending
the body as given would put plaintext into an encrypted room. The crypto
package's builder confirmed this on the real binding (a full verification
between two users makes only `keys-query`, `signature-upload` and to-device
`m.key.verification.*` requests, no room event), and the driver refuses the
kind itself on branch `fix/chat-crypto-followup`. The kind stays in the
exhaustive switch because it is still in the port's types.

## Results

Nothing in the layer throws. Every call answers `{ ok: true, value }` or a
`Failure`: `{ ok: false, code, retryable, status, errcode, retryAfterMs,
argument }`. A failure holds no server text, URL, header or token: `errcode`
is one of a fixed list of Matrix codes or `"other"`. The transport's failure
`message` is `"<kind> failed: <code>[ <status>]"`.

What the sync loop (C2) and the session package (C3) do with each code:

| Code | Retryable | What happened | What the caller does |
|---|---|---|---|
| `network` | yes | No answer, or the body was cut off; also a redirect without CORS headers (below) | Retry with backoff (1 s doubling to 60 s, jitter) |
| `server-error` | yes | 5xx (or a status outside 2xx–5xx) | Retry with backoff |
| `rate-limited` | yes | 429 or `M_LIMIT_EXCEEDED` that the layer did not wait out (over 30 s, past the deadline, or a third time) | Wait `retryAfterMs` (when given; bounded to a day), then retry |
| `aborted` | yes | The caller's signal, `abortAll()`, or a hand-over | Nothing unless the caller still wants it |
| `deadline` | yes | The layer's 120 s deadline passed (renewal and waits included) | Retry; the sync loop counts it like `network` |
| `token-rejected` | yes | A renewed token was refused too; or a hard 401 for a token replaced meanwhile, twice (below) | Retry later; repeated: sign in again (new session object, same device id) |
| `token-missing` | yes | 401 `M_MISSING_TOKEN`: the token never reached the server (a proxy dropped the header) | Retry with backoff; never end the session or destroy anything |
| `renewal-failed` | as the renewal's failure | Refreshing or signing in again failed; `status`/`errcode` are the renewal's (for example a bridge 401 or 403 for the app session, a 5xx) | Retryable: retry with backoff. Not retryable: stop; the app session may need a sign-in (C.3) |
| `logged-out` | no | The server ended this device (401 `M_UNKNOWN_TOKEN` without `soft_logout` for the current token, on a request or on `/refresh`), or `logout()` ran. Every request and `start()` pending at that moment answers it too | The session is over. Destroy the store (`destroy()`) **before** any new session uses this device id (see the hazards) |
| `session-mismatch` | no | The bridge or the server named another homeserver, user or device than this session's. It ends the session (every later call answers it) | Stop; do not sign in again with this device id; report |
| `interactive-auth-required` | no | A 401 carrying `flows`/`session`, on any endpoint | Never completed. For `signing-keys-upload` this is the port's `transport-failed` |
| `since-refused` | no | A 400 `M_UNKNOWN` or `M_UNKNOWN_POS` on a sync that carried a `since` (any other 400 stays `refused`) | Start over with an initial sync (`since: null`), re-querying device keys (below) |
| `response-too-large` | no | The body passed the endpoint's bound | See "An oversized sync" |
| `bad-response` | no | A success that is not a JSON object, or lacks a required field | Treat as a server fault: retry later with a long backoff; log |
| `forbidden`, `not-found`, `refused` | no | 403, 404, other 4xx | Refused for good; show the fixed text for the action |
| `redirect` | no | A 3xx or opaque redirect that the platform lets the layer see (fetch runs with `redirect: "manual"`; nothing is followed). In a browser that is only a redirect whose answer carries CORS headers (below) | A misconfigured server; stop and log |
| `invalid-argument` | no | An argument failed validation, or `request()` was given one of the session's own endpoints (`login`, `refresh`, `logout`: `argument` is `"endpoint"`); nothing was sent | A bug in the caller |
| `device-left-over` | no | From `logout()` only: a clean-up `/logout` failed, so a device a sign-in made or brought back after the end is still on the server, with no keys. The failure carries `deviceIds` (the one failure with identifiers: log its code, never the object) | Remove each id (below, "Leftover devices") |
| `invalid-homeserver`, `bridge-failed` | no / by status | The bridge's answer or failure (`bridge-failed` is retryable on no status, 429 and 5xx) | As `renewal-failed` |
| `not-signed-in` | no | No sign-in yet (no homeserver address before it), or after the tokens were forgotten | `start()` first |
| `unencrypted-refused` | no | The port's `room-message` kind | Nothing to do; the port reports `transport-failed` |

**Redirects in a browser.** Nothing is ever followed, but what the layer
sees depends on the answer. In Chromium (review seat, real Synapse behind a
redirecting proxy) a 3xx without `Access-Control-Allow-Origin` fails the
fetch, so it is `network` (retryable); only a 3xx that carries CORS headers
comes back as an opaque redirect, `redirect`. The consequence for the sync
loop: a misconfigured proxy that redirects looks like a network failure and
is retried with backoff against the original URL, never the redirect's
target. That is bounded: each try is one request under the 120 s deadline,
the backoff is capped at 60 s, and the loop shows its "cannot reach the
server" state after its usual run of consecutive `network` failures while
it keeps retrying at the cap. It never turns into a loop of fast requests.

**The sync loop's starting over.** Real servers do not send `M_UNKNOWN_POS`.
Synapse answers a malformed `since` with 400 `M_UNKNOWN` (here
`since-refused`) and a well-formed unknown one with 200. Tuwunel answers a
bogus `since` with 200 and a full initial sync, which this layer cannot tell
from an incremental answer. The loop's own rules (the crypto driver's
position, the client store's `since`) must hold when a server silently
starts over.

- **Device lists after starting over.** An initial sync (after
  `since-refused`, a silent initial answer, or an oversized sync) carries no
  `device_lists.changed` for the gap since the last position: a contact who
  added or removed a device meanwhile is not reported. So after every start
  over the loop must mark every tracked user's keys for re-query. The crypto
  port's README (on `main` and on `fix/chat-crypto-followup`) names **no
  method** for this: the binding's `updateTrackedUsers` (inside
  `CryptoCore`) adds users and is not on the port, and there is no
  "mark all tracked users outdated". **Open, for the crypto builder:** a
  port method for it (matrix-sdk-crypto has
  `mark_all_tracked_users_as_dirty`). Until then the loop lists the members
  of every encrypted room it knows in the initial sync's
  `deviceLists.changed` when it hands that sync to `receiveSync`; the
  machine marks a tracked user listed there as outdated and queries it
  again on the next flush.
- **Which 400 means "start over".** Only `M_UNKNOWN` (observed: Synapse,
  malformed `since`) and `M_UNKNOWN_POS` (the position code) are
  `since-refused`: for those, the same request without `since` is the
  remedy. Any other 400 on a sync stays `refused`. A bad filter does not
  read as a refused position: on Synapse 1.167 (review seat, real server) a
  valid `since` with a bad or unknown filter id answers 400
  `M_INVALID_PARAM`, which is `refused`, and an initial sync with the same
  filter answers the same. The loop's fallback fits that: after
  `since-refused` it makes **one** initial sync with the same filter; if
  that is refused too (`refused`, or any non-retryable failure), the
  position was not the fault: it makes one more initial sync without its
  filter (the filter is then suspect; log it), and if that is refused as
  well it stops and reports. It never alternates between the two forever.

**An oversized sync.** A sync answer over 64 MiB is `response-too-large`,
not retryable: the same request would fail the same way. The loop must not
retry it unchanged. Upload a filter with a smaller timeline `limit` (and
`lazy_load_members`), then make an initial sync with it. If even that is too
large, stop and report rather than loop.

## The session

```ts
const session = new MatrixSession({ bridge, deviceId: stored ?? null, log });
const started = await session.start();            // signs in through the bridge
const transport = createCryptoTransport(session);  // for the crypto port
const page = await sync(session, { since, filterId, timeoutMs: 30_000 }, { signal });
await session.logout();                            // at sign-out (device-left-over: below)
const left = await session.leftovers(signal);      // after ANY end: { ok, value: ids }; remove each, then destroy the store
```

- **Sign-in.** `start()` asks the bridge for a 60-second login token and
  posts it to `/login`, with this device's id once it has one (so the keys
  and the store still match). Concurrent `start()` calls share one sign-in;
  a signed-in session answers at once. A login answer naming another user
  or device is refused (`session-mismatch`, which ends the session) and the
  device it made is signed out (one try under its own 120 s deadline). A
  caller's abort stops that caller waiting; `abortAll()` stops the sign-in,
  and a `start()` after it begins a new one.
- **Renewal.** A 401 `M_UNKNOWN_TOKEN` with `soft_logout: true` renews the
  token once for all requests that used it, then repeats each request once,
  with the same URL and body (so the same transaction id). Renewal is
  `/refresh` when the session holds a refresh token (the rotated one is kept);
  when `/refresh` answers 403 (Synapse: expired or spent) or 401 with
  `soft_logout`, it signs in again through the bridge **as this device**.
  `/refresh` answering 401 without `soft_logout` (Synapse: unknown token,
  the device was removed) ends the session (`logged-out`). A refresh token
  the server called dead is dropped and never sent again. Without refresh
  tokens, an expired token signs in again directly.
- **A hard 401 ends the session only for the current token.** For a token
  replaced while the request was out (a request that waited out a rate
  limit, say), the request is repeated once with the current token, and a
  second such answer is `token-rejected`. Synapse 1.167 never answers so
  (an old access token stays valid after a refresh, until it expires as a
  soft logout); a server that revokes old tokens at a refresh would. Known
  limit on such a server: a hard 401 that arrives while the refresh that
  revoked the token is still unanswered cannot be told from a removed
  device, and ends the session.
- **The end.** Ending the session (`logged-out`, `logout()`,
  `session-mismatch`) is one transition: the tokens are forgotten, every
  renewal, bridge call, `/refresh` and request in flight is aborted, and
  every pending caller answers the end's code (a caller's own abort still
  answers `aborted`). Each step of a renewal or sign-in re-checks the end
  after each of its awaits, before it sends anything or stores a token: no
  `/login` is ever sent after the end (Synapse would re-create a removed
  device under its id, with no keys). A `/login` already sent is the one
  exception to the abort: it is read to its end under the sign-in's own
  deadline (120 s from the sign-in's start, the bridge call included),
  since aborting it cannot unsend it and its answer is the only way to sign
  out the device it made or brought back; its token is never stored and is
  signed out at once. The test "the awaits of session.ts" lists every await
  with what the end does there. The harness's homes
  issue refresh tokens and expire access tokens after 15 minutes
  (`refreshable_access_token_lifetime: 15m`, `infra/matrix-local/config/`).
- **Sign-out.** `logout()` ends the session at any time, signed in or not
  (the session package may call it while chat is still loading), then
  posts `/logout` with the token the session held, refreshing an expired
  one for that request alone (the answer is stored nowhere). Not signed in
  yet: a sign-in in flight stops. In both cases `logout()` then waits for
  the clean-up of a sign-in that was out (its `/login` read to its end and
  its device signed out) and answers `device-left-over` if that failed.
  During a renewal's re-sign-in the same holds: its own `/logout`, made
  with the expired token after the refresh token died, answers 401, but
  the clean-up of the re-sign-in's token deletes this very device, so
  `logout()` answers `ok` (and `device-left-over` if that clean-up failed).
  A hard 401 to the `/logout` means the device is gone already: `ok`. On
  any other failure (never retryable: the object is spent) this device is
  left for removal through the bridge (`DELETE /matrix/devices/:id`).
- **Single use.** After the end the object answers the end's code
  (`logged-out` or `session-mismatch`) to every call, the unauthenticated
  ones (`versions`) included, and sends nothing for them. The only
  requests ever sent after an end are a clean-up `/logout` (below) and
  `logout()`'s own sign-out: its `/logout`, and a `/refresh` before it
  when the token has expired. Make a new object for a new session.
- **Only the session sends `login`, `refresh` and `logout`.** `request()`
  does not accept them in its type (`RequestEndpoint`) and refuses them at
  run time (`invalid-argument`, nothing sent), as it does an unknown name
  or a field of the wrong type.
- **Caller objects are read once.** `request()` copies its endpoint into a
  frozen record of checked primitives at the boundary and uses only that;
  the transport reads a request's `kind`, `body`, `eventType` and `txnId`
  once; each call in `api.ts` copies its arguments once (`invalid-argument`
  with `argument: "args"` when they cannot be read). A getter that answers
  differently on a second read changes nothing. `start()` never rejects: a
  bridge answer is read once into primitives, and a bridge that throws, or
  whose answer or rejection has a throwing getter, is `bridge-failed`.
- **Leftover devices.** A sign-in still out when the session ends (or when
  `start()` reaches its deadline) is read to its end, and the device its
  `/login` made or brought back is signed out again with one clean-up
  `/logout` under its own 120 s deadline; never a sign-in. If that clean-up
  fails (network, 5xx, its deadline), the device stays on the server with
  no keys, and a first sign-in's device id is stored nowhere else. The
  layer logs `discard-failed` (endpoint `logout`, the code and status; no
  id) and keeps the id. **The session package reads it, always, the same
  way:** after any end (a `logged-out` or `session-mismatch` answer from
  any call, or `logout()` returning), it calls `await
  session.leftovers()`. That waits until no sign-in is out and answers
  `{ ok: true, value: ids }`. The wait is bounded at 240 s: the bridge call
  and the `/login` share one 120 s deadline from the sign-in's start, and
  the clean-up has 120 s more. `logout()` already waits for it and answers
  `device-left-over` with `deviceIds`; `leftovers()` answers the same ids,
  and is the one channel for an end by a hard 401 or a mismatch, which
  return no value to anyone. Both waits take the caller's signal: an abort
  answers `aborted` (from `logout()`, not retryable), the clean-up goes on,
  and a later `leftovers()` call answers its result. For each id: remove the device through the
  backend bridge (`DELETE /matrix/devices/:id`, or list devices through a
  fresh session and delete it there); **never reuse that id** for a sign-in
  and never treat it as this device. Only then destroy the store and make a
  new session. An id equal to this session's own device id means this
  device came back empty: remove it like the others (the store is
  destroyed anyway after `logged-out`).
- **What `leftovers()` cannot name.** Three limits:
  1. A `/login` the server processed but whose answer never arrived (a
     dropped response, or one cut by the sign-in's deadline) leaves a device
     nobody can name: `start()` answers `network` or `deadline`,
     `leftovers()` answers `[]`, and the server lists a device with no keys.
  2. The ids are held in memory only: a tab or worker that dies loses them.
  3. They are not drained: every call answers every id so far.

  So, after **any failed or ended sign-in**, the session package also
  lists this user's devices through the backend bridge and removes every
  device that is neither the stored device id nor otherwise known to it
  (an id from `leftovers()` included), then forgets the ids it removed.
  The backend has the routes (`GET /matrix/devices` and
  `DELETE /matrix/devices/:deviceId`, module `matrix-identity`); the web
  client's `mikeApi.ts` has no call for either yet, so the session package
  (C3) adds them there.
- **Hand-over.** `abortAll()` aborts everything in flight; the session stays
  usable, a later request renews on its own and a later `start()` signs in
  anew. A `/login` answered after it stores nothing; its token is signed out
  unless it is for this session's own known device.
- **Deadline.** 120 s per call (the crypto transport's deadline), waits and
  renewal included; never longer, `start()` included. A sign-in has one
  120 s deadline for the bridge call and the `/login` together: a slow
  bridge and a `/login` that then hangs answer `deadline` at 120 s, and the
  `/login` is cut then (its device, if the server made one, is the first
  limit above). An aborted request is answered only once `fetch` has let
  go of it.
- **Defence in depth.** Some guards are redundant behind the end's abort of
  the lifetime and are kept on purpose, so a mutation that removes one alone
  changes no test: the re-check of the end after `/login` (the aborted
  signal already halts it), the `#ended` half of `#halted` (likewise), the
  end check on the bridge's failure path, and the end dropping the shared
  sign-in and renewal (every entry point checks the end first), and the
  pair in `leftovers()` that keeps its loop from spinning (a settled
  sign-in leaves the in-flight set, and each round skips those already
  waited for: either alone suffices). Each site
  says so in a comment.

**What the caller persists:** the device id (`session.deviceId`, after the
first `start()`), and each pending message's transaction id with the
message, reused on every retry (`newTxnId()` makes one). **Never persisted:**
tokens. They live in the session's private fields only: never in a URL, a
log line, a failure, storage or anything returned.

**Logging.** `log` receives `{ event, endpoint, code, status, errcode }`:
the endpoint's name (never its path or identifiers), codes from closed
vocabularies, numbers.

## The bridge seam

`MatrixBridge.session(signal)` answers the backend's `POST /matrix/session`
(`createMatrixSession` in `mikeApi.ts`). In a worker, the page calls the
backend and forwards the answer, or on a failure a plain `{ status }`: an
error object loses its fields across `postMessage`. Only a numeric `status`
is read from a rejection. "Chat is off" is recognisable only by status (the
bridge's 404 when `MATRIX_IDENTITY_ENABLED` is off; `GET /matrix/account`
answers `{ enabled: false }` and is the place to check first). The bridge's
identity-reset routes are not reachable from this layer.

## The homeserver address

From the bridge, checked before anything is sent: `https` only (plain `http`
only to a loopback host and only with `baseUrlPolicy.allowLoopbackHttp`, for
local development); no credentials, query, fragment, percent-escapes, dot
or empty segments, or anything the URL parser would rewrite (a default port
included). Requests use `credentials: "omit"`, `referrerPolicy:
"no-referrer"` and `redirect: "manual"`: a redirect is never followed, so
neither the `Authorization` header nor anything else reaches another
origin. CORS from a browser on another origin works against the harness's
Synapse homes with no change (review seat A).

## Hazards found on the real server

- **A removed device comes back empty.** Synapse re-creates a deleted
  device under the same id, with no keys, when asked to sign in with that
  id. So after `logged-out` the session package destroys the store before
  any new session reuses the device id; this layer never signs in again on
  a hard logout or after `logout()`.
- **`profile` cannot confirm that an id exists.** Under the mission's
  privacy setting (`limit_profile_requests_to_users_who_share_rooms`), a
  profile lookup answers 403 for anyone you share no room with, real user
  or not, on either home. `profile` tells "visible profile" from
  "not visible", nothing more.
- **Read state.** Only the fully-read marker and a private receipt are
  sent; another member's sync shows no receipt from us.
- **Unread counts** come from the server's push rules over events it cannot
  read: treat them as a hint (design, "Found wrong", item 9).
