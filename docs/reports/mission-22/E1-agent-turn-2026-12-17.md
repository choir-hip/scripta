# E1 — Scripta agent turn through write_choir_file (2026-12-17)

- **Hypothesis:** wiring `createChoirComputerGateway` into Scripta's code-mode
  tool path through an explicit test-user mapping lets a real Scripta agent
  turn create a Workspace file in a Choir computer and expose the inline
  `choir.news` file URL.
- **Expected reading that would change the next move:** if code mode offers
  `write_choir_file` and the kernel host request reaches the gateway and Choir's
  files route, the E1 gateway is no longer just module code; if not, fix tool
  schema/dispatch/streaming gating before account-link/UI work.
- **Smallest real probes:**
  1. **Local fixture:** `scripts/mission-22/run-e1-local-fixture.sh` starts the
     disposable go-choir auth+FilesHandler fixture, maps Scripta user `u1` to
     it via a mode-0600 `CHOIR_TEST_CONNECTIONS_FILE`, and runs
     `streamingChoirWorkspace.test.ts`. The model runner is scripted; the
     Python kernel, tool host-request path, gateway, and Choir files route are
     real.
  2. **Staging test account:** a fresh scoped (`read:runtime`,
     `write:runtime`) computer-bound key was minted for the B/C test account
     computer `computer-6c50d6e566143ae32cdb660faa60e24d`, mapped to `u1` in a
     mode-0600 temp connections file, and the same agent-turn test was run.
     The temporary key was revoked (`DELETE /auth/api-keys/...` -> 204) and
     the temp mapping removed after the probe.
- **Boundary / consent:** no owner/paper/delegate account or computer was
  touched; no deploy or spend. The key was scoped and temporary.

## Code changed

- `backend/src/modules/choir/choir.connections.ts` + facade export:
  `choirGatewayForUser(userId, env)` reads only the explicit
  `CHOIR_TEST_CONNECTIONS_FILE` map (no production DB link yet).
- `backend/src/modules/chat/engine/tools/toolSchemas.ts`:
  `CHOIR_TOOLS` / `write_choir_file` schema; added to document-mutating and
  personal tool fences.
- `backend/src/modules/chat/engine/tools/personalTools.ts`: `write_choir_file`
  is a personal tool (never offered in shared/guest turns).
- `backend/src/modules/chat/engine/streaming.ts`: resolves the test gateway
  for the user, advertises `write_choir_file` only when a connection exists,
  and passes the gateway into the turn dispatcher.
- `backend/src/modules/chat/engine/tools/toolDispatcher.ts`: handles
  `write_choir_file` through the gateway (`ensureWorkspace` + `writeFile`) and
  returns `{ computer_id, file_path, bytes, inline_url }`.
- `backend/src/modules/chat/engine/__tests__/streamingChoirWorkspace.test.ts`:
  Scripta `runLLMStream` code-mode agent turn using a real local Python kernel
  and the real scripted tool loop through `runTools`.
- `scripts/mission-22/run-e1-local-fixture.sh`: now runs both the gateway
  integration test and the agent-turn test against the local fixture.

## Observations

### Local fixture

```text
scripts/mission-22/run-e1-local-fixture.sh
-> gateway integration: 1 passed
-> agent-turn: 1 passed
-> evidence: docs/reports/mission-22/evidence/e1-local-agent-turn.json
```

- `tool_index_offered: true`, `agent_turn_tool_result_ok: true`, listing entry
  seen, inline URL response 200, body hash matching (`sha256:2adcf7f0...` for
  the recorded local run).
- The fixture exposes only `/health` and `/api/files*`; there is no corpus
  route or index write path.

### Staging test account

```text
MISSION22_AGENT_EVIDENCE_FILE=... CHOIR_TEST_CONNECTIONS_FILE=... \
npm test --prefix backend -- src/modules/chat/engine/__tests__/streamingChoirWorkspace.test.ts
-> Test Files 1 passed (1) / Tests 1 passed (1)
```

- [e1-staging-agent-turn.json](evidence/e1-staging-agent-turn.json):
  environment `staging-test-account`, computer
  `computer-6c50d6e566143ae32cdb660faa60e24d`, file
  `Workspace/out/mission22-agent-1797486514980-fk6xhft7.txt` (65 bytes),
  `tool_index_offered: true`, `agent_turn_tool_result_ok: true`, listing seen,
  inline URL
  `https://choir.news/api/files/Workspace/out/mission22-agent-1797486514980-fk6xhft7.txt?disposition=inline`
  -> HTTP 200 with matching SHA-256
  `sha256:91c2a4e076fc8ae07e994b6505974b4ab69c4cfba3262e064ff1469e0b5ba37e`.
- [e1-staging-agent-search-check.json](evidence/e1-staging-agent-search-check.json):
  `choir search` for marker `mission22-agent-1797486514980-fk6xhft7` returned
  `exit_code: 0`, `results_count: 0`, `results: []`.

### Verification run after the slice

```text
npm test --prefix backend -- \
  src/modules/choir/__tests__/choir.gateway.test.ts \
  src/modules/chat/engine/__tests__/streamingChoirWorkspace.test.ts \
  src/modules/chat/engine/__tests__/streamingPersonalToolFence.test.ts \
  src/modules/chat/engine/__tests__/streamingCodeModeWorkspace.test.ts \
  src/__tests__/architecture.test.ts
-> 4 passed | 1 skipped (integration config absent by default), 42 passed | 1 skipped
npx tsc --noEmit -p backend/tsconfig.json -> clean
```

## Interpretation

1. **Scripta's agent path is now wired to the Choir gateway.** A Scripta
   code-mode turn advertises `write_choir_file`, invokes it through the Python
   kernel host request, writes through `ChoirComputerGateway`, and surfaces
   the inline Choir URL. No parallel Scripta file store was introduced.
2. **Still not full E1 acceptance.**
   - The mapping is an explicit mode-0600 `CHOIR_TEST_CONNECTIONS_FILE` for
     test user `u1`, not the durable `choir_identity_links` /
     `choir_computer_links` account/computer link or a converted Scripta
     account.
   - The file was opened through the exact `choir.news/api/files/...` route
     with a computer-bound test key; a **browser cookie-session** open by a
     converted/passkey-signed-in person was not run because that account
     session does not exist yet.
   - Workspace document/skills sync still uses the SSH workstation adapter;
     only the new tool path uses the Choir gateway.
   - The test uses a scripted model runner around the real Scripta turn loop;
     it is local/staging-test-account evidence, not a production deploy proof.
3. **The Choir files contract and non-indexing reading held** on both the
   local fixture and the staging test account. The staging key was revoked
   and temp files removed.

## Decision

- **Deepen / pivot / stop:** deepen E1; keep going.
- **Goal/doc change:** record this agent-turn cycle and update Mission 22
  `now`; E1 stays `working` because the durable link/account conversion and
  browser cookie-session proof remain.
- **Carry-forward:** `write_choir_file` tool wiring,
  `streamingChoirWorkspace.test.ts`,
  `evidence/e1-local-agent-turn.json`,
  `evidence/e1-staging-agent-turn.json`,
  `evidence/e1-staging-agent-search-check.json`.
- **Next probe:** replace the explicit test mapping with the additive
  `choir_identity_links`/`choir_computer_links` migration and resolver, or
  wire workspace sync to the same gateway; then test a real converted-account
  browser session (owner/account decision needed for drill account/passkey).
