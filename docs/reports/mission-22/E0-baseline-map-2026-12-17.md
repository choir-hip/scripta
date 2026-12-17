# E0 — baseline map of Scripta <-> Choir identity, computer, files, desk, and corpus (2026-12-17)

- **Hypothesis (E0):** the unknown coupling for Mission 22 lives at the
  identity/route/files boundary and can be mapped against the current Go,
  SQL, and TypeScript code before choosing a build.
- **Expected reading that changes the next move:** if a real Scripta computer
  file can be mapped to Choir's `/api/files` + `choir.news` viewer without a
  new Choir contract, E1 is a thin adapter; if identity/route/files are
  missing or owned by incompatible layers, E1's first step is a contract
  change (or a smaller probe).
- **Probe:** read the current trees and run narrow existing tests; read-only
  staging reachability check. No staging mutation, account creation, file
  write, deploy, or spend was performed.
- **Boundary:** Scripta main `f8b1a264aa6889723bbfd10068132e77cd0eb864`;
  go-choir main `2a6bea4c974bd171fb139069227a5c529f22c04f`. Untracked owner
  research paths in Scripta were left untouched.

## Observations

### 1. Identity and accounts

**Scripta**

- Authentication is GoTrue-backed (`@supabase/auth-js`); `requireAuth` reads
  the session user and sets `res.locals.userId` to the GoTrue UUID
  (`backend/src/middleware/auth.ts:126-195`). Account records live in
  `auth.users`; `public.user_profiles` is the 1:1 profile mirror
  (`backend/schema.sql:13-120`).
- Organization membership is `public.organizations` + `public.org_members`
  (`backend/schema.sql:315-396`), with invitations in `org_invitations`.
- Scripta has **no** Choir-style scoped API key/session exchange for its own
  routes. `public.user_api_keys` stores encrypted model-provider keys
  (`backend/schema.sql:437-452`), not browser/agent access credentials.
- The Matrix identity bridge owns `public.matrix_accounts` rows keyed by
  `owner_user_id uuid references auth.users(id)`, with immutable random
  `p<20 base32>` localparts and provisioning/deactivation states
  (`backend/migrations/20261211_01_matrix_accounts.sql`; shared types in
  `backend/src/modules/matrix-identity/matrixIdentity.shared.ts`). The bridge
  mints short-lived Matrix login tokens for that localpart and does not hold
  the user's Matrix access token (`matrixIdentity.session.ts:1-120`).

**Choir**

- Authentication is a separate SQLite store (`internal/auth/store.go`):
  `users` rows (`CREATE TABLE IF NOT EXISTS users`, line 29; `User` type line
  275; `CreateUser` line 607), passkey/WebAuthn credentials
  (`CreateAccountWithCredential`, line 780), Ed25519-signed access/refresh
  sessions, and `choir_sk_...` API keys with scopes; API key management is in
  `internal/auth/handlers.go:1957`.
- The proxy accepts either a cookie JWT or a Bearer API key
  (`internal/proxy/handlers.go:651-807`), injects `X-Authenticated-User` (and
  `X-Authenticated-Computer` on computer routes) only after host-side
  authentication, and strips client-supplied identity headers
  (`handlers.go:46-59`, `560-573`). Guest handlers trust those headers only
  from the host side (`internal/server/guest_owner.go:83-97`).
- There is no Choir account/org/token bridge to GoTrue or Scripta's
  `auth.users` in either tree. Choir's user lookup is by Choir `users.id`;
  Scripta's IDs are unrelated UUIDs. Email comparison would also
  need a proof/verification boundary because Scripta treats unconfirmed email
  as matching no grants (`backend/src/middleware/auth.ts:180-192`).

### 2. Computers and routes

**Scripta**

- A user's workstation is chosen from `WORKSTATION_POOL`/static assignment
  and persisted in `public.workstation_assignments(vm, user_id, temporary,
  last_used_at, wiping)` (`backend/schema.sql:8148-8165`,
  `backend/src/lib/workstation/assignments.ts:171-274`). It is a named VM,
  not a Choir `ComputerID`.
