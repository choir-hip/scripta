# Local two-home Matrix federation harness

Two independent, stock Matrix homeservers on one machine, federating with
each other over TLS, plus a proof script that can be run again and again.
Later work (the web client, agent embeds, mobile, safety) tests federation
against this harness. It is a local test fixture only: no application code,
no identity bridge and no client live here, and nothing here is a deployment.

| | home A | home B (default) | home B (optional profile) |
|---|---|---|---|
| Server name | `home-a.test` | `home-b.test` | `home-b.test` |
| Implementation | Synapse 1.167.0 | Synapse 1.167.0 | Tuwunel 2.1.0 |
| Store | PostgreSQL 17.6 (its own) | PostgreSQL 17.6 (its own) | RocksDB (built in) |
| Client API on the host | `http://127.0.0.1:38008` | `http://127.0.0.1:38009` | `http://127.0.0.1:38009` |
| Federation TLS listener on the host | `127.0.0.1:38448` | `127.0.0.1:38449` | `127.0.0.1:38449` |

Images are pinned by digest in `compose.yml`:

- `matrixdotorg/synapse:v1.167.0@sha256:f71842bcef5d2b5e233944500f60ac1e11220425dccb125f8e1212ec25e3138a`
- `postgres:17.6@sha256:00bc86618629af00d2937fdc5a5d63db3ff8450acf52f0636ec813c7f4902929`
- `jevolk/tuwunel:v2.1.0@sha256:d63ce59869f341c09ee89e3a4e355147b18488f9293cc78bc9ab14ff2036f2b5`

Every published port binds 127.0.0.1 only. Override a port with
`HOME_A_CLIENT_PORT`, `HOME_B_CLIENT_PORT`, `HOME_A_FED_PORT` or
`HOME_B_FED_PORT`, and the Compose project name (default `matrix-local-fed`)
with `MATRIX_LOCAL_PROJECT`; see `lib.sh`.

## Run it

Needs Docker, Node 22 or newer, and `openssl`.

```bash
./verify.sh                          # up, proof, down (always cleans up); about a minute warm
MATRIX_LOCAL_HOME_B=tuwunel ./verify.sh   # the same with Tuwunel as home B
npm run verify -- matrix-local       # from the repository root: verify.sh

./up.sh                              # bring up from nothing and wait until healthy
./proof.sh                           # run the proof against the running stack (re-runnable)
./add-user.sh home-a alice           # create an account, print its login as JSON
./login-token.sh home-a alice        # mint a 60 s login token (JWT) for it, as the bridge will
./down.sh                            # stop and delete containers, networks, volumes and .state/
```

`up.sh` always starts from nothing: it runs `down.sh` first, then
`gen-secrets.sh`, then `docker compose up --wait`. `docker compose` commands
for this stack need the project and profile that `lib.sh` sets, so run them
as `source lib.sh; mlc logs home-a` (for example).

`.github/workflows/matrix-local.yml` runs `verify.sh` for both home B
implementations when files here change. It does not gate the staging deploy
(`docs/ci.md`).

## How it is put together

- **Discovery without DNS.** The Compose network gives each homeserver the
  alias `home-a.test` or `home-b.test`. Each serves federation, and the
  server well-known (`{"m.server": "home-x.test:443"}`), on a TLS listener on
  port 443 inside its container, so the other home finds it by the standard
  well-known lookup with no SRV query, no `/etc/hosts` change and no real DNS.
  Synapse serves the well-known only from a client resource, so that
  listener also carries the client API; a real deployment's reverse proxy
  would not expose `/_synapse/admin` there.
- **TLS from a throwaway CA.** `gen-secrets.sh` creates a new CA (valid for
  seven days) and a certificate for each server name at every bring-up, in
  the gitignored `.state/`, which `down.sh` deletes. Each home trusts only that
  CA for federation: Synapse through `federation_custom_ca_list` (which
  replaces the system store for federation), Tuwunel by having the CA mounted
  over the image's system bundle and named in `SSL_CERT_FILE`. As a control,
  swapping in an unrelated CA made federation fail on both (Synapse logged
  `certificate verify failed` for the well-known; Tuwunel reported the other
  home in `failures`), and restoring the harness CA fixed it.
- **Two-home allowlist.** Each home federates only with the other
  (`federation_domain_whitelist` on Synapse,
  `allowed_remote_server_names_experimental` on Tuwunel).
- **Separate databases.** Each Synapse has its own PostgreSQL on an internal
  network the other home cannot reach.
