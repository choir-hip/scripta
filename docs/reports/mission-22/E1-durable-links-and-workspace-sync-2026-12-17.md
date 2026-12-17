# E1 — durable link tables, gateway resolver, and Workspace sync routing (2026-12-17)

- **Hypothesis:** the durable `choir_identity_links` / `choir_computer_links`
  mapping can replace the explicit env test mapping, and Scripta's workspace
  document/skills projection can run through the Choir gateway instead of the
  SSH `~/mike` copy.
- **Smallest real probes:**
  1. add the additive migration + schema.sql shape and resolver;
  2. run resolver tests with `scriptedDb`, workspace-sync tests with an
     in-memory gateway, and the real local fixture integration;
  3. run the link-backed agent-turn test on the local fixture and the staging
     B/C test-account computer using link-shaped rows with a sealed credential
     (in-memory test db), then Choir corpus search for the marker.
- **Boundary / consent:** no Postgres migration was applied to staging or
  production; migration file/schema only are in the working tree. Temporary
  staging key was scoped (`read:runtime`, `write:runtime`), used, and revoked
  (`DELETE /auth/api-keys/...` -> 204) with temp files removed. No owner,
  paper, or delegate account/computer touched.

## Code changed

- `backend/migrations/20261217_01_choir_client_links.sql` + `backend/schema.sql`
  + migration ledger entry: `public.choir_identity_links` (unique Scripta user,
  Choir host/user, state, proof, sealed computer-bound credential triple) and
  `public.choir_computer_links` (unique host/computer, Scripta user/host/desktop,
  active/provisioning/degraded/retired state, `files_subroot` default
  `Workspace`). Both RLS-enabled and service-role-only.
- `backend/src/modules/choir/choir.connections.ts`:
  - `sealChoirCredential` / `openChoirCredential` (AES-256-GCM under a derived
    `USER_API_KEYS_ENCRYPTION_SECRET` key; no plaintext credential stored);
  - `resolveChoirGatewayForUser(db, userId)` reads `choir_identity_links`
    (`state = linked`) + `choir_computer_links` (`desktop_id = primary`,
    `state = active`), opens the sealed credential, and builds the gateway;
    explicit `CHOIR_TEST_CONNECTIONS_FILE` remains an override for disposable
    experiments only.
- `backend/src/modules/workspace/workspace.sync.ts` + facade:
  `syncWorkspaceToChoir` / `syncWorkspaceToChoirOncePerTurn` write accessible
  documents under `Workspace/projects`, `Workspace/library`,
  `Workspace/templates` and skills under `Workspace/skills`; unchanged files
  are skipped, stale files in those roots are deleted, and `Workspace/out` /
  `Workspace/repos` are never pruned.
- `backend/src/modules/chat/engine/streaming.ts`: resolves the gateway async
  (`resolveChoirGatewayForUser`) and uses `syncWorkspaceToChoirOncePerTurn`
  when a Choir connection exists; otherwise keeps the legacy workstation path.
- Tests:
  - `backend/src/modules/choir/__tests__/choir.connections.test.ts`
  - `backend/src/modules/workspace/__tests__/workspace.choir.test.ts`
  - `backend/src/modules/choir/__tests__/choir.gateway.integration.test.ts`
    (now also runs the real local fixture Workspace sync)
  - `backend/src/modules/chat/engine/__tests__/streamingChoirWorkspace.test.ts`
    supports link-backed in-memory db rows.

## Observations

### Tests

```text
npm test --prefix backend -- \
  src/__tests__/migrationLedger.test.ts \
  src/__tests__/architecture.test.ts \
  src/modules/choir/__tests__ \
  src/modules/workspace/__tests__/workspace.choir.test.ts \
  src/modules/chat/engine/__tests__/streamingChoirWorkspace.test.ts
-> 5 passed | 2 skipped (7), 43 passed | 3 skipped (46)
npx tsc --noEmit -p backend/tsconfig.json -> clean
```

- Resolver tests: active linked pair resolves to the gateway with
  `computer-linked-u1`, revoked identity refused, degraded computer refused,
  missing sealed credential refused.
- Workspace sync tests: writes docs + skills under Workspace, deletes stale
  `projects/...` file, leaves `out/agent-own.txt` untouched, skips unchanged on
  second call, and caches once per turn.

### Local fixture (`scripts/mission-22/run-e1-local-fixture.sh`)

- Gateway integration: `2 passed` (file create/list/read/inline + real
  `syncWorkspaceToChoir` writes `Workspace/projects/Acme/*.txt` and sees it
  through the fixture).
- Link-backed agent turn: `1 passed`;
  [e1-local-agent-turn-link.json](evidence/e1-local-agent-turn-link.json):
  `mapping: "durable-link-tables (in-memory test db)"`,
  `tool_index_offered: true`, `agent_turn_tool_result_ok: true`, inline URL
  HTTP 200 with matching SHA-256.

### Staging test account (link-shaped db rows, real Choir files route)

```text
MISSION22_AGENT_EVIDENCE_FILE=... CHOIR_TEST_LINK_CONFIG_FILE=... \
USER_API_KEYS_ENCRYPTION_SECRET=... \
npm test --prefix backend -- src/modules/chat/engine/__tests__/streamingChoirWorkspace.test.ts
-> 1 passed
```

- [e1-staging-agent-turn-link.json](evidence/e1-staging-agent-turn-link.json):
  environment `staging-test-account`, mapping `durable-link-tables (in-memory
  test db)`, computer `computer-6c50d6e566143ae32cdb660faa60e24d`, file
  `Workspace/out/mission22-agent-1797486904885-u8mswt9r.txt` (65 bytes),
  inline `https://choir.news/api/files/Workspace/out/...txt?disposition=inline`
  -> HTTP 200, matching SHA-256. Temporary key revoked (204), temp mapping and
  key file removed.
- [e1-staging-agent-search-check-link.json](evidence/e1-staging-agent-search-check-link.json):
  `choir search` for the marker returned `results_count: 0`, `results: []`.

## Interpretation

1. **Durable link resolution and gateway-backed Workspace sync are now in the
   code path and tested.** The explicit env mapping is no longer the only
   resolver: streaming uses the async durable link resolver, with the env file
   left only as a test override.
2. **Still not the full real-system proof.** The migration was not applied to a
   live Postgres database (by design; no staging/production migration), and the
   link-backed agent-turn test used in-memory link rows with a sealed credential
   to exercise the resolver query/decrypt path. The staging test account still
   used the API-key files route; a converted-account **browser cookie-session**
   open is not yet possible without the account/passkey handoff and drill/Owner
   act.
3. **Workspace sync now lands docs under `Workspace/...` on the linked Choir
   path** and preserves `out/`; legacy SSH sync remains the fallback for users
   with no link.

## Decision

- **Deepen / pivot / stop:** deepen E1; keep going.
- **Goal/doc change:** record this cycle and update Mission 22 `now`; E1 stays
  `working` pending real Postgres link-row rehearsal, converted-account sign-in
  / browser cookie-session proof, and review of the account/computer link
  migration.
- **Carry-forward:** migration/schema, resolver/credential sealing, workspace
  sync functions/tests, local fixture link-backed evidence, staging test-account
  link-backed evidence.
- **Next probe:** apply the migration on an isolated Postgres test database
  (or local Docker stack) and insert link rows through an explicit isolated
  conversion harness; then complete account sign-in handoff / browser session
  proof, or advance E2/E3 while the owner gate for passkey conversion is
  pending.
