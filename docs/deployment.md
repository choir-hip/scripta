# Manual and production deployment

Use this path when connecting Scripta to your own Postgres, GoTrue auth server,
and S3-compatible storage instead of the infrastructure bundled with Docker
Compose. Scripta needs only those three: Postgres for its data, GoTrue (the auth
server) for accounts and sessions, and a bucket for files.

## Prerequisites

- Node.js 22 or newer
- npm and Git
- A Postgres 17 database Scripta can reach directly
- A GoTrue auth server (v2.189.0 is the pinned, tested version; as of
  2026-10-27, so re-read `docker-compose.yml` before relying on it) using the
  same database
- A Cloudflare R2, MinIO, or other S3-compatible bucket
- At least one supported model-provider API key, or an accessible Ollama server
- A workstation for each account: a Linux host with KVM running the
  workstation VMs (`infra/workstation/README.md`, `WORKSTATION_POOL` or
  `WORKSTATION_USER_IDS` in `backend/.env`). Every conversation runs in one,
  so without workstations no one can chat ([Chat](chat.md))
- Optional: a CourtListener API token for case-law tools
- LibreOffice when DOC/DOCX-to-PDF conversion is required

## Database setup

GoTrue creates its own `auth` schema, including `auth.users`, the first time it
starts; Scripta's schema references it. On a database of your own, first run
`docker/db-init/roles.sql` as a superuser: it creates GoTrue's
`gotrue` role and `auth` schema, plus the `anon`, `authenticated`
and `service_role` roles that `schema.sql` grants to (Scripta never uses them;
they exist so its grants and row-level security apply unchanged). Point GoTrue
at the database as `gotrue` and start it once.

Every Scripta database records the migrations it has applied in
`public.schema_migrations`, one row per file in `backend/migrations/`.
`backend/scripts/migrate.sh` reads that table and applies only the files it
does not list, in filename order, adding a row after each one succeeds. The
script needs bash and `psql`, and a `DATABASE_URL` for a role that owns the
`public` schema (on Supabase, the `postgres` direct or session-pooler
connection string, not the transaction pooler).

### Fresh install

Run `backend/schema.sql` once, with `psql`. It contains the complete current
database shape and records every migration it already includes, so there is
nothing to apply afterwards.

### Upgrading an existing deployment

Do not run the complete schema over production data. Back up the database,
then check and apply what is pending:

```bash
export DATABASE_URL='postgresql://postgres:<password>@<host>:5432/postgres'
backend/scripts/migrate.sh status   # lists pending files; exits 2 if any
backend/scripts/migrate.sh up
```

`up` stops at the first migration that fails; that file and everything after
it stay pending, so fix the cause and run `up` again. Each file runs in a
transaction with its ledger row, so a failed one leaves nothing behind. The
exceptions are files that manage their own transaction, use `create index
concurrently`, or carry a `-- migrate:no-transaction` line (`up` prints "(no
transaction)" for them): a failure there can leave part of the file applied,
so restore the backup, or finish that file by hand and record it with `mark`
(below).

A wrapped file holds its table locks until it commits. On a busy database,
set a lock timeout so a migration that cannot get its locks fails and rolls
back instead of queueing application queries behind it, then retry:

```bash
PGOPTIONS='-c lock_timeout=10s' backend/scripts/migrate.sh up
```

The runner holds a PostgreSQL advisory lock while it writes, so a second run
against the same database (Compose's `db-init` and an operator, or two deploy
jobs) waits for the first, then skips what it applied. A waiting run names the
session holding the lock (its sessions show as `migrate.sh` in
`pg_stat_activity`) and gives up after `MIGRATE_LOCK_WAIT` seconds (default
900). The lock needs a session connection, which is why the transaction pooler
will not do; the runner refuses a URL on its port, 6543.

`status` and `up` also warn about two kinds of mismatch. A file that "has
changed since it was applied" was edited after you ran it. A file "recorded as
applied but not in backend/migrations" was usually renamed after you ran it,
so its new name now shows as pending: if it is the same migration, record the
new name with `mark` instead of running it a second time.

To apply a migration some other way, record it afterwards so the runner skips
it:

```bash
backend/scripts/migrate.sh mark <file>.sql
```

or `insert into public.schema_migrations (filename) values ('<file>.sql');`.
To see what a database has run:

```sql
select filename, applied_at, checksum is not null as run_by_migrate_sh
from public.schema_migrations
order by filename;
```

### Adopting the ledger on an older deployment

Deployments upgraded before `20261010_06_schema_migrations.sql` have no
ledger yet, and the runner refuses to guess what they contain. Run `baseline`
once with the last migration you applied, taken from your deployment records,
then apply the rest:

```bash
backend/scripts/migrate.sh baseline <last applied file>.sql
backend/scripts/migrate.sh up
```