- The harness stays host-side; the VM is reached by SSH (`ssh` args and
  vsock proxy support in `backend/src/lib/workstation/exec.ts:75-180`) for
  one-shot commands, files, a persistent Python kernel, and host
  snapshot/wipe control-socket calls (`snapshot.ts:45-60`). The VM has a
  home disk under `/home/agent`; Scripta's workspace copy is
  `/home/agent/mike` with skills at `/home/agent/skills`
  (`backend/src/lib/workstation/files.ts:16-18`).
- The Scripta `computers` module is a different concept: connected personal
  desktop helpers (`computer-helper/`) with device tokens in
  `public.computer_devices` (`backend/src/modules/computers/computers.service.ts`,
  `backend/schema.sql:8246-8272`). It does not represent the Choir/VM
  computer.

**Choir**

- A Choir computer has a stable `ComputerID`, lifecycle, immutable route
  slots, events/checkpoints, files root, and route identity
  (`docs/computer-ontology.md`; `internal/proxy/computer_lifecycle.go:77`,
  `internal/proxy/computer_surface.go:30-115`). The proxy resolves an
  authenticated user + desktop/computer to the current realization and
  forwards the request to the guest (`internal/proxy/handlers.go:816-1010`,
  `internal/proxy/api_key_computer_authority.go:30-160`).
- Choir's `COMPUTER`/`choir` surfaces are served from that guest; the
  platform shell is only the unauthenticated picker/auth chrome
  (`internal/proxy/computer_surface.go:30-55`). In contrast, Scripta's
  backend is the only surface that knows its `workstation_assignments` VM.
- The source has a host-side `vmbackend` seam and a vfkit/Apple
  Virtualization kernel/desk-worker probe, but **not** a product local guest
  with vsock/files/snapshots/lifecycle. E6 remains conditional.

### 3. Files and the choir.news surface

**Choir**

- Guest Files API already exists: `GET /api/files` lists the root,
  `GET /api/files/{path}` lists a directory or streams a file, `POST` creates
  a directory, `PUT` writes, `DELETE` removes, `PATCH` moves/renames under a
  gate (`internal/autoputer/files.go:188-340`, `420-680`,
  `RegisterFileRoutes` line 681). Authentication is `AuthenticatedOwner` +
  host-side boundary (`internal/autoputer/files.go:22-27`,
  `internal/server/guest_owner.go`); paths are confined under the files root,
  symlinks cannot escape, and the mailbox directory is excluded
  (`files.go:124-260`).
- The Choir web frontend already contains a Files app that speaks those
  routes (`frontend/src/packages/files/App.svelte:120-542`; contract fixture
  `frontend/src/packages/files/choir-contract.json`), and a reader/file
  helper (`frontend/src/packages/reader/open-file.js`).
- File bytes also have encrypted content-addressed snapshots: `fileCAS` root
  upload/hydration through `POST /api/files/sync`
  (`internal/autoputer/file_sync.go:269`, `1016-1042`) and a file-object view
  with stable file IDs and keyed digests (`docs/design/file-object-2026-10-24.md`;
  `internal/autoputer/file_objects.go`). A file root manifest is stored via
  `/internal/computers/files/root` (`file_sync.go:311`).
- Evidence tests run on 2026-12-17:
  `nix develop -c env GOFLAGS=-mod=mod go test ./internal/autoputer -run
  'TestListRootDirectory|TestGetFileDownload|TestUpdateFileWritesTextContent|TestFileSyncHandlerRequiresAuth' -count=1`
  -> `ok ... 0.407s`; FileSync/auth/listing paths pass locally.

**Scripta**

- Workstation files are pushed/pulled over SSH in batches
  (`backend/src/lib/workstation/files.ts:198-300`); the explicit bridge from
  workstation to user documents is the `save_to_mike` tool
  (`backend/src/modules/chat/engine/tools/toolSchemas.ts:345-365`).
  `backend/src/lib/workstation/__tests__/files.test.ts` and `config.test.ts`
  passed (14 tests) on 2026-12-17, confirming the current ssh batch adapter.
