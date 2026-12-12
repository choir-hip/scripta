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
| `sendEncrypted` | PUT `v3/rooms/{roomId}/send/m.room.encrypted/{txnId}` | yes | 64 MiB |
| `setReadMarkers` | POST `v3/rooms/{roomId}/read_markers` | yes | 1 MiB |
| `setDirectRooms` | PUT `v3/user/{own id}/account_data/m.direct` | yes | 1 MiB |
| `profile` | GET `v3/profile/{userId}` | yes | 1 MiB |
| `devices` | GET `v3/devices` | yes | 4 MiB |

An error answer's body is read up to 64 KiB, for `errcode`, `soft_logout`,
`flows`, `session` and `retry_after_ms` only.

Never requested, by construction: media, key backup (`room_keys`),
dehydrated devices, the room and user directories, account data other than
`m.direct`, registration, password and third-party-id changes, presence,
typing, public read receipts, `keys/changes`, the admin API, and anything
that completes interactive auth.

**Only encrypted room events are sent.** The `room-send` endpoint takes the
event type `m.room.encrypted` only (in its type and at run time).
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
| `network` | yes | No answer, or the body was cut off | Retry with backoff (1 s doubling to 60 s, jitter) |
| `server-error` | yes | 5xx (or a status outside 2xx–5xx) | Retry with backoff |
| `rate-limited` | yes | 429 or `M_LIMIT_EXCEEDED` that the layer did not wait out (over 30 s, past the deadline, or a third time) | Wait `retryAfterMs` (when given; bounded to a day), then retry |
| `aborted` | yes | The caller's signal, `abortAll()`, or a hand-over | Nothing unless the caller still wants it |
| `deadline` | yes | The layer's 120 s deadline passed (renewal and waits included) | Retry; the sync loop counts it like `network` |
| `token-rejected` | yes | A renewed token was refused too | Retry later; repeated: sign in again (new session object, same device id) |
| `token-missing` | yes | 401 `M_MISSING_TOKEN`: the token never reached the server (a proxy dropped the header) | Retry with backoff; never end the session or destroy anything |
| `renewal-failed` | as the renewal's failure | Refreshing or signing in again failed; `status`/`errcode` are the renewal's (for example a bridge 401 or 403 for the app session, a 5xx) | Retryable: retry with backoff. Not retryable: stop; the app session may need a sign-in (C.3) |
| `logged-out` | no | The server ended this device (401 `M_UNKNOWN_TOKEN` without `soft_logout`, on a request or on `/refresh`), or `logout()` ran | The session is over. Destroy the store (`destroy()`) **before** any new session uses this device id (see the hazards) |
| `session-mismatch` | no | The bridge or the server named another homeserver, user or device than this session's | Stop; do not sign in again with this device id; report |
| `interactive-auth-required` | no | A 401 carrying `flows`/`session`, on any endpoint | Never completed. For `signing-keys-upload` this is the port's `transport-failed` |
| `since-refused` | no | A 400 on a sync that carried a `since` | Start over with an initial sync (`since: null`) |
| `response-too-large` | no | The body passed the endpoint's bound | See "An oversized sync" |
| `bad-response` | no | A success that is not a JSON object, or lacks a required field | Treat as a server fault: retry later with a long backoff; log |
| `forbidden`, `not-found`, `refused` | no | 403, 404, other 4xx | Refused for good; show the fixed text for the action |
| `redirect` | no | A 3xx or opaque redirect (fetch runs with `redirect: "manual"`; nothing is followed) | A misconfigured server; stop and log |
| `invalid-argument` | no | An argument failed validation; nothing was sent | A bug in the caller |
| `invalid-homeserver`, `bridge-failed` | no / by status | The bridge's answer or failure (`bridge-failed` is retryable on no status, 429 and 5xx) | As `renewal-failed` |
| `not-signed-in` | no | No sign-in yet (no homeserver address before it), or after the tokens were forgotten | `start()` first |
| `unencrypted-refused` | no | The port's `room-message` kind | Nothing to do; the port reports `transport-failed` |

**The sync loop's starting over.** Real servers do not send `M_UNKNOWN_POS`.
Synapse answers a malformed `since` with 400 `M_UNKNOWN` (here
`since-refused`) and a well-formed unknown one with 200. Tuwunel answers a
bogus `since` with 200 and a full initial sync, which this layer cannot tell
from an incremental answer. The loop's own rules (the crypto driver's
position, the client store's `since`) must hold when a server silently
starts over.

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
await session.logout();                            // at sign-out; then destroy the store
```

- **Sign-in.** `start()` asks the bridge for a 60-second login token and
  posts it to `/login`, with this device's id once it has one (so the keys
  and the store still match). Concurrent `start()` calls share one sign-in;
  a signed-in session answers at once. A login answer naming another user
  or device is refused (`session-mismatch`) and the device it made is
  signed out (one bounded try). A caller's abort stops that caller waiting;
  `abortAll()` stops the sign-in.
- **Renewal.** A 401 `M_UNKNOWN_TOKEN` with `soft_logout: true` renews the
  token once for all requests that used it, then repeats each request once,
  with the same URL and body (so the same transaction id). Renewal is
  `/refresh` when the session holds a refresh token (the rotated one is kept);
  when `/refresh` answers 403 (Synapse: expired or spent) or 401 with
  `soft_logout`, it signs in again through the bridge **as this device**.
  `/refresh` answering 401 without `soft_logout` (Synapse: unknown token,
  the device was removed) ends the session (`logged-out`). Without refresh
  tokens, an expired token signs in again directly. The harness's homes
  issue refresh tokens and expire access tokens after 15 minutes
  (`refreshable_access_token_lifetime: 15m`, `infra/matrix-local/config/`).
- **Sign-out.** `logout()` aborts every request in flight, allows no further
  sign-in (a refresh is still allowed, for the sign-out request), posts
  `/logout`, and forgets the tokens whatever the answer. On a failure the
  device is left for removal through the bridge (`DELETE /matrix/devices/:id`).
- **Single use.** After `logout()` or a `logged-out` answer the object
  answers `logged-out` to everything. Make a new one for a new session.
- **Hand-over.** `abortAll()` aborts everything in flight; the session stays
  usable, and a later request renews on its own.
- **Deadline.** 120 s per call (the crypto transport's deadline), waits and
  renewal included; never longer. An aborted request is answered only once
  `fetch` has let go of it.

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