`baseline` creates the ledger table if needed and records that file and every
file that sorts before it as applied, without running them. Choose the file
carefully: a migration recorded but never applied is skipped from then on.
Migrations are written for an expected starting schema, so do not try to
reach the same result by replaying the whole directory: a successful fresh
install from `schema.sql` is not evidence that an older database has
completed every upgrade step. The repository's schema-drift CI checks that a
pinned historical baseline, upgraded with `migrate.sh`, converges with a
fresh install.

Docker Compose needs none of this: its `db-init` service runs
`migrate.sh up` on every start, and adopts a volume created before the ledger
on its first start (`docker/db-init/adopt-ledger.sh` replays the old
hard-coded list one last time under the old rules, then records it).

### After the organization-access upgrade: `tabular_review_legacy_shares`

`20260904_02_migrate_legacy_sharing.sql` converts the old roleless
`shared_with` arrays into real access grants. One shape has nowhere to go: a
tabular review that lives INSIDE a project now inherits access from that
project, so a share on the review alone cannot be reproduced without handing
the recipient the whole matter. That migration dropped
`tabular_reviews.shared_with` without recording those recipients.

`20260917_01_organization_access_followup.sql` creates
`public.tabular_review_legacy_shares` as the place those `(review, project,
email)` triples belong, and backfills it only if the `shared_with` column
still exists when it runs. On a deployment that already applied
`20260904_02` the column is gone, so the table lands EMPTY: the recipients
are recoverable only from a pre-upgrade backup. To recover them, restore the
old `shared_with` values into a scratch column named `shared_with` on
`tabular_reviews`, re-run `20260917_01` (it is safe to re-run), then drop the
scratch column. Fresh installs create the table empty and nothing writes it
at runtime. The table carries no foreign keys, so the record survives the
review or project being deleted. It is `service_role`-only; read it with the
service key:

```sql
select l.email, l.project_id, l.tabular_review_id, l.archived_at
from public.tabular_review_legacy_shares l
order by l.archived_at desc;
```

Each row is a person who could see that review before the upgrade and cannot
now. For each one, decide deliberately: grant them access to the project (or
add them to the organization) if they should still have it, and otherwise do
nothing. The table is a record, not a queue — nothing reads it, and rows may
be deleted once every recipient has been dealt with.

Apply the workflow catalog migration before deploying the matching backend
release, then run the dedicated ingestion job from the built backend artifact:

```bash
cd backend
npm run sync:workflows
```

The job resolves `MIKE_WORKFLOWS_REF`, downloads and validates the raw
`Open-Legal-Products/mike-workflows` archive, uploads reference assets to the
configured S3-compatible storage, and transactionally replaces the active
`mike_workflows` catalog. Temporary archive and JSON files are deleted when the
job exits. Run this as a release job before directing traffic to the new
backend; backend startup itself only reads the database. Docker Compose runs
this sequence automatically for local/self-hosted deployments.

## Environment

Copy the maintained examples:

```bash
cp backend/.env.example backend/.env
cp frontend/.env.local.example frontend/.env.local
```

Edit both files with the credentials and URLs for your deployment. At runtime,
the frontend server needs only `API_BASE_URL`; browsers call the same-origin
`/api` gateway and receive no auth URL, key, or session token. The variable
is not needed while building the frontend.

Use:

