# Account conversion and Scripta-computer normalization design

Date: 2026-12-17. Status: proposed design for E1/E5; not implemented, not
reviewed, and not authority to migrate any account or computer. Owner defaults
in Mission 22 (`D-ACCOUNT-CONVERT`, `D-PLACEMENT`, `D-DOCS-MODEL`,
`D-FILE-ACCESS`, `D-MATRIX-MAP`, `D-EXPERIMENT-PROMOTION`) remain in force
until ruled.

## 1. Problem stated as two contracts, not one migration

The baseline map showed two independent authorities:

- **Identity:** Scripta's internal key is `auth.users.id` (GoTrue UUID), used by
  every Postgres foreign key, org membership, document/project ownership,
  `user_api_keys`, and `matrix_accounts.owner_user_id`. Choir's internal key is
  its own `users.id` (SQLite auth DB) with passkeys and scoped API keys. There
  is no mapping or token exchange between them.
- **Computer/files:** Scripta's workstation is a named VM in
  `workstation_assignments` reached by SSH; its working tree is
  `/home/agent/mike` in the guest (with `/home/agent/skills`), not Choir's
  files root. Choir's computer is a stable `ComputerID` in vmctl's ownership
  registry, routed through the proxy to a guest whose files root is
  `/mnt/persistent/files` (`nix/autoputer-vm.nix:1188`) and exposed at
  `/api/files` (`internal/autoputer/files.go`). `choir.news` already speaks to
  that API.

So account conversion should **not rewrite Scripta's internal ownership FKs**.
Keep `auth.users.id` as Scripta's immutable internal data-owner key and add a
link from Choir identity to it. Computer normalization should **not reuse
Scripta's SSH copy as canonical files**. Put the working files in the Choir
computer's files root and make Scripta an API client of that computer.

## 2. Account conversion contract

### 2.1 Storage (Scripta Postgres, additive and reversible)

Add a migration (drafted here, not written yet) with:

```sql
create table if not exists public.choir_identity_links (
  id uuid primary key default gen_random_uuid(),
  scripta_user_id uuid not null unique
    references auth.users(id) on delete cascade,
  choir_host text not null,
  choir_user_id text not null,
  state text not null default 'linked'
    check (state in ('linked', 'grace', 'revoked')),
  proof text not null
    check (proof in ('verified_email', 'explicit_claim', 'admin_import')),
  -- Sealed per-computer Choir credential, never returned to a browser.
  choir_credential_ciphertext text,
  choir_credential_iv text,
  choir_credential_tag text,
  linked_at timestamptz not null default now(),
  verified_at timestamptz,
  revoked_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (choir_host, choir_user_id)
);
```

Rules:

- `scripta_user_id` is one-to-one with a Choir account per host. Two Scripta
  accounts never share a Choir account; linking an already-linked Choir user to
  another Scripta user is refused for operator reconciliation, never merged
  automatically.
- Link creation requires either (a) both sides' verified email match through a
  Choir-authenticated client flow, or (b) both users signed in explicitly with
  a one-time claim code created by an org admin. `auth.users` rows with no
  proven email match nothing; never link on an unconfirmed email.
- No Choir passkey, session cookie, or long-lived owner-wide key is stored in
  Scripta. If Scripta needs to call Choir's computer files API for a linked
  user, it uses a **computer-bound** Choir API key (`computer_id`), sealed with
  Scripta's existing envelope key like `user_api_keys`, and revoked on unlink.
  This is the conservative use of Choir's existing key model; a later
  service-to-service delegated token can replace it.
- Revoking a link leaves the Scripta `auth.users` row and all its data in
  place; it only ends the Choir sign-in/credential association. Account
  deletion must eventually coordinate both sides, never silently delete one and
  leave the other live.

### 2.2 Sign-in handoff (when authority flips)

Choir is the sign-in authority. Scripta reuses the same shape as Choir's
existing desktop exchange, generalized to a registered client rather than the
native `choir://` scheme (`internal/auth/handlers.go:1581-1685`):

1. Scripta redirects to a Choir client-authorization route with a registered
   `client_id`, exact `redirect_uri`, and single-use `state`.
2. Choir authenticates the person with its passkey/email flow, shows which
   Scripta install is being connected, and on accept issues a one-time code
   bound to `(client_id, redirect_uri, choir_user_id, auth_method, expiry)`
   (new Choir-side red auth table + route; no Scripta secret sent in a URL).
3. Scripta's backend redeems the code server-to-server or with PKCE; it never
   trusts a client-supplied user id. It creates/updates
   `choir_identity_links` and issues Scripta's normal session for the linked
   `scripta_user_id` (internal UUID unchanged). During rollout, an unlinked
   legacy GoTrue session may remain in `grace` but cannot create new Scripta-only
   accounts; linked people sign in through Choir.
