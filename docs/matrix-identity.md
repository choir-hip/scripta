# Chat identity bridge

The bridge gives each person one account on this install's Matrix homeserver.
A signed-in person's browser asks it for a session. The bridge creates the
Matrix account the first time and returns a login token that lasts 60 seconds.
The browser signs in to the homeserver with that token itself.

The bridge never relays a sign-in or any chat traffic. It never holds a
person's Matrix access token, devices or end-to-end keys.

It also lets the signed-in person see and remove their own devices, authorises
an identity reset when every device is lost, finds the chat ids of colleagues
in an organisation the person belongs to, and closes the person's chat account
when their account here is deleted.

It is **off by default** and stays off until the web chat client ships
(Mission 21, S5). The design, with its evidence, is
`docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md`. The local
two-home harness that proves the sign-in is `infra/matrix-local/`.

Code: `backend/src/modules/matrix-identity/`. Configuration reader:
`backend/src/lib/matrixIdentityConfig.ts`. Table: `public.matrix_accounts`
(`backend/migrations/20261211_01_matrix_accounts.sql` and
`20261211_02_matrix_account_lifecycle.sql`). The recent-sign-in check:
`backend/src/middleware/recentSignIn.ts`.

## Routes

Every route is mounted at `/matrix` and requires a signed-in caller. A cookie
request from an untrusted origin is refused, as everywhere else. Nothing in a
request names the account a route acts on: it is always the caller's own,
found from the session. The wire types are in `packages/contracts`
(`Matrix*`).

| Route | What it does |
|---|---|
| `GET /matrix/account` | Returns `{enabled: false}` when the bridge is off. Otherwise returns `{enabled: true, server_name, homeserver_base_url, user_id, state}`, where `state` is `none`, `provisioning`, `active` or `unavailable`. It never creates an account and never mints a token. |
| `POST /matrix/session` | Makes sure the caller's Matrix account exists, then returns `{homeserver_base_url, server_name, user_id, login_token, expires_in}`. The browser posts `{"type": "org.matrix.login.jwt", "token": login_token}` to `${homeserver_base_url}/_matrix/client/v3/login`. |
| `GET /matrix/devices` | The caller's own devices: `{devices: [{device_id, display_name, last_seen_at}]}`, from the homeserver's admin API. Never another account's. |
| `DELETE /matrix/devices/:deviceId` | Removes one of the caller's own devices (204). A device id that is not the caller's answers `404 chat_device_not_found` and touches nothing. |
| `POST /matrix/devices/remove-all` | "Sign out of chat everywhere": removes every device of the caller's account, `{removed}`. |
| `POST /matrix/identity-reset` | Body `{session}`. Completes the password stage of the caller's own identity-reset challenge, server to server (see "Identity reset"). `{status: "authorized"}`. |
| `POST /matrix/identity-reset/finish` | Body `{session}`, the same one. The replacement is done (or given up): the backend closes that session now instead of at its deadline. Idempotent. `{status: "closed"}`. |
| `POST /matrix/contacts/resolve` | Body `{org_id, member_user_id?, query?, cursor?, limit?}`. Chat ids of colleagues in one organisation the caller belongs to (see "Finding colleagues"). `{contacts: [{display_name, user_id}], next_cursor}`. |

Every route but `GET /matrix/account` needs MFA when the person has enrolled
it and is limited per account; the limiter runs before the MFA check, so
requests that stop there count too. Every response is `Cache-Control:
no-store`.

| Route | Limit per account | Also needs |
|---|---|---|
| `POST /matrix/session` | 10 a minute (`RATE_LIMIT_MATRIX_SESSION_MAX`) | a confirmed email |
| `GET /matrix/devices` | 30 a minute | |
| `DELETE /matrix/devices/:deviceId`, `POST /matrix/devices/remove-all` | 20 an hour, together | a sign-in in the last five minutes; no credential change in the last 24 hours |
| `POST /matrix/identity-reset` | 10 an hour, and 3 resets in any rolling 24 hours (the times are kept on the row, in database time, so the limit holds across processes and restarts) | a sign-in in the last five minutes; no credential change in the last 24 hours; a confirmed email |
| `POST /matrix/identity-reset/finish` | 30 an hour | |
| `POST /matrix/contacts/resolve` | 30 a minute | a confirmed email |

### Fresh sign-in

Removing devices and resetting an identity cannot be undone, so a session
cookie alone is not enough for them: they need "a sign-in in the last five
minutes" (`backend/src/middleware/recentSignIn.ts`). Otherwise the route
answers `403 recent_sign_in_required` and the client asks the person to sign
in again.

The check reads the `amr` claim of the person's GoTrue access token. GoTrue
keeps one entry per authentication method per session, with the time that
method last succeeded in it, and a refresh keeps those times. Not every
method is a sign-in: some are things a session can do to itself. On the
pinned GoTrue (v2.189.0), anyone holding a session can enrol and verify a new
TOTP factor without the password, which writes a fresh `totp` entry and
raises the session to `aal2`. So each method that GoTrue version can write is
decided explicitly, and anything else counts for nothing:

| `amr` method | Counts as |
|---|---|
| `password`, `oauth`, `sso/saml`, `magiclink` | a sign-in (first factor) |
| `totp`, `mfa/phone`, `mfa/webauthn` | a second factor: never a sign-in, required on top when MFA is enrolled |
| `otp` | nothing. On this GoTrue, every emailed link or code verified outside the PKCE flow (sign-up, invite, password recovery, magic link) records `otp`, so it cannot be told apart from a recovery. This app offers no one-time-code sign-in. |
| `recovery` | nothing: a password-reset link must not unlock a destructive chat action |
| `invite`, `email/signup`, `email_change` | nothing: proof of a mailbox at one moment, not a sign-in |
| `passkey`, `web3` | nothing: they can be registered or linked from an existing session |
| `anonymous`, `token_refresh`, `oauth_provider/authorization_code`, anything else | nothing |

The rule:

- the newest first-factor entry is at most five minutes old;
- when the person has MFA enrolled (GoTrue reports a next level of `aal2`),
  the session must also be `aal2` and hold a second-factor entry **no older
  than** that first-factor entry. Both factors, in this session, recently. A
  session that carries a second-factor entry is held to this even if the
  enrolment lookup said otherwise.

A session that enrols a new factor therefore gains nothing: its first-factor
time stays old. The stack suite (`recentSignIn.stack.test.ts`) shows this
against the real GoTrue: a fresh password sign-in passes; the same session an
hour later fails; that old session after enrolling and verifying a new TOTP
factor fails; an MFA user passes only after password and TOTP, and fails an
hour later; a session from a password-recovery link fails.