- `NODE_ENV=production` so startup enforces HTTPS and secure-cookie invariants
  (the backend Docker image sets this by default; see
  [Running the backend image](#running-the-backend-image));
- GoTrue's base URL, as the backend reaches it, for backend `AUTH_URL`;
- a `service_role` JWT signed with GoTrue's JWT secret for backend
  `AUTH_SERVICE_KEY`;
- GoTrue's browser-reachable base URL for backend `AUTH_PUBLIC_URL`, when it
  differs from `AUTH_URL` (OAuth sign-in sends the browser there);
- a direct Postgres connection string for backend `DATABASE_URL` (see below);
  and
- the internal Scripta backend origin for frontend `API_BASE_URL`.

Scripta queries Postgres over `DATABASE_URL` and nothing else; it does not use
PostgREST or any other data API. Chat runs on Pi Durable, which keeps every
conversation's model transcript, and any turn in flight, in its own schema of the same database (`pi_durable`, or
`PI_DURABLE_SCHEMA`). The backend creates the schema on first use. It needs a
direct, session-mode connection, not a transaction pooler, because it holds an
advisory lock on the schema for as long as it runs. Run one backend process per
database. A second one cannot take the lock, and its chat turns fail. A turn
interrupted by a restart or deploy resumes when the backend starts again (except
in a Word chat stored only on the device, which is stopped).

Set backend `API_PUBLIC_URL` to the browser-reachable frontend gateway, including
its `/api` prefix (for example, `https://app.example.com/api`). OAuth providers,
including MCP connectors, must return through that public gateway; never use an
internal container hostname such as `http://backend:3001` for callbacks.

Never expose auth session tokens, the service-role key, model-provider
keys, or storage secrets in frontend JavaScript.

Production web auth cookies are `Secure`, `HttpOnly`, `SameSite=Lax`, path `/`,
and use the `__Host-` prefix. Word task-pane cookies additionally use
`SameSite=None` and `Partitioned` so an HTTPS pane embedded in Word on the web
can authenticate without exposing tokens to JavaScript. The add-in serves and
proxies `/api` from one origin; the backend still validates the original
`Origin` header. Terminate TLS at both public origins, and set `FRONTEND_URL`
plus `WORD_ADDIN_URL` to their exact values.

When `WORD_ADDIN_URL` is configured, also set a dedicated, high-entropy
`AUTH_HANDOFF_ENCRYPTION_SECRET`. Google OAuth transfers from its Office dialog
to the task pane using a request-bound, encrypted, single-use database ticket
that expires after two minutes. Apply
`20260825_01_auth_handoff_tickets.sql` before enabling this flow.

The first deployment intentionally signs out sessions created by older builds:
the web app deletes legacy auth local/session-storage entries and the Word
add-in deletes legacy OfficeRuntime access/refresh tokens. Users authenticate
once to establish the new cookie; tokens are not copied through JavaScript.

### Chat identity bridge (off by default)

The chat identity bridge gives each person an account on this install's
Matrix homeserver and mints 60-second login tokens for it
([docs/matrix-identity.md](matrix-identity.md)). It stays off unless
`MATRIX_IDENTITY_ENABLED=true`.

Deleting a person's account here closes their chat account first: every
device is removed and the Matrix account is deactivated with erase. The
database refuses to delete the account while its chat account is open, so a
homeserver outage delays account deletion rather than skipping the chat
account; a deletion that still cannot close it after the job's retries
(about 7.8 hours) fails with an alert naming the job, and the operator must
requeue it within 30 days, before the queue deletes failed jobs. While chat
is switched off with chat accounts still open, their owners' deletions wait
(an error is logged hourly and at startup). See "Account deletion" in the
linked page for what erase does and does not do, and the SQL.

Identity reset (the default, `MATRIX_IDENTITY_RESET=allowed`) sends an email
notice before it authorises a reset, and no email sender for that notice is
wired in this repository yet, so every reset is refused for now. An enabled
bridge with reset allowed logs this once at startup.

The bridge is not ready for real users yet: besides the missing email
sender, account deletion does not purge chat media, the app's "log out
everywhere" does not remove chat devices, and there is no client. Removing
devices and resetting an identity need a fresh sign-in; with GoTrue's
defaults a stolen session can change the password and so sign in afresh.
`GOTRUE_SECURITY_UPDATE_PASSWORD_REQUIRE_CURRENT_PASSWORD=true` closes that
for password and OAuth sessions, but the app's password form does not send
the current password yet, so it is not set in `docker-compose.yml`. See
"Fresh sign-in" in the linked page.

When it is switched on, the backend refuses to start unless all of these are
set:

- `MATRIX_SERVER_NAME`;
- `MATRIX_HOMESERVER_URL`, the internal address. In production it must be
  https or a loopback address, unless
  `MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL=true` vouches for a private
  network: the link carries the admin token and the re-authentication
  password;
- `MATRIX_HOMESERVER_PUBLIC_URL`, the browser's address, over https;
- `MATRIX_REGISTRATION_SHARED_SECRET`;
- `MATRIX_ADMIN_ACCESS_TOKEN`;
- `MATRIX_LOGIN_JWT_PRIVATE_KEY`, an EdDSA (Ed25519) PKCS#8 PEM;
- `MATRIX_LOGIN_JWT_ISSUER`;
- `MATRIX_REAUTH_ENCRYPTION_SECRET`, unless `MATRIX_IDENTITY_RESET=off`. It
  must be random (`openssl rand -hex 32`); only its length is checked.

Optional settings:

- `MATRIX_IDENTITY_RESET`: `allowed` (the default) stores each account's
  re-authentication password encrypted; `off` stores none. Switching to `off`
  does not delete passwords already stored; the linked page has the SQL that
  purges them;
- `MATRIX_HOMESERVER_ALLOW_INSECURE_INTERNAL`: `true` allows a plain-http,
  non-loopback `MATRIX_HOMESERVER_URL` in production;
- `MATRIX_HOMESERVER_TIMEOUT_MS`: the deadline for each homeserver request,
  10,000 by default;
- `MATRIX_CREDENTIAL_CHANGE_COOLDOWN_HOURS`: how long after a password or
  sign-in-method change removing chat devices and identity reset are
  refused, 24 hours by default (1 to 720). It reads GoTrue's audit log, so
  `GOTRUE_AUDIT_LOG_DISABLE_POSTGRES` must stay unset;
- `RATE_LIMIT_MATRIX_SESSION_MAX`: sessions per account per minute, 10 by
  default.

Keep the database's and the homeserver's clocks in sync: crash recovery
compares their timestamps with 5 seconds of tolerance and refuses the account
when they disagree by more.

Apply `20261211_01_matrix_accounts.sql` and
`20261211_02_matrix_account_lifecycle.sql` first.

Two deployment requirements come with it:

- **Do not expose the homeserver's admin API (`/_synapse/admin`) where
  clients connect.** Synapse's token login signs in as any local account, a
  server admin included, and creates any account that does not exist yet. The
  login signing key therefore reaches the admin API unless that API is only
  on an internal address.
- **Store the login signing key with the same care as the admin token.**

Run Synapse, not Tuwunel, with `password_config: {enabled: only_for_reauth}`
and `jwt_config` holding the public key. The page linked above has the full
list.

### Object-storage CORS for direct uploads

Scripta's upload-session API gives an authenticated browser a short-lived signed
`PUT` URL for one specific staging object. The bucket must therefore allow
browser `PUT` requests from each deployed frontend origin. Configure the
equivalent of this CORS policy in Cloudflare R2, MinIO, RustFS, or the selected
S3-compatible provider:

```json
[
  {
    "AllowedOrigins": ["https://your-mike.example"],
    "AllowedMethods": ["PUT", "HEAD"],
    "AllowedHeaders": ["Content-Type", "x-amz-*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

List exact trusted origins; do not use `*` for a production deployment. The
signed URL authorizes only its generated object key and expires independently
of the CORS cache. The backend still verifies the uploaded byte count and
copies accepted bytes to a non-signed, sealed key before queuing processing.
Each file is verified and queued as soon as its individual `PUT` completes;
the remaining files in the same session may continue uploading while the
worker creates documents or document versions from earlier files. Success and
definite transfer failure are both reported through the file's idempotent
completion endpoint. The client retries that control request and then polls the
session, whose status is derived from its file rows; there is no separate
session-wide completion request.

Upload sessions accept at most 50 supported files, 100 MB per file, and 2 GB
in total. Users may run multiple independent upload sessions concurrently. Sessions
have no hourly cap of their own, because every save in the editor is one;
creating them counts against the upload-session request limit instead.
Upload-session mutation and polling limits can be overridden with the
`RATE_LIMIT_UPLOAD_SESSION_*` environment variables documented in
`backend/.env.example`; missing or invalid values use the documented defaults.
Sessions that update the same mutable document version remain mutually
exclusive. Sessions
expire after 30 minutes, extended by a further 30 minutes each time a file
completes so a slow batch is not destroyed mid-upload, up to four hours from
creation; individual signed URLs expire after 15 minutes and can
be refreshed while the session is pending. These limits are enforced atomically
in PostgreSQL, not only in the browser. The limits above are as of 2026-10-27;
re-read `backend/src/modules/uploads/uploads.manifest.ts` and
`backend/.env.example` before relying on them.

The Express process also runs a durable upload-processing pool. By default,
each backend replica claims up to 8 jobs concurrently while PostgreSQL limits
each user to two active jobs across all replicas. Override these defaults with
`UPLOAD_PROCESSING_CONCURRENCY` (capped at 64) and
`UPLOAD_PROCESSING_MAX_RUNNING_PER_USER`; every claim loop polls the database,
so raising the pool raises idle query load in proportion. Workers claim jobs
with database leases, retry a failed file up to three times, and clean expired,
cancelled, and terminally failed temporary objects. A single document
conversion is killed after `UPLOAD_CONVERT_TIMEOUT_MS` (default 120000, clamped
to 10000-600000) and a worker stops renewing its lease after
`UPLOAD_JOB_WALL_CLOCK_MS` (default 900000, clamped to 60000-3600000) so a
wedged job is recovered by another worker instead of holding its slot. Terminal session metadata is retained
for seven days so clients can inspect outcomes, then deleted in bounded cleanup
batches.
Deployments must therefore run `backend/src/index.ts`
(the normal `npm start` entry point), rather than importing the Express app
without starting its worker.

Model-provider keys and the CourtListener token can be configured globally in
`backend/.env` or per user under **Settings > API Keys**. A personal key takes
precedence over the matching globally configured key; removing the personal
key restores the global key as the fallback.

### Error tracking

Error reports are sent to the Scripta project's own Sentry by default, so the
maintainers can fix failures encountered by forks and self-hosted installs.
Before network transmission, every runtime rebuilds reports from an explicit
allowlist: code locations and line numbers, controlled operation labels,
HTTP method/status and normalized routes, validated correlation IDs, release,
and environment. Client document filenames, document text, raw error and
console messages, request URLs/queries/headers/bodies, user identities, and
breadcrumbs are excluded. Automatic sessions, replay, attachments, traces,
and other non-error payloads are blocked. The same boundary applies to
community and official installations. See the [observability guide](observability.md)
for the exact policy, source-map behavior, and limitations.
To opt out, set `SENTRY_DISABLED=true`
(`NEXT_PUBLIC_SENTRY_DISABLED=true` / `REACT_APP_SENTRY_DISABLED=true` for the
browser and add-in builds); to use your own Sentry instead, set the matching
`*_SENTRY_DSN`.

For the compose stack that is `SENTRY_DISABLED=true` in the root `.env`
(the backend reads it through `env_file`; the frontend build and the Next
server receive it from compose). To report to your own Sentry instead, set
`SENTRY_DSN` (backend) and `FRONTEND_SENTRY_DSN` (web app). What is reported,
what is scrubbed, and how to verify are in [observability.md](observability.md).

### Public pages (off by default)

`PUBLIC_SITE_ENABLED=true` (frontend, read at request time) replaces the
site root's `307` into the app with a landing page for visitors without a
session. The Privacy Policy, Terms of Use, contact and account deletion pages
(`/privacy`, `/terms`, `/contact`, `/delete-account`) answer either way and
name the operator from `PUBLIC_SITE_OPERATOR_NAME`,
`PUBLIC_SITE_CONTACT_EMAIL`, `PUBLIC_SITE_JURISDICTION` and
`PUBLIC_SITE_POSTAL_ADDRESS` (and `PUBLIC_SITE_RETENTION` on the deletion
page, `PUBLIC_SITE_URL` for their canonical address; Compose also passes
`GOTRUE_DISABLE_SIGNUP` so they describe sign-up truthfully); the legal
pages show a draft line until
`PUBLIC_SITE_LEGAL_DRAFT=false`. A password or proxy rule in front of the
site still applies. See [public-pages.md](public-pages.md), including what to
settle before turning it on (sign-up, error reports, the legal review).

### Chat client (off by default)

`CHAT_CLIENT_ENABLED` (frontend, read at request time; Compose passes it,
default `false`) is the web app's half of the chat's switch; the backend's
`MATRIX_IDENTITY_ENABLED` is the other. Nothing reads it yet: no chat page
exists, and the web app loads no chat code with it on or off. The image does
carry the browser crypto module, checked against its manifest when the image
is built. See [chat-client.md](chat-client.md).

## Authentication email

GoTrue sends signup, email-change, and password-recovery messages. Configure
production SMTP through its `GOTRUE_SMTP_*` variables; Scripta does not require a Resend API key for these
messages.

Set GoTrue's Site URL (`GOTRUE_SITE_URL`) to the deployed frontend origin and
add that origin's `/auth/callback` URL to its redirect allow list
(`GOTRUE_URI_ALLOW_LIST`). For example:

```text
https://your-mike.example/auth/callback
```

Enable email confirmation for production signups. Keep secure email change
enabled so GoTrue requires confirmation from both the current and proposed
addresses. Set the minimum password length to 10; this applies when passwords
are created or changed and does not invalidate existing shorter passwords. The
same callback handles signup confirmation, confirmed email
changes, and password-recovery links before sending the user to the appropriate
Scripta page.

Review GoTrue's email templates after changing the public Site URL, and
test every link against the deployed frontend before inviting users. Existing
deployments must also apply the latest migration so confirmed email changes are
mirrored into `user_profiles`.

## Google authentication

Create a **Web application** OAuth client in Google Auth Platform. Its
authorized redirect URI is GoTrue's callback, not Scripta's frontend callback:
`AUTH_PUBLIC_URL` + `/callback`, for example

```text
https://auth.example.com/callback
```

Enable Google in GoTrue (`GOTRUE_EXTERNAL_GOOGLE_*`) with the client ID and secret, and allow both
deployed Scripta clients as redirect targets:

```text
https://your-mike.example/auth/callback
https://your-word-addin.example/oauth-dialog.html
```

The Word add-in completes authentication in an Office Dialog. The dialog gives
the task pane only an opaque, short-lived, single-use handoff ticket. The task
pane redeems it through the same-origin add-in proxy, and the backend writes its
HttpOnly cookie. No access or refresh token enters add-in JavaScript or
OfficeRuntime storage. The add-in also does not retain Google's provider access
token or request Google Drive or Gmail access.

## Enterprise SSO (SAML)

Self-hosted Scripta can use SAML providers registered in GoTrue,
including Okta, Microsoft Entra ID, and Google Workspace SAML. The login page
offers an SSO entry point; the backend permits the flow only when SSO is
enabled. The existing email/password and Google methods remain available; this
feature does not enforce SSO-only access.

### Configure GoTrue

For the Compose GoTrue service, uncomment the SAML environment entries in
`docker-compose.yml`. Set `GOTRUE_SAML_ENABLED=true`, provide
`GOTRUE_SAML_PRIVATE_KEY`, and set `GOTRUE_SAML_EXTERNAL_URL` to GoTrue's public
base URL (the Compose file uses `AUTH_PUBLIC_URL`), for example
`https://auth.example.com`. GoTrue appends `/sso/saml/acs` and
`/sso/saml/metadata` to this base. Configure these values in the root Compose `.env` or shell environment;
`backend/.env` is loaded by the backend service, not the Auth service.

The pinned GoTrue version expects a standard base64-encoded **PKCS#1 DER RSA
private key** (at least 2048 bits), not PEM or PKCS#8. With OpenSSL 3:

```bash
umask 077
openssl genrsa -traditional -out saml-private.pem 2048
openssl rsa -in saml-private.pem -traditional -outform DER -out saml-private.der
openssl base64 -A -in saml-private.der -out saml-private.base64
```

Put the base64 file's contents in `GOTRUE_SAML_PRIVATE_KEY` using your deployment
secret store. Keep the key stable across restarts and replicas; rotating it
requires updating the IdP's trust configuration. Keep all key files outside the
repository. Restart the Auth service after configuring SAML.

In GoTrue, set `GOTRUE_SITE_URL` to the deployed frontend origin and restrict
`GOTRUE_URI_ALLOW_LIST` to the frontend's `/auth/callback` URL (plus existing
required callbacks). Replace the permissive local Compose allowlist for a
public deployment.

