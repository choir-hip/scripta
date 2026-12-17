# E1 — Scripta Choir files gateway, local fixture, and staging test-account probe (2026-12-17)

- **Hypothesis:** Scripta's Choir computer gateway can create and open a
  working file through Choir's real `/api/files` contract, without a
  Scripta-only file transfer path or corpus indexing.
- **Expected reading that would change the next move:** if the real Choir
  computer files route accepts a computer-bound key and the Workspace subtree
  round-trips, the remaining E1 work is wiring this gateway into Scripta's
  agent/workspace call sites; if auth/route/computer ownership refuses, fix
  that contract before UI/agent work.
- **Smallest real probes:**
  1. **Local disposable fixture:** a Go command under
     `go-choir/scripts/mission-22/choir-fixture` opens a real
     `internal/auth.Store`, creates a disposable user and sealed-hash
     computer-bound API key, and serves the real
     `internal/autoputer.FilesHandler` routes. It exposes only `/health` and
     `/api/files*`; no corpus, publication, VM, or index service exists.
  2. **Staging test account:** the existing test-account key in
     `go-choir/.env` (`CHOIR_TEST_B_C_API_KEY`, not the owner/paper/delegate
     key) was read-only inspected through `/api/compute/status` to find its
     test computer; one **new scoped computer-bound key**
     (`read:runtime`, `write:runtime`) was minted for that test account and
     stored only in a mode-0600 temp file (never in docs/logs).
- **Boundary / consent:** no owner, paper, or delegate account/computer was
  used; no source or staging deploy was made. The test account's computer was
  already stopped; the files call served through Choir without any Scripta
  production change to account/session handling. The new staging key was
  scoped and temporary and **was revoked after the probe** (`DELETE
  /auth/api-keys/<id>` -> 204; its temp config/key file was removed). Only the
  probe's evidence JSON was retained (no secret).

## Code landed in the working tree

- `backend/src/modules/choir/choir.gateway.ts` — `createChoirComputerGateway`:
  - paths are relative to the neutral `Workspace` subtree; refuses absolute
    paths, `.`/`..`, and escapes;
  - uses `Authorization: Bearer <computer-bound key>` and
    `X-Choir-Computer`;
  - implements list/read/write/create-directory/move, `ensureWorkspace()`
    (top-down, 409 idempotent), and `openInChoirNewsUrl(path)` (inline URL
    under `/api/files/Workspace/...?disposition=inline`);
  - maps Choir statuses to typed failures without exposing backend bodies.
- `backend/src/modules/choir/choir.service.ts` — service facade; listed in
  `backend/src/__tests__/architecture.test.ts` as a route-less module because
  no Scripta HTTP surface exists yet.
- `backend/src/modules/choir/__tests__/choir.gateway.test.ts` — 8 unit tests
  (path confinement, validation, list/write/read, workspace creation with
  409, error mapping, move + URL).
- `backend/src/modules/choir/__tests__/choir.gateway.integration.test.ts` —
  live/fixture E1 test driven by `MISSION22_CHOIR_CONFIG_FILE`; writes evidence
  to `docs/reports/mission-22/evidence/e1-*.json`.
- `scripts/mission-22/run-e1-local-fixture.sh` — builds and runs the local
  disposable fixture, runs the integration test, and prints evidence.
- Sibling repo `go-choir/scripts/mission-22/choir-fixture/main.go` — the local
  disposable auth+computer-bound-key+files fixture described above.

## Observations

### Local disposable fixture (real go-choir auth + FilesHandler)

Command:

```text
scripts/mission-22/run-e1-local-fixture.sh
-> Test Files 1 passed (1) / Tests 1 passed (1)
-> evidence: docs/reports/mission-22/evidence/e1-local-fixture.json
```

Evidence:

- `environment: "local-fixture"`, `computer_id:
  "computer-mission22-fixture"`.
- Created `Workspace/out/mission22-e1-*.txt` through the Scripta gateway,
  saw it in `listDirectory("out")`, read it back byte-for-byte, then opened
  `openInChoirNewsUrl(...)` → HTTP 200 with the exact contents.
- Fixture has no corpus route; the files write path cannot index.

### Staging test account (real Choir files route)

Readiness:

- `GET /auth/whoami` with the new scoped key returned
  `scopes: [read:runtime, write:runtime]`, bound `computer_id`.
- `GET /api/compute/status?computer_id=...` returned `status: ok`,
  `lookup_status: ok`, state `stopped`, epoch 150 for the test computer.

Command (config/key only in a mode-0600 temp file; not printed):

```text
MISSION22_CHOIR_CONFIG_FILE=... \
MISSION22_EVIDENCE_FILE=$PWD/docs/reports/mission-22/evidence/e1-staging-test-account.json \
npm test --prefix backend -- src/modules/choir/__tests__/choir.gateway.integration.test.ts
-> Test Files 1 passed (1) / Tests 1 passed (1)
```

Evidence:

- `environment: "staging-test-account"`, test computer
  `computer-6c50d6e566143ae32cdb660faa60e24d`.
- Created `Workspace/out/mission22-e1-1797486125069-8db62331.txt` (53 bytes)
  through the Scripta gateway; `listDirectory("out")` returned the file with
  matching size; `openInChoirNewsUrl` returned
  `https://choir.news/api/files/Workspace/out/...txt?disposition=inline`;
  fetching that URL with the test key returned HTTP 200 and the exact
  contents (`inline_body_sha256: sha256:d979386e...`).
- Separate corpus check:
  `choir search --api-key-file <temp-key> --timeout 30s <marker>` returned
  exit 0 with `results_count: 0`, `results: []` (recorded in
  `evidence/e1-staging-search-check.json`). The file is present in the Choir
  Files route and absent from Choir corpus search.

## Interpretation

1. **The Choir files contract works end-to-end with the Scripta gateway and a
   computer-bound key.** The wire path, Workspace subtree, inline URL, and
   `choir.news` route all match the design; no new Choir file endpoint was
   needed for this slice.
2. **The remaining E1 acceptance gap is Scripta integration, not Choir files.**
   The file was created through the Scripta gateway module/code path, not yet
   through a Scripta agent turn or a normalized Scripta workstation. The
   test computer is an existing test-account computer, not a Scripta VM
   converted to a Choir computer; account conversion/computer-link tables are
   still design-only.
3. **Not indexed is confirmed for the staging test-account probe and is
   structural for the local fixture.** The path used is `/api/files`; Choir
   corpus search returned zero results for the unique marker. Still needed:
   browser/cookie-session opening on `choir.news` (the API route was verified
   with the key; the Files app uses the same route under the person's session)
   and an agent-turn proof.

## Decision

- **Deepen / pivot / stop:** deepen E1; keep going.
- **Goal/doc change:** record this cycle and update Mission 22 `now`; E1
  stays `working` until the gateway is wired into Scripta's workspace/agent
  path and the computer/link story is real.
- **Carry-forward:** gateway module/tests/fixture, `evidence/e1-local-fixture.json`,
  `evidence/e1-staging-test-account.json`, `evidence/e1-staging-search-check.json`.
- **Next probe:** wire `createChoirComputerGateway` into Scripta's workspace
  sync/chat tool path behind the Scripta user/computer link (or a test user
  env fallback for the disposable test account), then run an actual Scripta
  agent/turn path to create a Workspace file and open it through the Choir
  files route; also add a cleanup step that revokes the temporary staging key.
