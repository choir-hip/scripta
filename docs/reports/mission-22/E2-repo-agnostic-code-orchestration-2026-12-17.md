# E2 — Repo-agnostic coding orchestration substrate (2026-12-17)

- **Hypothesis:** Scripta chat can stay folder- and repository-agnostic: the
  agent discovers the checkouts in the user's workstation, routes each change
  to the owning repository, and surfaces a reviewable branch/diff approval
  before anything is pushed or opened as a PR.
- **Expected reading that would change the next move:** if repo choice still
  requires the user or the PR proposal cannot show the diff and refuse unsafe
  branches, fix that before claiming a T3 replacement.
- **Smallest real probe:** disposable local git checkouts named `scripta` and
  `go-choir` with bare remotes, a fake `gh` CLI, and the real code-mode
  approval item path; no GitHub network call, no real repo mutation, no real
  PR opened.
- **Boundary / consent:** local disposable git repos only; no secrets; no
  credentials; no real accounts, branches, or pull requests touched.

## Code changed

- `backend/src/modules/code/` (service-only module; architecture exemption
  documented in `backend/src/__tests__/architecture.test.ts`):
  - `code.repos.ts` discovers git checkouts under workstation repository roots
    (`~/repos`, `~/mike/repos`, `~/src`, `~/workspace/repos`,
    `/workspace/repos`, `/workspace/platform`), returns sanitized GitHub slugs
    (never raw remote URLs, which may carry credentials), branch/base/dirty
    state, and resolves a model-named repo by exact path, path suffix, or
    `owner/repo` only against discovered checkouts.
  - `code.pullRequest.ts` inspects the selected repository and refuses
    detached HEAD, base/main branches, uncommitted work, no commits ahead, or a
    missing GitHub origin; it computes a diff digest and bounded diff
    preview/files/stat, emits an approval item (`open_code_pull_request`), and
    on approval re-checks branch/head/base/slug/diff digest before pushing the
    feature refspec and invoking `gh pr create --body-file -` with no shell
    interpolation.
  - `code.service.ts` is the module facade.
- `backend/src/modules/chat/engine/tools/toolSchemas.ts`,
  `toolDispatcher.ts`, `streaming.ts`: advertise and dispatch
  `list_code_repositories` (own workstation only) and
  `open_code_pull_request` (only when the surface can pause for approval).
- `backend/src/modules/chat/engine/tools/connectorApprovals.ts`: executes an
  approved `code_pr` item after the single-use ask-inputs append and refuses
  it in shared/guest-fenced threads.
- `packages/contracts/index.d.ts`: added the `code_pr` approval binding.
- `frontend/src/app/components/shared/ConnectorActionCard.tsx`: review card
  shows Repository, Branch, Pull request, Files changed, Diff, Description, and
  states that approving pushes the feature branch and never pushes base/main.
- Tests: `backend/src/modules/code/__tests__/` (real local git fixtures, fake
  `gh`, discovery/routing, refusal cases, changed-after-review refusal, forged
  main binding refusal, two-repo orchestration evidence probe),
  `backend/src/modules/chat/engine/__tests__/codeApprovalFlow.test.ts`
  (approval execution/fencing), `codeToolDispatch.test.ts` (dispatcher
  advertisement/pause/own-workstation gating) and
  `frontend/src/app/components/shared/ConnectorActionCard.test.tsx`.
- Script: `scripts/mission-22/run-e2-code-orchestration-probe.sh`.

## Observations (evidence class: local test)

```text
scripts/mission-22/run-e2-code-orchestration-probe.sh
-> src/modules/code/__tests__/code.pullRequest.test.ts (5 tests | passed)
-> docs/reports/mission-22/evidence/e2-code-orchestration.json

npm test --prefix backend -- src/modules/code/__tests__ \
  src/modules/chat/engine/__tests__/codeApprovalFlow.test.ts \
  src/modules/chat/engine/__tests__/codeToolDispatch.test.ts \
  src/__tests__/architecture.test.ts src/modules/choir/__tests__ \
  src/modules/auth/__tests__/auth.choir.test.ts \
  src/__tests__/migrationLedger.test.ts
-> 10 passed | 2 skipped (12), 65 passed | 3 skipped (68)

npm test --prefix frontend -- \
  src/app/components/shared/ConnectorActionCard.test.tsx
-> 1 file passed, 1 test passed

npx tsc --noEmit -p backend/tsconfig.json -> clean
npm run typecheck:test --prefix backend -> clean
npm run typecheck:contracts --prefix backend -> clean
```

The local probe recorded two discovered checkouts (`acme/scripta`,
`acme/go-choir`), two proposals awaiting approval with no push, then two
approvals pushing feature branches to the disposable bare remotes while both
`main` refs stayed unchanged; the fake `gh` received both `pr create` calls
with repository, base, head, title, and body.

## Interpretation

1. The script can route a task to the repository that owns each change without
   a user-facing repo picker, and the review payload carries enough detail
   (branch/base, files, diff preview/stat, title/body) to decide in the chat.
2. The safety boundary works in the local probe: nothing is pushed before
   approval; work on `main`, dirty trees, empty branches, changed-after-review
   commits, and forged `main` bindings are refused; base refs stayed fixed.
3. Not proved here: real GitHub PR creation (`gh` was a stub; the VM's `gh`
   availability/auth through the vault is unverified), a Mac/iPhone browser
   walkthrough, or the Choir-computer rerun. The diff preview is bounded and
   meant for review, not a full GitHub-style review surface.
4. This is one substrate slice of E2, not a T3 Code replacement claim.

## Decision

- **Deepen / pivot / stop:** deepen E2; next, exercise the same tool path in
  the real workstation/chat turn (or test `gh` availability/auth through the
  vault) and capture the Mac/iPhone review flow; keep the E1 auth/deploy gate
  as the blocker for the Choir-computer rerun.
- **Goal/doc/contract change:** E2 station moved to working with this carrier;
  `code_pr` binding added to shared contracts; evidence path recorded in the
  goal file.
- **Carry-forward:** `backend/src/modules/code/`,
  `scripts/mission-22/run-e2-code-orchestration-probe.sh`,
  `docs/reports/mission-22/evidence/e2-code-orchestration.json`.
- **Next probe:** run one real Scripta chat turn through
  `list_code_repositories` + `open_code_pull_request` on a disposable
  workstation checkout, then continue with E3 desk host/reducer wiring or E4
  corpus loop while the Choir auth gate waits.