### Register an identity provider

Import the service provider metadata from:

```text
https://auth.example.com/sso/saml/metadata
```

Use its entity ID/audience and assertion consumer service (ACS) URL in your
IdP. The ACS is `https://auth.example.com/sso/saml/acs`, not Scripta's
frontend callback. Configure the IdP to supply an email attribute and assign
the intended users or groups to the application.

For example, create a SAML 2.0 application in Okta, set its Single sign-on URL
to the ACS and Audience URI to the metadata entity ID, and add an `email`
attribute containing the user's email. Obtain the IdP metadata URL. Entra ID
enterprise applications and Google Workspace custom SAML applications use the
same service provider metadata; export their IdP metadata XML if they do not
provide a publicly fetchable HTTPS metadata URL.

Register the provider through GoTrue's admin API from a trusted administrative
machine. Replace these placeholders; the bearer token must be an administrative
`service_role` JWT, never a browser credential:

```bash
curl --fail-with-body --request POST \
  'https://auth.example.com/admin/sso/providers' \
  --header 'Authorization: Bearer <SERVICE_ROLE_JWT>' \
  --header 'apikey: <SERVICE_ROLE_JWT>' \
  --header 'Content-Type: application/json' \
  --data '{
    "type": "saml",
    "metadata_url": "https://idp.example.com/app/metadata",
    "domains": ["example.com"],
    "attribute_mapping": {"keys": {"email": {"name": "email"}}}
  }'
```