**On its own it cannot stop someone who can sign in afresh.** With the
default GoTrue settings, a stolen session can change the account's password
(no current password is asked), then sign in with the new password, and, if
MFA is enrolled, with a TOTP factor it enrolled itself. The cooling-off
period below makes that attacker wait a day. Two GoTrue settings bear on it
as well:

- `GOTRUE_SECURITY_UPDATE_PASSWORD_REQUIRE_CURRENT_PASSWORD=true` asks for
  the current password on a password change. It closes this path for
  sessions signed in by password or OAuth. GoTrue skips it for a session it
  counts as a recovery, which includes `otp`, `magiclink` and `recovery`
  sessions, so whoever controls the mailbox can still reset the password, as
  they always can. The app's own password form (`PATCH /auth/password`) does
  not send the current password today, so turning this on needs that form
  and route changed first.
- `GOTRUE_SECURITY_UPDATE_PASSWORD_REQUIRE_REAUTHENTICATION=true` asks for an
  emailed nonce on a password change, but on v2.189.0 only when the session
  is more than 24 hours old (`internal/api/user.go`), so it does not stop a
  freshly stolen session.

Neither is set in `docker-compose.yml` or the staging override today.
Installs that switch the bridge on should set the first once the password
form sends the current password.

### Cooling-off after a credential change