4. Every request authorizes against the internal `scripta_user_id`; existing
   org, project, document, chat and Matrix authorization code stays valid.

### 2.3 Matrix and organizations

- `matrix_accounts.owner_user_id` stays the internal Scripta UUID; localparts
  and rooms do not change. The bridge resolves Choir login -> link -> internal
  UUID -> existing Matrix account. A Choir account with no prior Scripta link
  gets the existing no-account path; a Choir account already linked elsewhere
  conflicts and is refused, never merged.
- Scripta's `organizations`/`org_members` remain the collaboration and access
  authority (one Scripta install = one client organization/Choir cloud boundary,
  matching the architecture repair decision). Choir linkage is user identity,
  not a replacement for org roles; any future Choir cloud membership mirror is
  a separate decision.
- `user_api_keys` (model-provider credentials) stay encrypted under the
  internal user id and are never moved into Choir. Choir's API keys stay in
  Choir; the only Scripta-held Choir credential is the sealed, computer-bound
  key above.

## 3. Computer normalization contract

### 3.1 Storage (Scripta Postgres, cache only; Choir remains authority)

```sql
create table if not exists public.choir_computer_links (
  id uuid primary key default gen_random_uuid(),
  scripta_user_id uuid not null references auth.users(id) on delete cascade,
  choir_host text not null,
  choir_computer_id text not null,
  desktop_id text not null default 'primary',
  legacy_vm text,
  state text not null default 'provisioning'
    check (state in ('provisioning', 'active', 'degraded', 'retired')),
  files_subroot text not null default 'Workspace',
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  retired_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (choir_host, choir_computer_id),
  unique (scripta_user_id, choir_host, desktop_id)
);
```

`choir_computer_links` is a lookup/alias for Scripta's UI and legacy
`workstation_assignments`; **vmctl's ownership registry is the authority** for
`ComputerID -> user_id/desktop/realization/route`. Scripta must not write
Choir ownership directly from Postgres. A reconcile read compares the link row
to Choir's ownership lookup before routing; mismatch reports `degraded` and
refuses file/command access rather than guessing.

### 3.2 Target placement

For each linked user, Scripta provisions **one interactive Choir computer**:

- `ComputerID` and realization come from Choir's computer lifecycle
  (`vmctl`), with `user_id = choir_user_id`, `desktop_id = primary`.
- The existing Scripta VM is the **legacy backend** behind an adapter while
  migration is in flight; new users get a Choir computer. Legacy VMs are moved
  by copying a manifest of files into the Choir files root (below), verifying
  byte/size hashes, then retiring the legacy assignment after owner acceptance.
- Scripta backend agent execution uses external Choir files/API and, where
  needed, Choir's command/stream capability. Per the 2026-12-01 scoping, the
  near-term shape is a host-side service machine calling Choir external routes;
  the long-term shape (agent loop + Python kernel inside the computer) is kept
  compatible by putting all workspace I/O behind the same gateway interface.
  No new long-lived SSH path is added; the existing `backend/src/lib/workstation`
  module becomes a legacy adapter, not the target.

### 3.3 Files: one tree, one URL space

Choir guest files root `/mnt/persistent/files` is canonical for working files.
Scripta uses one neutral top-level subtree:

```text
<mnt/persistent/files>/
  Workspace/
    projects/<project-slug>/...     mirrored project documents / folders
    library/<folder>/...            account-wide documents
    skills/<skill>/SKILL.md         skills
    out/                            writable scratch/results
    repos/<owner>/<repo>/...        agent checkouts/worktrees
  System/ ...                       Choir platform files (not Scripta's)
```

- `/api/files/Workspace/...` is the same bytes `choir.news` Files app opens;
  there is no second Scripta filesystem or sync. Scripta's old `~/mike` path is
  only a transitional view mapping to `Workspace/`.
- Scripta retains document *version* and sharing authority in Postgres for
  mirrored project/library files; the files tree is the working copy.
  `save_to_mike` becomes a promotion from `Workspace/out`/`Workspace/repos` into
  a Scripta document version, not a transfer from an SSH VM. A direct edit to a
  mirrored file is detected by the workspace sync/compare step and offered as
  a new version, never silently lost (D-DOCS-MODEL remains open for whether
  files become canonical later).
- Agents get read/write through computer-bound credentials and Choir's
  `/api/files` routes; `choir.news` access uses the person's own Choir session.
  Opening a file on `choir.news` is read/working access only: it is not a
  publication or corpus capture. Indexing requires the separate explicit
  publish/capture path (E4). No file route may write to corpusd/index.