Use `metadata_xml` instead of `metadata_url` when importing XML. Match the
attribute mapping to the IdP's actual attribute name. The `domains` field maps
an exact domain to this provider; add all domains your users will enter. List
providers with `GET /admin/sso/providers`; use
`PUT /admin/sso/providers/<provider-id>` to update an existing provider
instead of repeating creation. Keep admin access restricted.

### Enable Scripta and verify sign-in

Set these in `backend/.env` (or the backend service environment), then restart
the backend. No frontend rebuild is needed:

```dotenv
SSO_ENABLED=true
SSO_ALLOWED_DOMAINS=example.com
```

`SSO_ENABLED` defaults to false and enables only with `true` (case-insensitive).
The SSO screen asks for a company email and uses its normalized domain to find
the matching provider; the email itself is not sent to GoTrue during provider
discovery. `SSO_ALLOWED_DOMAINS` is an optional comma-separated list of exact
domains. Use DNS names, or punycode for international domains, without URLs or
wildcards. Invalid domain settings fail closed. Omitting the allowlist permits
any domain registered in GoTrue.
The allowlist controls Scripta's sign-in initiation, not account authorization or
direct access to GoTrue; enforce membership and access policy at the IdP and
Auth service.

Scripta calls GoTrue's `/sso` API using GoTrue's server-side client, which sends
`skip_http_redirect: true` and a PKCE challenge. After IdP authentication,
GoTrue redirects to Scripta's existing `/auth/callback`; the backend exchanges
the code using its HttpOnly verifier cookie and establishes the normal session.
Start sign-in from Scripta in the same browser; IdP-initiated flows are outside
this integration. The Word add-in's existing authentication remains unchanged.