- **Accounts.** Open registration is off. The harness creates accounts with
  the shared-secret admin API (`/_synapse/admin/v1/register`, HMAC-SHA1),
  which both implementations support; the secret is
  `.state/home-x/registration_shared_secret`. This is the same path the
  identity bridge's provisioning uses (design §2.3). The password given
  there can only re-authenticate; it cannot sign in (next section).
- **Mission constraints the server enforces.** URL previews off, presence
  off, no public room directory over federation, no trusted key notary
  (each home fetches the other's keys directly); on Synapse also profile
  lookups limited to users who share a room, and metrics and stats reporting
  off.
- **Not enforceable on the server: key backup.** A stock homeserver cannot
  switch off server-side key backup (`/room_keys/*`); the proof shows that
  creating a backup version succeeds. Refusing key backup is therefore the
  client's job. The servers are not patched.
- **Harness-only settings**, marked `HARNESS ONLY` in the configs and not to
  be copied anywhere real: private address ranges allowed for outbound
  federation (the Compose network is private); federation retry backoff of
  seconds instead of minutes so the reconnect proof is quick; Tuwunel's
  `dual_protocol`, so its listeners also accept plain HTTP for the host-side
  scripts (Tuwunel cannot serve TLS on one port and plain HTTP on another).

## Sign-in: the identity bridge's settings

People sign in with a short-lived JSON Web Token that the identity bridge
mints (Matrix login type `org.matrix.login.jwt`), and passwords cannot sign
in. These are the settings the design (Mission 21 S4b, §2.2) recommends; the
proof below shows what they do on the real servers.

**Algorithm: EdDSA (Ed25519)** (RFC 8032 / RFC 8037). The home holds only the
public key, so a copy of the homeserver's configuration or disk cannot mint
logins. Both servers accept EdDSA (Synapse through `authlib` 1.9.1 in the
pinned image; Tuwunel 2.1.0 with `format = "EDDSA"`, `algorithm = "EdDSA"`),
and `node:crypto` signs it with no dependency (`crypto.sign(null, ...)`).

**Keys.** `gen-secrets.sh` makes a new Ed25519 key pair per home at every
bring-up. The private key goes to `.state/login-jwt/home-x.key`, which no
container mounts. The public key goes to `.state/home-x/login-jwt.pub.pem`
and into the home's generated settings file.

**Claims.** `sub` = the localpart, `iss` = `matrix-local/home-x`, `aud` =
the home's server name, `iat`, `exp` = `iat` + 60 s, `jti` random. Each home
checks its own issuer and audience, so a token for home A is refused on home
B even before its signature is.

| Setting | Synapse (`config/home-x.yaml` and the generated `/secrets/login-jwt.yaml`) | Tuwunel (`config/home-b-tuwunel.toml` and the generated `/secrets/login-jwt.toml`) |
|---|---|---|
| JWT login | `jwt_config: {enabled: true, algorithm: ES256, secret: <PEM public key>, issuer: matrix-local/home-x, audiences: [home-x.test], subject_claim: sub}` | `[global.jwt] enable = true, format = "ECDSA", algorithm = "ES256", key = <PEM public key>, issuer = [...], audience = [...]` |
| Unknown subject | **Always creates the account.** Synapse 1.167 hard-codes this for JWT login; no setting stops it, and `enable_registration: false` does not apply | `register_user = false`: refused |
| Token without `exp` | Accepted; Synapse cannot require `exp` | `require_exp = true`: refused |
| Passwords | `password_config: {enabled: only_for_reauth}`: no password login; a password set at registration works only for user-interactive auth; nobody can set or change one | `[global.authentication.login] with_password = false`: no password login |
| Access tokens | `refreshable_access_token_lifetime: 15m` (refresh token when the client asks) | defaults |
| Registration | `enable_registration: false` (unchanged) | `enable = false` (unchanged) |
| HARNESS ONLY | `rc_login` raised: the proof signs in dozens of times from one address in seconds | none |

Synapse reads `jwt_config` from a second `--config-path` file because the
public key changes at every bring-up and `jwt_config` is a single mapping;
Tuwunel loads its key file with a second `--config` (`compose.yml`).

`./login-token.sh home-a <localpart> [ttl]` prints a token (default 60 s);
`login-token.mjs` exports the same minting for scripts. It stands in for the
backend, whose own minting is a later package.

## What the proof checks

`proof.sh` prints `PASS` or `FAIL` with evidence for each assertion and exits
non-zero if any failed. Each run uses new users and rooms under a random tag,
so it can run repeatedly against the same stack.

1. Each federation listener presents a certificate for its name from the
   harness CA, and that certificate is not trusted by the system CA store.
2. Open registration is refused on both homes; one user is created on each
   through the shared-secret API.
3. A creates a room and invites B. B sees the invite over federation, is
   `invite` and not `join` before accepting, and cannot send before
   accepting. Nothing B tried to send reaches A. B accepts, and A sees `join`.
4. A and B each send an `m.room.message` (plain, unencrypted). The other
   receives it through `/sync`, and both timelines are in send order.
5. Unknown key algorithms: B's device uploads device keys whose
   `algorithms` list holds only custom names (`x.olm-mlkem768.v3`,
   `x.megolm.v1.aes-sha2.olm-mlkem768`), two signed one-time keys of the
   unknown algorithm `x.mlkem768` (1,184-byte dummy values), and one
   `x.mlkem768` fallback key. Checks: the server counts them
   (`one_time_key_counts`, and `/sync`'s `device_one_time_keys_count`); it
   lists the fallback key in `device_unused_fallback_key_types`; A's
   `/keys/query` over federation returns the device byte for byte with a
   valid signature; A's `/keys/claim` over federation returns each one-time
   key once, byte for byte, and then the fallback key (`"fallback": true`);
   afterwards the count is zero and the fallback key is no longer listed as
   unused.
6. Home B is stopped and A sends three messages. B restarts, receives them,
   and `/sync` and `/messages` both show all five messages in send order.
7. A third server name, `home-c.test`, on neither allowlist: an invite to
   `@carol:home-c.test` and a join through `home-c.test` are both refused
   by each home's allowlist. A refused join reaches the client as a 502
   (Synapse) or as "room is banned" (Tuwunel), which by itself cannot tell
   "refused" from "unreachable", so the proof also finds the home's own log
   line for the allowlist refusal.
8. Each home's public room directory is refused over federation; URL
   previews are refused on both homes; presence set on A never reaches B.
9. **Where content is stored.** For each Synapse home, the proof queries
   PostgreSQL (`events` joined to `event_json`, whose `json` column holds the
   whole event including `content`) and prints every message in the room.
   It asserts that the plaintext test messages are found there. This is the
   hook later packages use to assert that the homeservers store only
   ciphertext: the same query will then have to find no plaintext. Tuwunel's
   RocksDB store has no comparable query hook, so with the Tuwunel profile
   this check covers home A only and prints `SKIP` for B.
10. **Sign-in** (`signin.mjs`), on each Synapse home in full:
    - *Settings.* `/login` offers JWT and not password login; shared-secret
      registration still works and its device can be logged out; the
      registration password cannot sign in.
    - *JWT login end to end.* A minted token returns an access token, a
      refresh token and a real device id; the device is in the user's own
      device list; `/keys/upload` succeeds on it and `/keys/query` serves
      the keys; the refresh token renews the access token for the same
      device; signing in again with the same `device_id` keeps the device
      and its keys. Contrast: an admin "login as user" token acts as the
      user but has no device, `/keys/upload` refuses it, and it is not in
      the device list.
    - *Token hygiene.* Refused: expired (beyond the skew), another
      audience, no audience, another issuer, no issuer, no subject, `nbf`
      or `iat` in the future, this home's claims signed with the other
      home's key, a token minted for the other home, claims changed after
      signing, `alg: none` (two forms), and HS256 keyed with the public key
      PEM (algorithm confusion, with and without its final newline).
      Recorded as `FINDING`s: 30 s past `exp` is accepted (120 s skew); a
      token with no `exp` is accepted; the same token signs in twice, as
      two devices (no `jti` tracking); a token for an unknown localpart
      creates the account; a token whose subject is a server admin signs
      in with admin API access.
    - *Cross-signing.* The first upload from the JWT device needs no extra
      step. Replacing the master key asks for `m.login.password` only. A
      fresh login token is not accepted as that stage. An admin "login as
      user" token gets the same prompt and cannot skip it. Admin
      `reset_password`, admin `PUT /v2/users {password}` and the user's own
      password change are all refused (403 "Password change disabled"), and
      the password the admin tried to set does not pass. The admin
      `_allow_cross_signing_replacement_without_uia` route answers 200 but
      changes nothing without the authentication service. The holder of the
      re-authentication password can replace the master key, from the
      user's device or from an admin "login as user" token. An account that
      JWT login created has no password, so after its first identity nothing
      can authorise a replacement.
    - *Logout.* Logging out deletes the device; "log out all devices"
      removes every JWT device; the admin "login as user" token survives it;
      admin `delete_devices` removes a JWT device and its token.
    - *Deactivation with erase* (the design's deletion step). The user's
      own sessions end; JWT login is refused (`M_USER_DEACTIVATED`); the
      localpart cannot be registered again. Recorded as `FINDING`s: an
      admin "login as user" token made before the deactivation survives it
      and still acts as the erased user; the admin API can reactivate the
      account (`PUT /v2/users {deactivated: false}`), after which JWT login
      works again, the old cross-signing identity is still published, and
      with the password cleared nothing can replace it.

    With the Tuwunel profile, home B gets: JWT and no password in `/login`;
    a JWT device that is listed and uploads keys; refusals of expired, no
    `exp`, wrong audience, wrong issuer, the other home's key, `alg: none`,
    HS256 confusion and an unknown localpart; the first cross-signing
    upload with no step; and the replacement. Tuwunel offers
    `[["m.login.password"], ["org.matrix.login.jwt"]]` for it and **accepts
    a freshly minted login token**, which the proof prints as a `FINDING`.
    Logout, the admin routes and deactivation print `SKIP`: the bridge runs
    its homes on Synapse.

    The `FINDING` lines are repeated at the end of the run. They are
    behaviour the identity bridge must live with, not failures.

### Upstream behaviour the proof records rather than hides

- Synapse 1.167 sometimes adds `failures: {"home-b.test": {"status": 503,
  "message": "'devices'"}}` to a `/keys/query` that otherwise succeeds. This
  happens when the device-list resync that B's key upload triggered finishes
  while the query is running: the resync returns the cached device map, the
  query handler reads a `devices` key that map does not have, and the
  resulting `KeyError` is recorded as a failure. The handler then asks B
  directly, so the device it returns is complete and correct. This is a
  Synapse bug and has nothing to do with the custom algorithms. The proof
  prints a `NOTE` when it happens.
- Tuwunel answers a send from a user who has not accepted an invite with a
  500 ("no forward extremities") rather than a 403. The send is still refused,
  and the proof checks that nothing reached the other home.
- Tuwunel reports the other home's refusal of its public directory as a 502
  to its client. The proof confirms the 403 from the refusing Synapse's log.
- On a freshly created database, Synapse 1.167 builds the unique index on
  `profiles.full_user_id` in a background update. Until that finishes,
  reactivating an account through the admin API fails with a 500
  (`there is no unique or exclusion constraint matching the ON CONFLICT
  specification`, from the profile upsert: `profiles` is missing from the
  tables Synapse emulates upserts for while their unique index is still
  being built). The proof waits for that background
  update (`profiles_full_user_id_key_idx`) before that step, and prints a `NOTE` if it had to.

## What the holder of the login signing key can and cannot do

Only what the proof shows, on Synapse 1.167 with the settings above.

It **can**:

- sign in as any local account, as a new device, for as long as it likes:
  every token is a new device (replays included), and a token minted
  without `exp` never expires;
- sign in as a server admin account and so use the admin API;
- create an account for any localpart nobody has yet;
- sign in again as an account the admin API reactivated after erasure.

It **cannot**, on its own:

- replace anyone's cross-signing identity: Synapse does not accept a login
  token as an interactive-auth stage, and the only stage offered is the
  re-authentication password;
- obtain that password: no admin route and no user route can set or change
  a password under `only_for_reauth`;
- give its devices the user's trust: they are new devices nobody's
  identity signs, and they are visible in the user's device list.

Because the key reaches any admin account on the home, the admin API is
within its reach too, and the proof shows what that adds: an admin "login as
user" token acts as the user without a device, outlives the user's "log out
all" **and** deactivation with erase, and can create rooms and set the
profile as an erased user; the admin API can reactivate an erased account.
The allow-replacement route does nothing without the authentication service.
Identity replacement needs the re-authentication password; whoever holds it
(the backend, under reset option R1) can replace an identity with any of the
user's tokens. Replacement is then loud to contacts (design §3.1), not
impossible. Direct database access is not covered here.

On **Tuwunel 2.1.0** the login signing key alone replaces identities: a
fresh login token passes the interactive-auth stage. Any home the bridge
runs is therefore Synapse (decision D-S4-TUWUNEL).

## What this does not prove

- No encryption: messages are plaintext on purpose, and the key-algorithm
  checks prove only that the servers store and serve unknown algorithms. They
  do not exercise the handshake.
- Nothing about production hardening, performance, or backups. Logs are not
  kept, there is no monitoring, and the CA and keys are thrown away.
- Inbound refusal of a non-allowlisted origin is configured but not
  exercised, because no third homeserver runs. The proof covers outbound
  refusal only.
- It does not show that the servers hold only ciphertext. Item 9 is the
  hook for that check.

## For later packages

- Bring the stack up with `./up.sh`. Create accounts with
  `./add-user.sh home-a <localpart>`, which prints `user_id`,
  `access_token`, `device_id` and `password` (re-authentication only), then
  use the ordinary client-server API on the ports above to create rooms,
  invite and send. For a new device, sign in with
  `./login-token.sh home-a <localpart>` and `POST /_matrix/client/v3/login`
  `{"type": "org.matrix.login.jwt", "token": ...}`; `signin.mjs` has
  examples of every sign-in, cross-signing, logout and admin call.
  `proof.mjs` has working examples of every call (sync loops,
  `/keys/upload`, `/keys/query`, `/keys/claim`, stopping and restarting a
  home).
- To assert that homes store only ciphertext, run the `events`/`event_json`
  query from `proof.mjs` (`psql()` there) through
  `docker compose exec -T db-a psql -U synapse -d synapse`, and require that
  no plaintext marker appears.
- Keep names neutral: server names, room names, aliases and tokens here never
  carry a product name. Do not add one.

## Staging blueprint (not applied)

This is a checklist only. Nothing in this directory deploys anything, and no
staging configuration exists here to apply by accident. A real two-home
staging deployment needs the owner's explicit authorization first (mission
decision D-DEPLOY). Nothing has been signed up for, purchased or deployed.

- [ ] Two DNS names under domains the owner controls, one per home, chosen
      after the product-name decision (no permanent names before it).
- [ ] Real certificates from a public CA for each name, renewed
      automatically. Federation then uses the system trust store instead of
      `federation_custom_ca_list`.
- [ ] A reverse proxy on 443 per home that serves `/_matrix/*`,
      `/.well-known/matrix/server` and `/.well-known/matrix/client`, does not
      expose `/_synapse/admin` publicly, and sets `x_forwarded`.
- [ ] Managed or self-run PostgreSQL per home with C collation, a separate
      credential per home, no public listener, and encryption at rest.
- [ ] Backups: scheduled PostgreSQL dumps or snapshots, plus the media store
      and signing key, with a tested restore. The signing key must survive,
      or the home's identity changes.
- [ ] A federation allowlist naming the two homes only, matching this
      harness, with open federation left for a later decision (D-ORG-POLICY).
- [ ] Remove every `HARNESS ONLY` setting: private-range allowance, short
      retry backoff, and `dual_protocol`.
- [ ] Registration closed. Accounts are created only by the identity bridge
      (S4) through the shared-secret API or an authentication service. The
      shared secret is held in a secret store, not a file in the repository.
- [ ] Synapse, not Tuwunel, for every home the bridge signs people in to
      (Tuwunel accepts a login token as the identity-replacement stage).
- [ ] `jwt_config` as here: `algorithm: ES256`, `secret` = the bridge's
      public key only, `issuer` = the install's issuer, `audiences` = the
      server name, `subject_claim: sub`. The private key lives only in the
      backend's secret store; rotating it is a config change and a restart.
- [ ] `password_config: {enabled: only_for_reauth}`, so no admin route can set
      a password and the re-authentication password stays the only way to
      replace an identity.
- [ ] `refreshable_access_token_lifetime: 15m`; `session_lifetime` unset.
- [ ] `rc_login` left at Synapse's defaults (remove the harness's raised
      limits) or tuned from real sign-in rates.
- [ ] The bridge always sets `exp` (Synapse cannot require it) and never
      mints for an admin account's localpart. Synapse cannot stop the key
      from reaching an admin account, so the login key is guarded like the
      admin token. Admin "login as user" is never used for a
      person, and account deletion does not rely on erase to end one.
- [ ] No application-service registration covers the person namespace
      (application services skip interactive auth for cross-signing).
- [ ] `user_directory.search_all_users: false` (the default) stated
      explicitly.
- [ ] URL previews, presence and the federated public directory off, as
      here. Clients refuse key backup.
- [ ] Monitoring: health endpoint checks, federation send failures and
      backoff, disk use, PostgreSQL health, and certificate expiry.
- [ ] Report and moderation access: a named human admin account per home
      with access to reports (`/_synapse/admin/v1/event_reports` on
      Synapse), a documented process for forwarding reports to the sender's
      home, and homeserver ACLs and blocks (S8).
- [ ] Log retention and redaction that keep message content and tokens out of
      logs.
- [ ] Resource limits and upgrades: pinned image digests, upgraded
      deliberately with a rollback image kept.