Removing devices and resetting an identity are also refused for a period
after the person's password or sign-in methods change: 24 hours by default,
`MATRIX_CREDENTIAL_CHANGE_COOLDOWN_HOURS` (1 to 720). The route answers
`403 recent_credential_change`, "For your safety, this is unavailable for a
while after your password or sign-in methods change." Both stolen-session
paths above end in a change of this kind, so the attacker gains nothing at
once, and the person has a day to notice the change (GoTrue's own emails, or
the account's sign-in methods) and act.

The time is read from GoTrue's own records through one database function,
`public.auth_latest_credential_change(user id)`. It is `security definer`
with `search_path = ''`, executable by the service role only (not `anon` or
`authenticated`), and returns one timestamp and nothing else, the way the
backend already reads `auth.users` (`sync_user_password_set`). No role is
given read access to the auth tables. It takes the latest of:

| Source on GoTrue v2.189.0 | What it records |
|---|---|
| `auth.audit_log_entries`, action `user_updated_password`, actor the person | a password change, including the one that completes a password recovery |
| the same, `user_modified`, actor the person | an email (or phone) change requested or confirmed, or a password change; the app calls GoTrue's user update for nothing else |
| the same, `factor_unenrolled`, `factor_deleted` | an MFA factor removed |
| the same, `identity_unlinked` | a sign-in method unlinked |
| the same, `passkey_created`, `passkey_updated`, `passkey_deleted` | a passkey added, renamed or removed |
| the same, `user_modified` or `factor_updated` with the person as `traits.user_id` | an administrator changed the person or one of their factors |
| `auth.mfa_factors.created_at` | an MFA factor added (enrolled, verified or not) |
| `auth.identities.created_at`, more than a minute after the account was created | a sign-in method linked after sign-up |

Not counted:

- a password-recovery **request** (`user_recovery_requested`): anyone can
  make one for any address, so counting it would let a stranger lock a
  person out of these routes. The password change that completes a recovery
  does count;
- signing in with a recovery link, and each MFA verification at sign-in
  (`verification_attempted`): neither changes a credential.

If the time cannot be read, the route fails closed with the generic `500`.
The check runs before anything else touches the homeserver.

It depends on GoTrue writing its audit log to Postgres, which it does unless
`GOTRUE_AUDIT_LOG_DISABLE_POSTGRES` is set; `docker-compose.yml` does not set
it, and an install that does loses the password, email and unlink sources
(factor and identity creation still count). The audit table has no index on
the person, so each check scans it; on a large install, add an expression
index on `(payload ->> 'actor_id')` or prune the log.

The stack suite (`credentialCooldown.stack.test.ts`) shows, against the real
GoTrue: a stolen session that changes the password and signs in again passes
the fresh-sign-in rule and is refused here; so is one that enrols its own
TOTP factor, changes the password, signs in and verifies (and the new factor
alone still holds it once the password change is a day old); a person whose
credentials have not changed is let through at once; both are allowed again
after the period; an administrator's password change and a removed factor
count, an MFA sign-in and a recovery request do not; and only the service
role may call the function.

What remains:

- **A session stolen and held longer than the period.** An attacker who
  changes the password, waits a day without the person noticing, and then
  signs in afresh passes both checks. The change emails GoTrue sends are the
  person's warning.
- **A method this version of GoTrue adds later** and records under another
  audit action. Recheck the list on every GoTrue upgrade.
- **Only these chat routes are protected.** The app's own account routes
  (changing the email or password, enrolling MFA, deleting the account) have
  no recency or cooling-off check of their own; that is outside this bridge.

`POST /matrix/session` also has these rules:

- It needs MFA when the person has enrolled it, as other sensitive routes do.
- It needs a confirmed email address.
- It is limited to 10 requests a minute per account
  (`RATE_LIMIT_MATRIX_SESSION_MAX`). The limit is counted before the MFA
  check, so requests that stop there count too.
- Like every route here, it answers `Cache-Control: no-store`.
- Nothing in the request names the account. The body, the query and headers
  other than the session are not read. The token always names the localpart
  recorded for the caller.

| Answer | When |
|---|---|
| `404 chat_identity_unavailable` | The bridge is switched off, or switched on without a complete configuration. In either case the route does nothing else. |
| `403 email_unconfirmed` | The caller has not confirmed their email address. |
| `403 mfa_verification_required` | The caller enrolled MFA and has not completed it in this session. |
| `409 chat_identity_busy` | Another request is creating this person's account right now. Try again in a moment. |
| `409 chat_identity_blocked` | The homeserver already holds an account under this person's localpart, and the bridge did not create it. An operator must look (see below). |
| `403 chat_account_closed` | The account is being deactivated or has been deactivated: the person's account here is being deleted (see "Account deletion"). |
| `429` | The rate limit was reached. |
| `500 internal_error` | The homeserver failed or could not be reached, or the database failed. The body is the standard generic one. Neither the client nor the log sees the homeserver's error text. |

The other routes answer `404 chat_identity_unavailable` while the bridge is
off, `404 chat_account_not_found` when the caller has no active chat account
yet (they never create one), `409 chat_identity_blocked` and `403
chat_account_closed` as above, `403 recent_sign_in_required`, `403
recent_credential_change` (removing devices and identity reset, see
"Cooling-off after a credential change"), `429`, and the generic `500` for a
homeserver or database failure. The identity reset's own answers are under
"Identity reset".

## Switching it on

Account deletion closes the person's chat account first (see "Account
deletion"), and the database will not delete an account whose chat account is
still open.

> **Not ready for real users yet.** What remains before the bridge is
> switched on for real people:
>
> - **No email sender.** Every identity reset is refused (below). Choosing a
>   provider and sender address is the owner's decision.
> - **Chat media is not purged** on account deletion: the person's uploads
>   (encrypted) stay in this home's media store.
> - **The app's "log out everywhere" does not remove chat devices**: the
>   client must call `POST /matrix/devices/remove-all` itself.
> - **No client** uses these routes yet.
> - A stolen session that changes the password is held off by the
>   cooling-off period only, a day by default (see "Cooling-off after a
>   credential change"); the GoTrue setting that would stop it needs the
>   app's password form to send the current password.

> **Identity reset is refused until an email sender is wired.** Each reset
> sends an email notice to the account's address before it is authorised, so
> that a reset the person did not start does not go unnoticed. The repository
> has no outbound email yet (GoTrue sends only its own sign-in messages), so
> under the default `MATRIX_IDENTITY_RESET=allowed` every reset answers
> `409 identity_reset_not_configured`, and an enabled bridge logs that once
> at startup. Choosing the sender (provider and sender address) is an owner
> decision; it plugs in at
> `backend/src/modules/matrix-identity/matrixIdentity.notice.ts`.

Every setting is read by the backend from the deployment secret store, like
`AUTH_HANDOFF_ENCRYPTION_SECRET`. Only the server name and the public
homeserver URL ever reach a browser, and only in API responses.

| Setting | Required | Meaning |
|---|---|---|
| `MATRIX_IDENTITY_ENABLED` | yes | `true` switches the bridge on. Anything else leaves it off. |
| `MATRIX_SERVER_NAME` | yes | The home's server name, the part after `:` in a user id. |
| `MATRIX_HOMESERVER_URL` | yes | How the backend reaches the homeserver's client and admin API, for example an internal address. In production it must be https or a loopback address (see "The link to the homeserver"). |
| `MATRIX_HOMESERVER_PUBLIC_URL` | yes | How a browser reaches the homeserver's client API. Must be https in production. |
| `MATRIX_REGISTRATION_SHARED_SECRET` | yes | The homeserver's `registration_shared_secret`, at least 32 characters. |
| `MATRIX_ADMIN_ACCESS_TOKEN` | yes | The access token of a dedicated admin service account on the homeserver. |
| `MATRIX_LOGIN_JWT_PRIVATE_KEY` | yes | An ES256 (P-256) private key in PKCS#8 PEM. Literal `\n` escapes are accepted. The homeserver's `jwt_config.secret` holds the public half. |
| `MATRIX_LOGIN_JWT_ISSUER` | yes | The token's `iss`, equal to the homeserver's `jwt_config.issuer`. Use letters, digits and `._:/-`. It must not contain the product name. |
| `MATRIX_IDENTITY_RESET` | no | `allowed` (the default) or `off`. See "The re-authentication password". |
| `MATRIX_REAUTH_ENCRYPTION_SECRET` | while `allowed` | At least 32 characters, used only for this. Generate it with `openssl rand -hex 32`. Only the length is checked, so it must be random: a long guessable phrase passes the check and protects nothing. |
| `MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL` | no | `true` allows a plain-http, non-loopback `MATRIX_HOMESERVER_URL` in production. Set it only for a private network. |
| `MATRIX_HOMESERVER_TIMEOUT_MS` | no | The deadline for each homeserver request: 10,000 by default, clamped to 1,000–60,000. |
| `MATRIX_CREDENTIAL_CHANGE_COOLDOWN_HOURS` | no | How long after a password or sign-in-method change removing devices and identity reset are refused: 24 by default, clamped to 1–720. |
| `RATE_LIMIT_MATRIX_SESSION_MAX` | no | Sessions per account per minute. The default is 10. |

If the bridge is switched on with a setting missing or invalid, the backend
refuses to start and names the setting. It does not name the setting's value.

Make a key pair with:

```bash
openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out login-jwt.key
openssl pkey -in login-jwt.key -pubout -out login-jwt.pub.pem
```

The homeserver needs the settings in `infra/matrix-local/config/home-a.yaml`
and the `jwt_config` that `infra/matrix-local/gen-secrets.sh` writes:

- `jwt_config` with `algorithm: ES256`, `secret` set to the public key,
  `issuer`, `audiences: [<server name>]` and `subject_claim: sub`;
- `password_config: {enabled: only_for_reauth}`;
- `enable_registration: false`;
- `registration_shared_secret`.

Run Synapse, not Tuwunel. Tuwunel accepts a login token as the step that
authorises replacing a person's identity.

### The link to the homeserver

`MATRIX_HOMESERVER_URL` may be plain http. That link carries:

- the admin token, on every admin call;
- the registration MAC exchange;
- the re-authentication password, at registration;
- the access token that registration returns, until the bridge logs it out.

So it must be TLS or a private network that nothing else can listen on. In
production the backend refuses to start with a plain-http
`MATRIX_HOMESERVER_URL` unless its host is a loopback address (`localhost`,
`127.0.0.0/8` or `::1`) or `MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL=true` is
set. Set that only when the address is on a private network, for example a
container network that only the backend and the homeserver join. Outside
production plain http is accepted, for the local harness.

### Clocks

- Crash recovery compares the homeserver's record of when the account was
  created with the row's `created_at` from the database, allowing 5 seconds.
  **Keep the database's and the homeserver's clocks in sync (NTP).** If the
  homeserver's clock runs more than 5 seconds behind the database's, a genuine
  crash recovery looks like a foreign account and the row goes to `conflict`.
  That fails closed: the person cannot use chat until an operator resolves it.
- The provisioning lease is set and compared with the backend process's own
  clock. Skew between backend instances is harmless: a skewed instance may
  take over a lease early, but every write is a compare-and-set on the attempt
  counter, so the earlier holder's writes are refused and only one attempt's
  result is ever recorded.

## What the bridge holds, and the deployment requirement

The bridge holds the login signing key, the registration shared secret, the
admin token and, under the reset default, the encryption secret. **Treat
the login signing key like the admin token.** Synapse 1.167 behaves as follows
(shown on the harness):

- Token login signs in as any local account named in `sub`, a server admin
  account included. The admin API is then open to the holder.
- Token login creates an account for any name not taken yet. No setting turns
  this off.
- Synapse cannot require `exp` and does not track `jti`. A copied token signs
  in again, each time as a new device, until about three minutes after it was
  minted: 60 seconds of life plus Synapse's 120 seconds of clock skew.

So:

1. **The homeserver's admin API (`/_synapse/admin/*`) must not be reachable
   from where clients connect.** Serve `/_matrix/*` and the `.well-known`
   files publicly. Reach the admin API only on an internal address, given as
   `MATRIX_HOMESERVER_URL`. `MATRIX_HOMESERVER_PUBLIC_URL` must be an address
   that does not route `/_synapse/admin`. In the local harness these are *not*
   separated: the plain client listener on `127.0.0.1:38008` and the TLS
   federation listener both carry `/_synapse/admin`. That is acceptable only
   because every port binds 127.0.0.1 and the harness is a throwaway test
   fixture.
2. Keep the signing key, the shared secret and the admin token in the same
   secret store with the same access rules. None of them is ever logged.
3. The bridge mints a token **only** for a localpart it has itself recorded as
   an active person account (`p` and 20 base32 characters) for the signed-in
   caller. It never mints for client input, an admin account or any other
   name.
4. The bridge always sets `exp` to 60 seconds after `iat`. It sends the token
   only in a no-store response to the authenticated caller, never logs it,
   and limits minting per account.
5. The bridge never uses the admin "log in as user" route
   (`POST /_synapse/admin/v1/users/<id>/login`). That token has no device. It
   survives the person's own "log out everywhere", and it survives
   deactivation with erase. The homeserver client has no method for that
   route.
6. Deactivation with erase does not finish an account against the operator.
   An admin can reactivate an erased account, after which token login works
   again. Account deletion says so (see "Account deletion"), and the bridge
   never mints a token for a closed row.

## How an account is created

The table holds one row per person per home:

- the account id;
- a random localpart (`p` and 20 base32 characters). It is never derived from
  the email, the name or the product name, and it never changes;
- the server name;
- a state;
- the encrypted re-authentication password, or none;
- timestamps, including when deactivation was requested and done;
- when its recent identity resets were authorised;
- while a reset is open, its interactive-auth session id, sealed like the
  password, and when it must be closed.

One more row per home has kind `reset_sink` and no owner: the account that
closes reset sessions (see "Identity reset").

The table is reachable only by the backend's service role. A trigger refuses
any change to a row's home, kind or localpart, and any change to its owner
except the one account deletion makes (see "Account deletion"). Rows in
`active`, `deactivating` or `deactivated` cannot be deleted, and a closing or
closed row cannot be reopened.

`POST /matrix/session` moves a row through these states:

- **No row.** The bridge inserts a `provisioning` row with a new localpart and,
  under the reset default, the encrypted password. The unique index on
  (owner, server name) admits one row. A request that loses the race reads the
  winner's row.
- **`provisioning`.** The bridge takes a lease, a compare-and-set on the
  state, the attempt counter and the lease expiry, so one request registers at
  a time. It then registers the account through the shared-secret API as a
  non-admin with the random password, and logs out the device that
  registration creates. If the logout fails, it deletes that device through
  the admin API. Finally the row becomes `active`. Other requests wait up to
  five seconds and then answer `chat_identity_busy`.
- **Homeserver failure.** The lease is given back and the row stays
  `provisioning`. The next request retries with the same localpart and the
  same password.
- **Crash after registering but before recording.** The row keeps its lease
  until the lease expires. One attempt is five homeserver deadlines plus five
  seconds. The next request's registration then gets `M_USER_IN_USE`. The
  bridge adopts the existing account only if all of these hold, checked in
  this order:
  1. The admin user view says it is not an admin, deactivated, erased,
     locked, suspended, shadow-banned, a guest, an application-service user
     or a typed user.
  2. It was created no earlier than the row, allowing 5 seconds of clock
     difference (see "Clocks").
  3. It has at most one device, which is what the bridge's own registration
     leaves.
  4. `/keys/query`, made with the admin service account's own token, shows
     no device keys and no cross-signing keys (master, self-signing or
     user-signing). An account the bridge registered has never had any.
  5. The bridge deletes the device, which also revokes its access token and
     deletes its device keys.
  6. `/keys/query` still shows no keys. Step 4 runs before the deletion
     because deleting a device deletes its keys. Step 6 runs after it because
     until then a live session could still publish some.

  On adoption the stored re-authentication password is **always dropped**
  (see below), and the backend logs `recovered an interrupted provisioning
  attempt`.
- **Anything else** means another account holds the localpart. That could be
  an account made by token login or by an admin. The row becomes `conflict`:
  the bridge refuses it, never adopts it, and never mints a token for it. The
  backend logs `[matrix-identity] ALERT localpart collision` with the row id
  and the owner id only.

To resolve a `conflict`:

1. Find out how the account was created. Token login with the bridge's key or
   an admin action are the likely causes, and either one means a credential
   is in the wrong hands.
2. Rotate whatever leaked.
3. Deactivate the foreign account on the homeserver.
4. Delete the row, if it is still in `conflict`. The next session creates a
   new random localpart:

   <!-- operator-sql: delete-conflict-row -->
   ```sql
   delete from public.matrix_accounts where id = '<row id>' and state = 'conflict';
   ```

   This step does not apply to a row that account deletion has already
   closed (`deactivated`): such a row is the tombstone that keeps the
   localpart reserved, and the database refuses to delete it.

What the bridge cannot check is that the account has the bridge's password.
Synapse has no password check that leaves no device and no session behind:
every password step of user-interactive auth needs an access token, which
means a sign-in (a new device) or the admin "log in as user" token, which the
bridge never uses. Its admin user view does not say whether a password is set
either.

That leaves this residual risk. Someone who can read this database *and*
holds the login signing key can sign in by token at a recorded localpart
before the bridge registers it, or after an interrupted attempt. Synapse
creates the account (one device, no password). If that person publishes any
key, the bridge refuses the account (`conflict`). If they publish none, the
account looks exactly like the bridge's own and is adopted. In that case:

- their device and its token are deleted before adoption;
- no identity of theirs survives, because no keys were published;
- the row keeps no re-authentication password, so identity reset is
  unavailable for that person rather than silently failing (the account may
  have no password at all).

That person already holds the operator's powers: the signing key alone signs
in as any account.

## The re-authentication password

Each account is registered with a random 256-bit password. Under
`password_config: only_for_reauth`, the password cannot sign in, and nobody
can change it, admins included. It is the only thing that can authorise
replacing the person's cross-signing identity.

- **`MATRIX_IDENTITY_RESET=allowed`** (the default, decision
  `D-IDENTITY-RESET`). The password is stored encrypted, for identity reset
  (below). The backend uses it itself, server to server; no route returns it.
  - Encryption follows the scheme the backend already uses for stored secrets
    (user API keys, connector credentials, auth hand-off tickets): AES-256-GCM
    under a key derived with scrypt from `MATRIX_REAUTH_ENCRYPTION_SECRET`,
    with a fresh IV for each value.
  - The ciphertext is bound to its row (account, owner, home and localpart) as
    associated data. A value copied into another row does not decrypt.
  - The consequence is that a full backend compromise can replace
    identities. Every contact would then see a warning that blocks messages
    until they accept it.
- **`MATRIX_IDENTITY_RESET=off`** (no-reset mode). The password is generated,
  used for registration and dropped. Losing every device then means a new
  account.

No route ever returns the password, and nothing logs it. An account adopted
after an interrupted attempt never keeps one (see "How an account is
created").

### Changing the mode

- **`allowed` to `off`.** Rows created from then on store nothing. Passwords
  already stored on active rows **stay stored**: switching the mode does not
  delete them. `off` no longer requires `MATRIX_REAUTH_ENCRYPTION_SECRET`, and
  without it the stored values cannot be read. To purge them, run this as the
  service role (the backend's database owner):

  <!-- operator-sql: purge-stored-passwords -->
  ```sql
  update public.matrix_accounts
     set reauth_secret_ciphertext = null,
         reauth_secret_iv = null,
         reauth_secret_tag = null
   where reauth_secret_ciphertext is not null and kind = 'person';
  ```

  It leaves the reset sink's password (below) alone, so that resets work
  again if the mode returns to `allowed`.

  There is no route for this.
- **`off` to `allowed`.** Only accounts created from then on get a stored
  password. Existing accounts have none.

### Rotating `MATRIX_REAUTH_ENCRYPTION_SECRET`

There is no re-encryption tool yet. After a rotation:

- rows still in `provisioning` that hold a password sealed under the old
  secret answer `500` on every session request. The bridge will not register
  with a different password than the one it stored. Resolve each one by
  checking that no account exists on the homeserver at its localpart, then
  deleting the row;
- active rows' stored passwords no longer decrypt, so identity reset is
  unavailable for those people. Sign-in is unaffected;
- the reset sink's password (see "Identity reset") no longer decrypts
  either. Every identity reset then fails closed with `500` and the log says
  `ALERT the reset sink's stored password does not decrypt`, because a
  session the bridge could not close afterwards is never authorised. Retire
  the sink: deactivate its account on the homeserver, then record it
  retired. The next reset registers a new one.

  <!-- operator-sql: retire-reset-sink -->
  ```sql
  update public.matrix_accounts
     set state = 'deactivated',
         deactivation_requested_at = coalesce(deactivation_requested_at, now()),
         deactivated_at = now(),
         updated_at = now(),
         reauth_secret_ciphertext = null,
         reauth_secret_iv = null,
         reauth_secret_tag = null
   where kind = 'reset_sink' and server_name = '<server name>' and state <> 'deactivated';
  ```

- an identity-reset session still open (authorised in the last two minutes,
  or not yet closed because the homeserver was down) cannot be read back, so
  it cannot be closed: the record is forgotten, the log says `ALERT a
  recorded identity-reset session does not decrypt`, the audit log records
  `chat.identity_reset.close_failed`, and the session may stay usable on the
  homeserver for up to 48 hours from its authorisation. **Do not rotate or
  remove the secret while a reset is open.** Check first; this must return 0:

  <!-- operator-sql: open-reset-sessions -->
  ```sql
  select count(*) as open_resets
    from public.matrix_accounts
   where identity_reset_session_ciphertext is not null;
  ```

  Switching identity reset `off`, or the bridge off, is not a way around
  this: the deadline job then cannot run either.

Rotate only when the old secret has leaked, and expect to purge the stored
passwords with the SQL above.

## Devices

Signing out in a browser removes that browser's chat device, and the client
does that itself, with its own access token (`POST /_matrix/client/v3/logout`),
before it clears its store (decision D-S4-SIGNOUT). The backend cannot: it
never holds a person's Matrix access token.

What only the backend can do is remove devices the person cannot reach any
more: a lost laptop, a browser on a shared computer, a device they do not
recognise. Matrix's own device deletion asks for the account's password in
user-interactive auth, and the person has no password they know, so the
bridge uses the admin API (`delete_devices`), scoped to the caller's own user
id. On Synapse 1.167 that also revokes each device's access and refresh tokens
and deletes its device keys (shown on the harness). Every removal is written
to the audit log as `chat.device.removed` or `chat.devices.removed_all`, with
the account's row id, the count and the caller's network coarsened to a /24
(IPv4) or /48 (IPv6).

`GET /matrix/devices` shows the person every device signed in to their chat
account, with its name and last activity. A device the person does not
recognise is the visible trace of a sign-in they did not make; by the trust
rule it gets no messages, and the person can remove it.

Signing out everywhere here (`POST /auth/logout` with `scope: global`, or a
password change that signs out) does **not** remove chat devices today. The
client can call `remove-all` when the person asks for that.

## Identity reset

> **No client crypto package offers a reset yet.** `packages/chat-crypto`
> never asks for an identity to be replaced, and a chat client's transport
> must not drive this flow: a 401 with interactive-auth flows on
> `POST /_matrix/client/v3/keys/device_signing/upload` is a failure to
> report, never a challenge to complete. A transport that completed it
> would turn any upload the crypto package did not mean as a reset into
> one. Why a reset is not offered, and what it needs:
> `packages/chat-crypto/docs/staged-identity-reset.md`. The backend routes
> below stay for that design.

When a person has lost every device, a new device replaces their
cross-signing identity. The keys are made on that device; the backend never
sees them. Synapse accepts a replacement only after the `m.login.password`
stage of user-interactive auth, with the account's re-authentication
password, which only the backend holds.

The backend does not give the password to the browser. Instead:

1. The client uploads its new keys
   (`POST /_matrix/client/v3/keys/device_signing/upload`) and gets the
   homeserver's 401 challenge with a `session` id.
2. It sends only that id: `POST /matrix/identity-reset {session}`.
3. The backend reads the session without a password, with the admin service
   account's own token, on the same route. It must be an open session on the
   signing-key route; otherwise `400 identity_reset_session_invalid`. A
   session whose stage is already complete, and is not the reset this
   account has on record, is refused with `409 identity_reset_session_used`
   and written to the audit log as `chat.identity_reset.refused` (which
   account it was completed for cannot be read from the homeserver, so it is
   recorded either way).
4. In one locked step in database time it takes one of the account's three
   resets in any rolling 24 hours and records the session, sealed like the
   password, with a deadline two minutes later. It queues a job for that
   deadline, writes `chat.identity_reset.authorized` to the audit log (the
   row id and the coarse network), and hands the notice to the email sender.
   If any of these fails, nothing is released and the session is closed
   (below).
5. It completes the password stage of that session for the caller's own
   account, then reads the session again to confirm.
6. The client repeats its upload with `auth: {session}` and the replacement
   succeeds.
7. The client calls `POST /matrix/identity-reset/finish {session}`, and the
   backend closes the session. If the client never does, the deadline job
   closes it two minutes after step 4, and a later reset closes any earlier
   session first.

This works because of how Synapse 1.167 handles a session on this route. It
checks that the session was opened on the same route and method. It records
which user created the session but does not compare it on this path. It
records a completed stage on the session before it compares the
authenticated user with the requester, and that comparison is the real
binding: the stage counts for the account whose password completed it. The
admin request itself is therefore refused as "another user", which the
backend expects; the person's own retry is accepted; anyone else's is
refused. The harness shows each property:

- the client's own retry succeeds only after the backend's step;
- a session opened on another route (account deactivation, device deletion)
  is refused before the password is checked, and the backend never sends the
  password to one: it reads the session first;
- a session completed for one account does not authorise another account.

For its request to reach that check, the admin service account needs a
published master key of its own. The bridge uploads a throwaway one the first
time (a first upload needs no interactive auth) and discards the private
half. The admin account is never in a room.

A "read" of a session is not free of effects. Synapse stores each request's
body and the requester's address and user agent on the session, so each of
the backend's requests replaces the stored body with its own (the admin's
throwaway key) and records the backend's address. That is harmless: the
upload that finally succeeds uses its own body. While the admin account has
no master key, the same request would instead publish the throwaway key and
touch no session, which is why the bridge makes sure of the key first.

### Closing the session

Synapse keeps a session for 48 hours after it was opened and does not close
it when it is used. A completed session is accepted again, with any keys,
any number of times, from any of the person's devices, outside the backend's
limit, audit and email (the harness shows a second replacement with other
keys succeeding). So the backend closes it.

Synapse stores a completed stage per session and stage type, and a later
completion **replaces** it. The backend keeps one account per home for this,
the **reset sink**: an ordinary non-admin account it registers on first use,
with a random localpart of the same form as a person's, a password sealed
like theirs, no device, and no owner. Its row has kind `reset_sink`; the
database keeps it to one per home and refuses it an owner, a reset history or
a reset session. The bridge never mints a login token for it: minting looks
rows up by owner and refuses any row that is not a person's. Whoever holds
the login signing key could still mint one themselves, since the sink's
localpart has the same form as a person's, and sign in as the sink. That
gains little: the sink can upload its own cross-signing keys, with a closed
session or without one, but not anyone else's, and later resets still work,
because closing only needs the sink's password, which signing in does not
change. The signing-key holder can do far more by signing in as a person
(see "A compromised backend can reset anyone" below).

To close a session, the backend completes its password stage once more, for
the sink. From then on the stage belongs to the sink, and the
person's own upload with the session is refused ("Invalid auth"), as is
anyone else's. On the harness: after closing, the person's retry with other
keys is refused from the device that started the reset and from another
device, someone else's is refused, the published identity is unchanged, and
a new reset still works. Each close is written to the audit log as
`chat.identity_reset.closed` with its reason (`finished`, `deadline`,
`superseded`, `expired`, or why an authorisation was abandoned). A recorded
session that does not decrypt (the encryption secret was rotated or removed
while the reset was open) cannot be closed: it is forgotten so later resets
are not blocked, the log says `ALERT a recorded identity-reset session does
not decrypt`, and the audit log records `chat.identity_reset.close_failed`
with the time until which it may stay usable (48 hours from authorisation).

**What remains is the window between authorisation and closing**: at most
two minutes, or until the client calls `finish`, or until the deadline job
runs. The queue runs due jobs every few seconds. When closing fails (the
homeserver is down), the job retries on its own schedule, after the time it
has been failing, from 30 seconds up to every 5 minutes, and logs `ALERT an
identity-reset session has not been closed for over 10 minutes` with the job
id and row id once it has been failing that long (first after about 13
minutes, then at each retry). It never ends in `failed` while the session
could be used: it defers rather than spending attempts, and is queued with
an unbounded attempt count besides. 48 hours after authorisation Synapse has
forgotten the session, and the next run forgets the record without calling
the homeserver (`chat.identity_reset.closed`, reason `expired`). While chat is
switched off the job waits an hour at a time and logs an ALERT each time,
since nothing can close the session; the window then lasts up to those 48
hours. Within the window, whoever holds both the session id and an
access token of the person can replace the person's identity again, with
keys of their choice, without a new authorisation, audit entry or email. The
id travels only between the person's client, the backend and the homeserver;
the backend stores it sealed and never logs it. A client that is slower than
two minutes to repeat its upload finds the session closed and must start a
new reset (which uses one of the three).

Other limits:

- **The password does not change.** Under `only_for_reauth` no route can set
  or change it (admin and user password changes are refused), so the same
  password authorises the next reset.
- **It depends on Synapse's behaviour.** If a later Synapse binds sessions to
  their requester, step 5 stops working and resets fail closed (`500`). If it
  stops replacing a completed stage, closing stops working; the harness
  suite would show either. Rerun `npm run test:matrix --prefix backend` on
  every Synapse upgrade.
- **A compromised backend can reset anyone.** Whoever controls the backend
  holds the login signing key and every stored password. They can mint a
  login token for a person, sign in as them (a new device), start an upload
  of their own keys, and complete the stage with the stored password. No
  email is sent, because the backend controls the sender, and nothing is
  audited that they cannot also suppress. The only signal left is the
  identity-change warning in the person's contacts' clients, and only if
  those clients enforce it. This app's client does: by its trust rule a
  changed identity is blocked until the contact acknowledges it. Clients of
  other homes may only show a notice.

| Answer | When |
|---|---|
| `200 {status: "authorized"}` | The stage is complete. Also when the same request is repeated for the reset on record and its stage is complete: nothing is sent again. |
| `409 identity_reset_unavailable` | `MATRIX_IDENTITY_RESET=off`, or this account keeps no password (it was adopted after a crash, created while reset was off, or its password no longer decrypts). A new chat account is the only way. |
| `409 identity_reset_not_configured` | No email sender for the notice is configured (today, always). |
| `400 identity_reset_session_invalid` | The session id is malformed, unknown, or belongs to another route; or it is the reset on record but was never completed (it is closed; start again). For `finish`: not the caller's recorded session. |
| `409 identity_reset_session_used` | The session was already completed and is not this account's reset on record. Start again. |
| `409 chat_identity_busy` | Another reset for this account is being recorded at the same moment. |
| `429 identity_reset_rate_limited` | Three resets in the last 24 hours. |
| `403 recent_credential_change` | The account's password or sign-in methods changed in the last 24 hours (see "Cooling-off after a credential change"). Nothing was read or recorded. |
| `403 recent_sign_in_required`, `403 mfa_verification_required`, `403 email_unconfirmed` | As for the other routes. |
| `500 internal_error` | The homeserver failed, the deadline could not be queued, the audit row could not be written, the notice was not accepted, or the homeserver refused the stored password (logged as `ALERT stored re-authentication password was refused`, with the row id only). In each case the session is closed. |

Every reset is loud to the person's contacts: each one who had seen the old
identity is stopped by a warning until they accept the new one.

## Account deletion

When a person deletes their account here, the `account.delete` job closes
their chat account first, before any other data is deleted:

1. The row moves to `deactivating` (a compare-and-set; a row still being
   provisioned waits for its lease to run out).
2. Every device of the Matrix account is deleted, which revokes their access
   and refresh tokens and deletes their device keys.
3. The account is deactivated with erase on the homeserver.
4. The row moves to `deactivated`, with the time; its stored
   re-authentication password, reset history and any open reset session are
   dropped.

Before steps 2 and 3 believe that an account is already gone, the backend
needs a positive sign that it is talking to the configured homeserver: the
admin account's own id (`whoami`) must answer, on the configured server
name. Only Synapse's own `404 M_NOT_FOUND` counts as "no such account"; a
bare 404 (for example a reverse proxy that blocks `/_synapse/admin`) is a
failure, never "already closed". And "no such account" is accepted only for
a row that never became active (its registration may never have reached the
homeserver). Synapse never deletes an account, so for a row that was active
it means something is wrong; the backend logs `ALERT a chat account that was
active is missing from the homeserver`, and the deletion waits for an
operator.

Each step can be repeated, so a crash between steps is repaired by the next
attempt. The job then deletes the rest of the account's data and, last, the
auth user.

**The order is enforced by the database**, not only by the job. The row's
foreign key to the auth user is `on delete set null`, and the trigger refuses
to clear the owner unless the row is already `deactivated`, so deleting an
auth user whose chat account is open fails. A homeserver outage therefore
delays the deletion and never skips the chat account.

**When the deletion cannot finish.** A failing homeserver call fails the
job, which retries on the queue's backoff: 20 attempts, 30 seconds growing
threefold to a 30-minute cap, about 7.8 hours in all. Then the job lands in
`failed`, reported as an error (`[dbq] job permanently failed`, with `chat
account not closed: step=... kind=...`), and the failure hook adds `ALERT
account deletion failed with the chat account still open` with the job id.
At that point:

- the person's sessions were revoked when they asked, but **none of their
  data has been deleted**, their account still exists, and they can sign in
  again;
- **the queue deletes `failed` jobs 30 days after they failed**
  (`FAILED_RETENTION_MS` in `backend/src/lib/dbq/runner.ts`). After that no
  record of the unfinished deletion is left anywhere, and nothing will retry
  it.

So the operator must, within those 30 days, fix the homeserver and set the
job back to `pending`:

<!-- operator-sql: find-failed-deletions -->
```sql
select id, finished_at, last_error
  from public.db_jobs
 where kind = 'account.delete' and status = 'failed'
 order by finished_at;
```

<!-- operator-sql: requeue-failed-deletion -->
```sql
update public.db_jobs
   set status = 'pending', attempts = 0, run_at = now(),
       claimed_at = null, finished_at = null
 where id = '<job id>' and kind = 'account.delete' and status = 'failed';
```

The inline path (a deployment with no job runner) instead answers the
person's request with a generic error, every time they try, until the
homeserver is fixed.

If the bridge has been switched off while chat accounts exist (or moved to
another server name), those accounts cannot be closed. Their owners'
deletions then **wait**: the job defers itself hourly without spending its
retries, so it never fails and is never swept, and each deferral logs
`[account.delete] waiting: the chat account cannot be closed while chat is
not configured` with the job id. At startup the backend logs how many chat
accounts are waiting. Switch the bridge back on, or close each account on
the homeserver by hand (delete its devices, then deactivate it with erase)
and record the row closed with exactly this, or deleting its owner keeps
failing the tombstone check:

<!-- operator-sql: close-row-by-hand -->
```sql
update public.matrix_accounts
   set state = 'deactivated',
       deactivation_requested_at = coalesce(deactivation_requested_at, now()),
       deactivated_at = now(),
       updated_at = now(),
       reauth_secret_ciphertext = null,
       reauth_secret_iv = null,
       reauth_secret_tag = null,
       identity_reset_times = '{}',
       identity_reset_session_ciphertext = null,
       identity_reset_session_iv = null,
       identity_reset_session_tag = null,
       identity_reset_session_close_after = null
 where id = '<row id>' and kind = 'person' and state <> 'deactivated';
```

With the bridge off and no chat account, deletion behaves as it did before,
except that it now reads `public.matrix_accounts`: a deployment that skipped
the migrations (`20261211_01` and `_02`) cannot delete accounts until they
are applied (Compose's `db-init` applies them), and logs so at startup.

A row in `conflict` (an account at its localpart that the bridge did not
create, never used by the person) is closed **without** touching the
homeserver: erasing it would destroy what the operator needs to investigate.
The backend logs `ALERT closed a conflict row without touching the homeserver
account at its localpart`; the operator still resolves it as described above.

**What stays, the tombstone.** After the auth user is gone, the row stays with
no owner, no secret and no reset history. It keeps exactly: its own random id;
the kind (`person`); the random localpart; the server name; the state
(`deactivated`); the provisioning attempt counter (and an expired lease time,
if one was left); and the times it was created, last updated, provisioned,
found in conflict, asked to close, and closed. Nothing links it to the person
any more. It keeps the localpart reserved, so no later row can be given the
erased account's localpart and be minted tokens for it.

**Residual: a provisioning attempt that outlives its row.** An attempt that
registers the account is paused (a stopped process, a very slow homeserver)
past its 30-second lease; meanwhile account deletion closes the row
(deactivating a never-registered account is "not found", which is accepted
for a row that never became active). The paused attempt then registers the
account. That leaves a live account on the homeserver with no device and a
password nobody can use to sign in (`only_for_reauth`), which the bridge
never mints a token for. The tombstone keeps its localpart reserved. An
operator can find such accounts by listing the homeserver's users whose
localparts belong to tombstones and that are not deactivated.

**What deactivation with erase does on this install's homeserver** (Synapse
1.167): it ends every session (puppet tokens included) and deletes every
device and its keys; clears the password; erases the display name and avatar;
rejects pending invites and leaves every room; purges account data; and
marks the account erased. Token login for it is refused, and its localpart
can never be registered again.

**What it does not do:**

- Messages already delivered stay readable on the recipients' devices, which
  hold the keys.
- Other homes keep their copies of the encrypted events and of the room
  state, including old membership events with the display name.
- This home keeps the encrypted event rows. Attachments the person uploaded
  (encrypted) stay in its media store: the deletion does not purge media.
- **It is not final against the operator.** Anyone with the homeserver's
  admin access can reactivate an erased account, after which token login works
  for it again. Its old cross-signing identity is still published, and with
  its password cleared nothing can replace it. The bridge never mints a token
  for a closed row, and never creates the admin "log in as user" token that
  would survive an erase.

The plain sentence for the person: "Your chat account is closed and your name
is removed. Messages you already sent stay with the people who received them,
and other servers keep their encrypted copies."

Organisation offboarding (S9) does not close a person's chat account; their
account and direct messages are theirs. `closeMatrixAccountsForUser` in the
module's facade is the step any later caller would use.

## Finding colleagues

There is no public directory (decision `D-ORG-POLICY`).
`POST /matrix/contacts/resolve` names **one** organisation the caller belongs
to and answers with the display name and chat id of each member who already
has an active chat account on this install.

- It is authorised exactly as the member roster is (`GET
  /orgs/:orgId/members`, `getOrgRole`): a caller outside the organisation gets
  the roster's `404 Organization not found`, whether it exists or not.
- Its answer is a subset of what that roster already shows the caller. The
  one new fact is whether a colleague has opened chat. A member without a
  chat account is simply absent.
- It never creates an account for anyone, the caller included.
- `member_user_id` narrows it to one member; `query` matches the start of a
  member's display name, of a word in it, or of their email address, only
  within the roster, so it answers nothing about an arbitrary address.
- Pages hold up to `limit` (default 50, at most 100), in a stable order;
  `next_cursor` continues.
- People on other homes are found by entering their exact chat id in the
  client. There is no lookup for them here.

## Tests

| Command | What it covers |
|---|---|
| `npm test --prefix backend -- src/modules/matrix-identity src/lib/__tests__/matrixIdentityConfig.test.ts src/middleware/recentSignIn.test.ts src/__tests__/integration/matrixIdentity.routes.test.ts src/__tests__/integration/matrixIdentity.lifecycle.routes.test.ts src/lib/dbq/__tests__/handlers.test.ts` | Localparts, tokens, secrets, the homeserver client against a stub server (a bare 404 is never "not found"), the state machine (races, crash recovery, collisions), devices, identity reset (session checks, order of audit, notice and release, the rolling limit, closing the session on finish, at the deadline and before the next reset, the deadline job's retries, alert and 48-hour end, an unreadable session, the sink, never minting for the sink), the cooling-off period after a credential change, closing an account (every step failing and resuming, the homeserver check), colleague lookup scope, the fresh-sign-in rule for every `amr` method GoTrue writes, configuration, the routes, and the account-deletion job (the chat step first, deferral, the failure alert). These run in the default suite. |
| `npm run test:stack --prefix backend` | `matrixIdentity.stack.test.ts`: the unique keys, the compare-and-set lease, the immutability trigger, the format check, the deny-all grants; that an auth user cannot be deleted while their chat account is open, the tombstone afterwards, the delete and reopen guards, deactivation by compare-and-set; reset slots in database time (rolling 24 hours, one open session); the reset sink's constraints; the startup count; and every operator SQL statement in this document, read from it and run as written. `recentSignIn.stack.test.ts`: the fresh-sign-in rule against the real GoTrue (see "Fresh sign-in"). `credentialCooldown.stack.test.ts`: the cooling-off rule against the real GoTrue, both stolen-session attacks refused, the sources that count and do not, and the function's grants (see "Cooling-off after a credential change"). Use `STACK_TEST_FRESH=1` after a schema change. |
| `npm run test:matrix --prefix backend` | Opt-in. It brings up `infra/matrix-local` with its own scripts and runs `matrixIdentity.harness.test.ts` against real Synapse, then always takes the harness down. The tests check that: <ul><li>a session's token signs in as a device that uploads keys;</li><li>a second session reuses the account;</li><li>home B refuses home A's token;</li><li>the stored password authorises an identity replacement;</li><li>a crash is recovered, and the stored password is dropped;</li><li>a token-login account created <em>before</em> the row, and an admin account, are refused;</li><li>a token-login account created <em>after</em> the row is refused when it has uploaded device keys or a cross-signing identity;</li><li>such an account with no keys <em>is</em> adopted (the residual risk above): the intruder's device and token are revoked and no password is kept;</li><li>the device list matches the homeserver's; removing one device, or all, revokes their access and refresh tokens;</li><li>a client replaces its master key only after the bridge completes its session's password stage, a session on another route is never completed, and an account without a stored password gets the typed refusal;</li><li>until it is closed, a completed session accepts a second replacement with other keys; once closed (on finish, or by the deadline job), the person's retry is refused from any device, so is anyone else's, the identity is unchanged, and a new reset still works;</li><li>closing an account erases it: its tokens die, token login is refused (`M_USER_DEACTIVATED`), the bridge mints nothing more, and the localpart cannot be registered again.</li></ul> |