Before inviting users, verify the metadata contains the public ACS URL, try
both an assigned and an unassigned IdP user, confirm return to onboarding or
the app, and confirm logout and an unapproved domain behave as expected. SAML
identities can be separate accounts from existing email/Google identities; do
not assume matching emails link accounts or transfer project access.

Cloudflare Access or IAP in front of Scripta is complementary perimeter access
control. It does not establish Scripta's session and is not a substitute
for this SAML integration. Ensure the IdP/browser can reach the required SAML
endpoints through any perimeter controls.

References: [auth-js signInWithSSO](https://supabase.com/docs/reference/javascript/auth-signinwithsso),
[GoTrue SSO API](https://github.com/supabase/auth/blob/v2.189.0/internal/api/sso.go),
[SAML configuration](https://github.com/supabase/auth/blob/v2.189.0/internal/conf/saml.go),
and [provider administration](https://github.com/supabase/auth/blob/v2.189.0/internal/api/ssoadmin.go).

## Install and run

Install dependencies:

```bash
npm install --prefix backend
npm install --prefix frontend
npm install --prefix word-addin
```

For development, start the packages in separate terminals:

```bash
npm run dev --prefix backend
```

```bash
npm run dev --prefix frontend
```

For production, build both packages and run their `start` scripts through your
process manager or deployment platform:

```bash
npm run build --prefix backend
npm run build --prefix frontend
```

If port 3001 (or `PORT`) is already taken, for example by the Docker Compose
backend, the backend reports the bind failure and exits instead of starting
without a listener.

### Running the backend image

The backend image sets `NODE_ENV=production`, so it refuses to start unless
`FRONTEND_URL` and `API_PUBLIC_URL` are set to `https` URLs (and
`WORD_ADDIN_URL`, when set, is too). That default is deliberate: an image
deployed without `NODE_ENV` must not quietly issue non-`Secure` cookies.
Docker Compose overrides it with `NODE_ENV=development` and local `http` URLs,
which is why `docker compose up` works without TLS.

The image contains no `.env` file. Pass the backend environment explicitly:

```bash
docker build -t mike-backend -f backend/Dockerfile .
docker run --rm -p 3001:3001 --env-file backend/.env \
  -e NODE_ENV=production \
  -e FRONTEND_URL=https://app.example.com \
  -e API_PUBLIC_URL=https://app.example.com/api \
  mike-backend
```

To try the image on your own machine over plain `http`, pass
`-e NODE_ENV=development` with `http://localhost` URLs instead. When required
settings are missing, the fatal startup message lists each variable and
repeats this choice.

The repository includes Dockerfiles for the backend, frontend, and Word add-in.
Build and run the production add-in host with its public URLs baked into the
static bundle and its private backend origin supplied only at runtime:

```bash
docker build -t mike-word-addin \
  --build-arg REACT_APP_WEB_APP_URL=https://app.example.com \
  --build-arg WORD_ADDIN_PUBLIC_URL=https://word.example.com \
  -f word-addin/Dockerfile .
docker run --rm -p 3200:3200 \
  -e WORD_ADDIN_BACKEND_ORIGIN=http://backend:3001 \
  mike-word-addin
```

Put an HTTPS ingress or reverse proxy in front of port 3200. The included host
serves `dist/` and streams `/api/*` to the backend while preserving cookies,
`Set-Cookie`, `Origin`, request bodies, and SSE responses.

## Background jobs and Redis

Scripta runs durable background jobs (document conversion, tabular extraction,
audit recording, account deletion, storage cleanup, export builds) through one
of two interchangeable transports:

- **With Redis** (`REDIS_URL` set): jobs are delivered instantly through
  BullMQ, and tabular reviews stream live progress over Redis pub/sub. The
  bundled Docker Compose stack ships a Redis service and enables this by
  default for new installs.
- **Without Redis**: the same jobs run through a Postgres-backed queue
  (`db_jobs`, created by the schema/migrations) with a polling worker. No
  extra infrastructure is required — an existing deployment that upgrades in
  place keeps working with no configuration changes and no Redis. Progress
  streaming falls back to short database polls.

The transport is selected automatically; `QUEUE_DRIVER=postgres` forces the
database queue even when `REDIS_URL` is set.

By default, workers run in a worker thread inside the backend process, so no
extra process management is needed. (Under tsx — `npm run dev` and the local
test harnesses — they run inline on the main thread instead: tsx cannot load
the ESM model runtime inside a worker thread.) To run them on separate hardware, start
`node dist/worker.js` (any number of instances — work is partitioned safely)
and set `WORKERS_MODE=none` on the API process. The compose file contains a
commented `worker` service demonstrating this.

### Document lifecycle migration

Apply `20260914_01_document_lifecycle.sql` before deploying the backend that uses
its version RPCs. Fresh installs include it in `backend/schema.sql`;
`backend/scripts/migrate.sh up` and Compose's `db-init` service apply it
during upgrades. Do not remove pending
`document.cleanup` jobs: they retain the object keys needed to finish erasure.
The migration makes both queue claim paths recover failed cleanup jobs, including
ones rejected by an older worker during rollout, and exhausted stale claims.
Keep failed cleanup rows as well as pending ones; upgraded workers reclaim them.

Backend and frontend Docker build contexts are now the repository root, so both
can compile against `packages/contracts`. For a manual backend image build use
`docker build -f backend/Dockerfile -t mike-backend .` from the root.

Each image reads only what its Dockerfile copies: the frontend image contains
`frontend/` and `packages/contracts`; the add-in image adds `frontend/src/shared`
and `frontend/public/icons`, which its bundle includes. In the frontend image
`next build` type-checks `frontend/tsconfig.build.json`, which excludes test
files, so test fixtures and sibling applications never become build inputs. CI builds all three
images on every pull request and every push to `main`
(`.github/workflows/docker-images.yml`, called from `ci.yml`), and a failed
image blocks the staging deploy, so a source change that reaches outside a
build context fails before it ships instead of on the next fresh install.

## Deployment safety

- Generate unique, high-entropy signing and encryption secrets.
- Use your own GoTrue JWT secret and service-role key, and a real database
  password, rather than the local demo values.
- Keep backend secrets out of `NEXT_PUBLIC_*` variables.
- Configure spending limits for model-provider keys where supported.
- Confirm LibreOffice is available to the backend and worker if document
  conversion is enabled. The backend Docker image and `backend/nixpacks.toml`
  install it; elsewhere the backend looks on `PATH`, in the usual Linux
  locations, and in `/Applications/LibreOffice.app` on macOS. Set
  `SOFFICE_BINARY_PATH` to the `soffice` executable for any other location.
  Without it, Word and presentation uploads are kept without a PDF rendition
  and the worker logs `conversion_unavailable` once per upload.
- Confirm the backend can reach the object store with the configured `R2_*`
  credentials before accepting uploads. When it cannot, completing an upload
  answers 503 and the server log names the failing storage operation and the
  store's own error (for example `ECONNREFUSED`, `InvalidAccessKeyId`, or
  `NoSuchBucket`); clean-up deletes of temporary upload objects are reported
  once per upload as warnings.
- Review storage, logging, retention, and deletion behavior before processing
  confidential documents.

See [Safe local testing](safe-local-testing.md), the [security policy](../SECURITY.md),
and [Troubleshooting](troubleshooting.md) for related guidance.

## This repository's staging (node-a)

https://choir-ip.com runs the Compose stack on node-a under rootful Podman,
configured by `infra/node-a/staging.nix`. Every push to `main` deploys there
once CI passes (`.github/workflows/deploy-staging.yml`):

1. The workflow connects as `mike-deploy`, a user whose key may only run
   `deploy <full commit sha>` (no shell, no forwarding).
2. node-a fetches `main` from GitHub and refuses a commit that is not on
   `main`, or that is older than the commit it already serves.
3. It builds that exact tree (`.git-sha` names it), starts it, and waits up
   to five minutes for `/`, `/api/health` and `/gotrue/health`. If they fail,
   it restores the previous tree and the workflow fails.

Deploy a commit by hand with `ssh root@51.81.93.94 mike-staging deploy-sha
<sha>`, or rerun the workflow with "Run workflow". The deploy key's private
half is the `STAGING_DEPLOY_KEY` Actions secret; replace it by generating a
new pair, putting the public key in `deployKey` in `staging.nix`, and setting
the secret. New migrations reach staging through the `db-init` service, which
runs `backend/scripts/migrate.sh up` on every deploy; nothing needs adding to
`docker-compose.yml`. To see what staging has applied, run `ssh root@51.81.93.94
mike-staging compose exec -T db psql -U postgres -c "select filename, applied_at
from public.schema_migrations order by filename desc limit 10"`.

Signup is open without email confirmation (`GOTRUE_DISABLE_SIGNUP=false`,
`GOTRUE_MAILER_AUTOCONFIRM=true` in `/var/lib/mike-staging/secrets.env`):
staging has no outgoing mail (Mailpit catches it). Change either key there and
run `mike-staging compose up -d auth` to apply it.

### Staging keys and models

The backend's model and search keys, and `MIKE_MODEL_CONFIG_JSON`, live in
`/var/lib/mike-staging/backend.env` on node-a. Deploys never touch that file.
Change it with `scripts/staging-env.sh` from your machine. It connects as
`node-a` from `~/.ssh/config` (root), takes values from your `backend/.env`,
and never prints them:

```bash
scripts/staging-env.sh status                        # key names: same, differs, staging only, local only
scripts/staging-env.sh push OPENGATEWAY_API_KEY      # copy named keys from backend/.env
scripts/staging-env.sh pull-models                   # staging's model list -> infra/node-a/staging/models.json
scripts/staging-env.sh push-models                   # models.json -> staging, merged by id
scripts/staging-env.sh push-models --exact           # staging's list becomes exactly models.json
```

`infra/node-a/staging/models.json` is the reviewed model list. It names keys
with `apiKeyEnv` and must not hold an inline `apiKey`. Before each write the
script copies `backend.env` to `/var/lib/mike-staging/env-backups/` (the last
20 are kept). It then replaces the file in one move and restarts only the
backend with `mike-staging reload-env`. If nothing changed, it restarts
nothing. A host built before `reload-env` existed runs `mike-staging deploy`
instead. Both wait for `mike-staging health`. If staging does not come back
healthy, the script prints the command that restores the backup.