- There is no Choir computer files root, route identity, or `/api/files`
  surface for Scripta's workstation. Therefore a Scripta-created file cannot
  be listed/opened by Choir's `choir.news` Files app today, regardless of
  Scripta login.

### 4. Chat, desks, and coding-agent orchestration

**Scripta**

- Chat tools are document/project/workstation tools plus web research and
  publications (`backend/src/modules/chat/engine/tools/toolSchemas.ts`).
  Threads belong to Scripta projects/chats, and documents are keyed by
  project/library IDs, not a workspace repository or Choir computer files
  root. There is no first-class coding-agent runner, repository routing,
  branch/PR review, or harness-over-MCP desk bridge in the Scripta tree yet.
- Scripta `web_search` uses provider adapters (`keenable`, `Tavily`, `Exa`,
  `Parallel`) in `backend/src/lib/search/` (`types.ts`, `providers.ts`);
  there is no Choir-corpus provider or `choir search` bridge yet.
- Publishing exists as viewable links served from Scripta's separate content
  origin (`backend/src/modules/publications/publications.manage.ts`,
  `docs/publishing.md`), not as Choir publications/captures and not indexed
  into Choir.

**Choir**

- `choir mcp` (`cmd/choir/mcp.go`) is a stdio MCP server over the CLI command
  registry (files, search, run, precommit, texture, etc.) with key/host
  resolved from CLI credentials; it is not the desk learning-engine
  transport.
- `choir-desk-mcp` exists: `serve --socket PATH` speaks the desk tools
  (`desk_records`, `desk_context`, `desk_precommit`, `desk_report`,
  `desk_ask`, `desk_reply`, `desk_run_checked`, `desk_wait`, `desk_freeze`,
  `desk_complete`) and forwards to the host socket
  (`cmd/choir-desk-mcp/main.go`; `internal/deskmcp/catalogue.go:97-141`).
  `Exposed()` returns only tools whose verb the assigned performer's desk
  row holds and returns nil when no desk performs assignments
  (`internal/deskmcp/host.go:106-118`); the probe-echo server is the
  exercised path today (`cmd/choir-desk-mcp/main_test.go`).
  A production-code grep (`cmd/`, `internal/`, excluding tests) finds no
  caller of `deskmcp.NewHost` or `deskmcp.ServeSocket`: the MCP server and
  library exist, but no host/broker currently creates a per-run desk socket
  or wires it to the reducer. That is a concrete E3 gap.
- Evidence tests run on 2026-12-17:
  `nix develop -c env GOFLAGS=-mod=mod go test ./cmd/choir-desk-mcp
  ./internal/deskmcp -count=1` -> both `ok`; the MCP server/probe and host
  validation tests pass locally. The design's paid client-half probes remain
  owed per `docs/evidence/coding-agent-desk-step0-probes-2026-11-10.md`.
- Choir has `choir search`/corpus search and published-story/corpus read
  paths (`cmd/choir/commands.go`), but Scripta does not call them and Choir
  does not ingest Scripta publications.

### 5. Environment and setup boundary

- Staging is reachable: `curl https://choir.news/health` and `/` returned
  200; public `/api/pulse/summary` returned capacity `{room: {available:
  true, open: true}}`; `choir api-key list` (read-only, using the existing
  local CLI login) succeeded. No staging account, computer, file, or key was
  created, changed, or revoked.
- A disposable test account/computer has **not** been created. go-choir's
  documented path is the drill account on staging
  (`scripts/proofs/new-account-computer-deployed.sh`), whose registration is
  a browser mail-code + passkey ceremony owned by the owner. A local disposable
  stack (`nix develop -c ./start-services.sh`) exists but needs a review of
  its dev role/DB/bootstrap setup before use, and must not be reported as a
  real Choir account/computer proof.
- The local `choir` CLI key has full scopes including `admin`/`owner:acts`,
  which is too broad/owned to use for disposable mutation tests. Do not bind
  Mission 22 experiments to it.