- File object/CAS safety comes from Choir (`file_objects.go`,
  `file_sync.go`): root snapshots/hydration and the private files root remain
  Choir's; Scripta must not copy the tree into its own object store or expose
  it on its content origin.

### 3.4 Gateway interface for Scripta

Introduce one backend interface (naming is illustrative) and route existing
call sites through it:

```ts
interface ComputerGateway {
  resolve(userId: string): Promise<{ computerId: string; state: string; routeUrl: string }>;
  listFiles(computerId: string, path: string): Promise<Entry[]>;
  readFile(computerId: string, path: string): Promise<Buffer>;
  writeFile(computerId: string, path: string, bytes: Buffer): Promise<void>;
  moveFile(computerId: string, from: string, to: string): Promise<void>;
  snapshot(computerId: string, label: string): Promise<SnapshotReceipt>;
  // future: exec/stream or in-computer appagent call
}
```

- `LegacyWorkstationGateway` wraps `backend/src/lib/workstation` SSH/snapshot
  for existing deployments during transition.
- `ChoirComputerGateway` calls Choir's `/api/files` and lifecycle/read routes
  with the sealed computer-bound key; its route target is the user's Choir
  computer, not the Scripta host.
- Call sites `streaming.ts`/`workspace.sync.ts`/`toolDispatcher.ts` move behind
  `resolveWorkstation` -> `resolveComputer` without a second workspace model.
- Opening in the browser uses a stable `choir.news` URL for the computer file
  (existing Files app route plus path); `save_to_mike` uses the same gateway.

## 4. E1/E5 acceptance path (for when a disposable account exists)

### E1 thin probe (test account/computer, no real accounts)

1. Create/link a disposable test identity: Scripta test user ↔ disposable Choir
   test account via the new/one-time mapping (or an explicit test fixture
   mapping). Provision one test Choir computer; record its `ComputerID`,
   `user_id`, state/epoch; confirm vmctl ownership lookup and route.
2. Ensure `Workspace/` exists in its files root. Create a small unique file
   through the Scripta-side gateway path (the same code path an agent uses,
   not a hand `curl`).
3. Sign in to `choir.news` as the disposable Choir account, open that computer's
   Files app, list `Workspace/`, open the file inline; record the exact URL and
   response.
4. Query corpus/search for the file's unique marker and verify it is absent;
   confirm no Scripta publication/capture was created.
5. Record every coupling point: auth/session exchange, computer ownership join,
   file root path, viewer MIME/render behavior, permissions, latency.

### E5 promotion rehearsal (after E1-E4 evidence, isolated data)

1. Copy an isolated Scripta database (no production accounts); create
   conversion mapping rows for test users only; run link flow with both sides
   verified; confirm one-to-one constraints and duplicate email conflicts.
2. Verify existing project/library/file/chat/Matrix rows still resolve by the
   unchanged internal UUID; Matrix localpart/room IDs unchanged; org roles
   unchanged.
3. Attempt Scripta-only signup in authority-flip mode (must be refused); test
   unlink restores the prior state; verify rollback/restore receipt.
4. Only after two-seat review and owner ratification, repeat on one disposable
   staging drill account; never run against owner/paper/delegate accounts.

## 5. Open decisions / things this design does not settle

- `D-ACCOUNT-CONVERT`: whether linking is permanent or account recreation is
  ever allowed; this design defaults to non-destructive link/map.
- `D-PLACEMENT`: host-side service machine driving Choir from outside vs agent
  moved inside the computer; this design puts the gateway boundary in place so
  either can be implemented, and defaults to the host-side service route first.
- `D-DOCS-MODEL`: whether Choir computer files become canonical later; this
  design keeps Scripta document versions authoritative for now.
- `D-FILE-ACCESS`: exact sharing UI and org-member access on `choir.news`; this
  design defaults to owner/authorized org only and no indexing.
- `D-MATRIX-MAP` and `D-EXPERIMENT-PROMOTION` remain as stated in the mission.
- Choir-side client-auth flow/client registry is red auth work; it needs its own
  design/review in go-choir before Scripta implements the handoff. E1 should
  first use a disposable test account/computer and the existing files API to
  learn the file/route coupling, then the identity handoff can be designed
  against observed contracts.

## 6. Local disposable bootstrap gap

To run E1 without the staging drill account, a local bootstrap must run the
real go-choir auth, proxy, vmctl/ownership, and autoputer files service with
isolated temp state and a computer-bound test key. Existing
`go-choir/start-services.sh` is a service-development script, not this fixture:
it starts vmctl before setting the control DB and does not define a local
Choir account/computer ownership join. A reviewed local fixture is therefore a
separate piece of work (likely a small Go integration harness or a scripted
stack with explicit disposable auth/computer IDs). Until then, E1 staging
needs the owner drill account; this design keeps all owner/live accounts
untouched.