## Interpretation

1. **The identity gap is the first real coupling.** Scripta users live in
   GoTrue/Postgres with orgs and a Matrix bridge; Choir users live in its own
   SQLite auth service with passkeys and scoped keys. Both use UUID-ish user
   IDs but there is no mapping, token exchange, or org concept bridge. E1 must
   define a test-account mapping before any real conversion.
2. **Choir's files surface is already usable by an authenticated computer
   owner, and the `choir.news` frontend already speaks to it.** The missing
   piece for Scripta is not a new viewer or a Scripta-specific sync: it is
   making Scripta's per-user computer a Choir computer with a route/files root,
   then letting the existing proxy/guest files API serve it. The old Scripta
   `~/mike` ssh batch is a separate adapter and must not remain the canonical
   file home.
3. **The desk protocol has a real MCP server and catalogue, but no Scripta
   driver/host wiring or real assignment exposure in the proved path yet.**
   In go-choir, production code does not yet call `deskmcp.NewHost` or
   `deskmcp.ServeSocket`; only tests and `choir-desk-mcp probe-echo` exercise
   it. E3 needs the production broker/host socket and assignment binding,
   plus a local disposable assignment probe; it is independent of account
   conversion for a local protocol probe, but a deployed proof needs Choir's
   real reducer/assignment authority.
4. **Coding orchestration and corpus loop are currently host-side Scripta
   gaps, not just integration details.** Scripta's thread model is tied to
   projects/documents and its search/publish tools are provider/Scripta-content
   only. E2/E4 can be probed independently after E0 without waiting for full
   account conversion, but their final acceptance must run through a real
   Choir account/computer and privacy boundary.
5. **E0 setup is partially blocked by an owner act, not by code reading.**
   We have an evidence location and a concrete provisioning path, but no
   disposable Choir account/computer is available to this agent without the
   owner's browser passkey/drill-account step (or a reviewed local bootstrap).
   No risky shortcut is taken.

## Decision

- **Deepen / pivot / stop:** deepen E0 into an explicit disposable-test-setup
  path and take the first contract decision for account mapping; do not start
  E1 mutations on the owner's account/computer.
- **Goal/doc change:** this baseline map and the cycle-record protocol under
  `docs/reports/mission-22/`; update Mission 22 `now` with the narrowed
  uncertainty and blocker.
- **Carry-forward:** `docs/reports/mission-22/README.md`,
  `docs/reports/mission-22/E0-baseline-map-2026-12-17.md`,
  `docs/reports/mission-22/disposable-test-setup.md`.
- **Next probe:** owner provides a disposable Choir test account + computer
  (or approves a reviewed local disposable bootstrap); then run E1's thin
  vertical loop: create a file via Scripta in that computer, open it on
  `choir.news`, verify it is not indexed, and record every coupling.

## Evidence commands run

```text
go-choir:
  nix develop -c env GOFLAGS=-mod=mod go test ./internal/autoputer \
    -run 'TestListRootDirectory|TestGetFileDownload|TestUpdateFileWritesTextContent|TestFileSyncHandlerRequiresAuth' -count=1
  -> ok github.com/yusefmosiah/go-choir/internal/autoputer 0.407s

  nix develop -c env GOFLAGS=-mod=mod go test ./cmd/choir-desk-mcp ./internal/deskmcp -count=1
  -> ok cmd/choir-desk-mcp 0.154s
  -> ok internal/deskmcp 1.422s

scripta:
  npm test --prefix backend -- src/lib/workstation/__tests__/files.test.ts \
    src/lib/workstation/__tests__/config.test.ts
  -> 2 test files, 14 tests passed
  npm test --prefix backend -- src/modules/matrix-identity/__tests__
  -> 13 test files, 204 tests passed

read-only staging:
  curl https://choir.news/health -> 200
  curl https://choir.news/api/pulse/summary -> capacity.room {available: true, open: true}
  choir api-key list -> succeeded (no key values recorded here)
```
