# CI

What runs, when, what it blocks, and what to do when it is red.

## The short version

- Before pushing to `main`, run `npm run verify` from the repository root. It
  runs what the gating `CI` workflow runs, quick checks first, and stops at
  the first failure. On a machine shared with other work, add
  `-- --workers 2`.
- A push to `main` runs `CI`. A green `CI` deploys that commit to staging; a
  red one does not (the deploy shows as `skipped`).
- Everything else either runs on a schedule or only when its own files
  change, and reports to a standing GitHub issue instead of blocking anyone.

Workflow names, schedules, job lists and coverage thresholds here are as of
2026-10-27; re-read `.github/workflows/` and `backend/vitest.config.mts` before
relying on them.

## What gates the deploy

`.github/workflows/ci.yml`. Its jobs run side by side:

| Job | Commands | Local equivalent |
|---|---|---|
| Backend types and build | `typecheck:test`, `typecheck:contracts`, `build` (in `backend/`) | `npm run verify -- backend` |
| Backend tests | `test:coverage` (core tests, coverage floors) | same |
| Frontend types and lint | `typecheck`, `lint` (in `frontend/`) | `npm run verify -- frontend` |
| Frontend tests | `test:coverage` (core tests, coverage floors) | same |
| Frontend build | `build`, `catalog:build` | same |
| Browser spec types | `npm run typecheck:e2e` (root): the Playwright specs, which run only nightly; then `npm run brand:check` (every surface generated from `packages/brand/brand.json` is in date) and `npm run brand:test` (the rename scripts' tests and the brand guards; [renaming.md](renaming.md)) | `npm run verify` |
| Docker images | builds the frontend, backend and add-in images (`docker-images.yml`) | `npm run verify -- --full` |
| Crypto release reproduces | rebuilds the browser crypto release (`packages/chat-crypto/release/`, which the web image ships) from cold in the pinned container and fails unless every byte equals the checked-in one, uploading the rebuild as `chat-crypto-release-rebuilt` when it differs. It rebuilds when anything under `packages/chat-crypto/`, `packages/matrix-crypto/`, `packages/pqolm/`, `LICENSE`, the gate (`scripts/ci/chat-crypto-release-gate.mjs` and its test) or `.github/workflows/ci.yml` changed since the trusted base: on a push, the newest commit whose `CI` run was a push or a `workflow_dispatch` on this repository's own `main` (read from the API's `head_repository` and `head_branch`, so a fork's pull request from its own `main` never counts), succeeded with this job green, and is an ancestor; on a pull request, its merge base. The scan of earlier runs stops at the first ancestor without the gate (no run before it can have the job), so the first push after the gate lands asks the API once and rebuilds, rather than reading the jobs of up to 100 older runs. A shell step before the script also forces the rebuild when the push or pull request changed the gate, its test or `ci.yml`, when its base is not a real ancestor, or when `git diff` fails, so the gate cannot vouch for a change to itself. No base, the API or git failing, `workflow_dispatch`, or any doubt: it rebuilds. Otherwise the rebuild steps are skipped and the job passes. About 7 minutes when it rebuilds (6.5 measured on a runner), under one otherwise; watching `ci.yml` adds a rebuild to each change of it (about 14 a quarter at the recent rate) | the gate's tests and the deploy condition's guard (`scripts/ci/deploy-condition.test.mjs`) run here and in `npm run verify`; the rebuild is `packages/matrix-crypto/wasm-binding/build-release.sh --out DIR` then `release-manifest.mjs compare`, in Docker |

The repository ruleset "main: CI must pass" requires these jobs, by name, on
pull requests into `main` (admins push directly). Renaming or adding a job
here means updating the ruleset too, or a pull request waits forever on a
check that never reports:
`gh api repos/choir-hip/scripta/rulesets` lists it, and a `PUT` to its id
replaces `required_status_checks`.
"Crypto release reproduces" (2026-12-12) is a job of `CI`, so it gates the
deploy as soon as it is on `main`; until the ruleset lists it too, a pull
request can merge with it red or still running.

What this gate cannot stop, and only people can:

- A pull request that weakens `ci.yml` and the gate script together passes
  its own `CI` (its run uses its own `ci.yml`, which may drop the shell
  step too) and disables the gate once merged. Only code review stops it.
- There is no CODEOWNERS file, so no review by a particular person is
  required for `.github/` or `scripts/ci/`.
- The ruleset's admin bypass allows direct pushes to `main`, with no pull
  request and no required check.
- "Crypto release reproduces" must be added to the ruleset's required
  checks (an owner's act, above); until then a pull request can merge with
  it red.
- A manual `workflow_dispatch` of `deploy-staging.yml` deploys `main`'s tip
  without waiting for `CI`, so without this check or any other.
- A `workflow_run` trigger runs `deploy-staging.yml` as it is on `main`, not
  as it was in the run that triggered it. Its condition test
  (`scripts/ci/deploy-condition.test.mjs`) is therefore a tripwire, not a
  lock: a push that widens the condition, adds a job or changes the trigger
  turns its own `CI` red, but the widened file is already on `main` and
  applies to the next `CI` completion.

A partial defence, for the owner to decide (not added): a CODEOWNERS entry
naming the owner for `.github/` and `scripts/ci/`, with the ruleset's
"require review from code owners" turned on. It does not stop the admin
bypass.

Pushes that change only documentation (`docs/**`, `*.md`) skip `CI` and
therefore do not deploy; the next code change deploys them.

The backend suite also runs the docs audit
(`backend/src/__tests__/docsAudit.test.ts`): a route mounted in `app.ts`, a
module directory, or a code-mode tool must have a page in
`docs/capabilities-map.json` or a reasoned entry in
`docs/capabilities-allowlist.json`. A stale map or allowlist entry fails too,
so a removed capability cannot keep its page alive.

`.github/workflows/deploy-staging.yml` runs when `CI` completes with
`head_branch` `main`, and deploys only a run that succeeded, was a `push`
or a `workflow_dispatch` of `CI`, and ran on this repository
(`head_repository` is this repository). A pull request whose head branch
is named `main` also runs `CI` with `head_branch` `main`. From this
repository, its green run deployed `main`'s tip even while `main`'s own
run was red, before 2026-12-12; the event clause now refuses it. From a
fork's `main`, the run's `head_sha` is the fork's commit, which the staging
host refuses unless it is on this repository's `main`; the repository
clause now refuses that run before it reaches the host. A dispatch of `CI` is
kept because `CI` has been dispatched by hand on `main` (twice, in
October 2026) to re-test and deploy it; a dispatch on another branch has
another `head_branch` and does not deploy.
`scripts/ci/deploy-condition.test.mjs` pins the condition clause by clause
and as a whole, the job list (the one `deploy` job) and the trigger (`CI`
completing on `main`, or a manual dispatch). Such a deploy shows as `skipped`.

## What does not gate the deploy

| Workflow | When | Reports to |
|---|---|---|
| `nightly.yml`: the Word add-in, the browser end-to-end suite, Google Workspace database checks, the dormant features' unit tests | 03:17 UTC daily, or by hand | issue labelled `nightly` |
| `security.yml`: dependency advisories | 05:41 UTC daily, and on any `package.json` or lockfile change | issue labelled `security` (scheduled runs) |
| `codeql.yml` | weekly, Monday | the Security tab |
| `scorecard.yml` | weekly, Monday | the Security tab |
| `stack-tests.yml` | backend, `packages/` or `docker-compose.yml` changes | the run itself |
| `schema-drift.yml` | `backend/schema.sql`, migrations or `backend/scripts/` changes | the run itself |
| `word-addin.yml` | `word-addin/` changes, and nightly | the run itself / `nightly` |
| `e2e.yml` | pull requests, and nightly | the run itself / `nightly` |
| `gitleaks.yml` | every push | the run itself |
| `computer-helpers.yml`: the Rust computer helpers on Linux and Windows, and the sandbox desktop image driven end to end | `computer-helper-rs/` or the shared protocol fixtures change | the run itself |
| `pqolm.yml`: the hybrid handshake package (`packages/pqolm/verify.sh`: Rust format, lint and tests with the handshake, NIST ACVP and Wycheproof vectors; the WebAssembly builds and their Node tests; the Go cross-check) | `packages/pqolm/` changes | the run itself |
| `matrix-crypto.yml`: the upstream crypto patch series (`packages/matrix-crypto/verify.sh`: clones the pinned matrix-rust-sdk and matrix-sdk-crypto-wasm commits from GitHub, applies the series, enforces the containment tripwires, checks the crates natively and on wasm32 with and without the `x-hybrid-olm` feature, runs upstream's matrix-sdk-crypto unit tests with it off and on, runs the IndexedDB tests in headless Chrome, and builds the browser binding in `wasm-binding/` with its export check, its Node tests and its headless-Chrome test); then `packages/chat-crypto/verify.sh` checks the crypto port against the binding just built (types, its Node tests including the driver rules' controls and the integration tests on the real binding, its build, and its headless-Chrome test of workers on IndexedDB; this step has not run on GitHub yet). **First run** (push `73f666f7`, run 48917739317): failed after six minutes at the upstream unit tests' feature-off baseline, because upstream compiles two `matrix-sdk-crypto` tests only on Linux (476 passed there, 474 on macOS); nothing after that step ran. `verify.sh` now pins the upstream results per platform (macOS 474 and 498 with the bindings' features; Linux 476 and 500) and checks the Linux-only tests by name (`packages/matrix-crypto/README.md`, "Upstream tests by platform"). **Proven on Linux** in an `ubuntu:24.04` x86_64 container with the workflow's tools (under Rosetta emulation on an Apple-silicon Mac, not on a runner): steps 1 to 21 (apply, tripwires, every native and wasm32 check, upstream's tests off and on with both feature sets, the series tests, the off-and-on builds, the glue tests, the IndexedDB series tests in Google Chrome 159 through wasm-pack's chromedriver) and the browser binding's four steps (release build with Ubuntu clang 18 and the toolchain's `llvm-ar`, the export check, the Node tests, the headless-Chrome test). Upstream's `matrix-sdk-indexeddb` suite in Chrome timed out there (chromedriver's 300-second renderer timeout) under emulation; it passed natively on arm64 Linux in Debian's Chromium 156 (97 passed, 0 failed, 3 ignored, the same test by test with the feature on). **Still unproven until the next GitHub run:** that suite in Google Chrome on a native x86_64 runner; Chrome's `--no-sandbox` fallback (Chrome started sandboxed in the container, so the fallback has never executed); and the wall time against the 180-minute limit (the emulated container took about 2.5 hours for steps 1 to 22 alone; a laptop takes about 35 minutes). It caches only cargo's downloads and its two tools (wasm-pack, and the wasm-bindgen CLI the binding's build installs); `target/` (about 13 GB with dependencies built without debug info) is not cached, so each run builds from cold. Headless Chrome runs sandboxed, falling back to `--no-sandbox` in CI only if the sandboxed start fails | `packages/matrix-crypto/`, `packages/pqolm/` or `packages/chat-crypto/` changes | the run itself |
| `chat-crypto-release.yml`: the checked-in release of the browser crypto module (`packages/chat-crypto/release/`: the binding package, the port's JavaScript, the third-party notice and `release-manifest.json`). Job **`stale`** (no build, about a minute): every file matches the manifest's sha256 and size, with no file missing or extra, the manifest records a clean build (only a clean build's output may be committed: `build-release.sh` empties its cargo volume first and refuses any cargo config file it did not write), and the manifest's inputs (the build container's base image digest and Dockerfile hash, the upstream commits and patch-series hashes, the hashes of the sources the build reads and of each lockfile) equal this commit's; `packages/chat-crypto/verify.sh` runs the same check. Job **`rebuild`** (here only by hand, `workflow_dispatch`; on pushes and pull requests the same rebuild runs as the gating `CI` job "Crypto release reproduces", above, so it gates the staging deploy): builds the pinned container (`packages/matrix-crypto/wasm-binding/Dockerfile`, linux/amd64) on the runner, runs `build-release.sh --clean` in it, and fails unless the rebuilt manifest, and so every file, is byte-identical to the checked-in one; on a difference it prints which files differ and uploads the rebuilt folder as the artifact `chat-crypto-release-rebuilt`. Nothing is cached (the image and cargo start from cold), so no earlier build's bytes can reach the comparison. About 6.5 minutes on a runner, measured (90-minute limit). **Proven on GitHub:** run 49015274283 (push `a405b979`) rebuilt the release natively on an x86_64 runner and its bytes equalled the checked-in release, which had been built under emulation on an Apple-silicon Mac. **If the bytes differ:** do not loosen the check. A runner's artifact may be adopted only from a `push` or `workflow_dispatch` run on a `main` commit, never from a pull request's run (a pull request's artifact is built from its author's sources). Download it; diff it against the checked-in release (`node packages/matrix-crypto/wasm-binding/release-manifest.mjs compare packages/chat-crypto/release <artifact>`, then the differing files themselves); explain the cause (emulation against native x86_64, or something else) before going further; run `release-manifest.mjs check <artifact>` on it from a checkout of that same commit (it must be a clean build, match its manifest and that commit's inputs); and only then, if the runner's build is the one to trust, review it and commit it as `packages/chat-crypto/release/` on its own (the runner's build then becomes the release; a laptop's container build is only a check). **Bisecting:** the commit that added the staleness check comes before the commit that added the release, so a plain `git bisect` across it stops at a `verify.sh` that fails for that reason alone; bisect with `--first-parent` (merge commits only) across that range | `packages/matrix-crypto/`, `packages/pqolm/`, `packages/chat-crypto/`, `LICENSE` or the workflow changes | the run itself |
| `matrix-local.yml`: the local two-home Matrix federation harness (`infra/matrix-local/verify.sh`: brings up two stock homeservers federating over TLS from a throwaway CA in Docker, runs the federation proof, tears everything down; once with Synapse on both homes and once with Tuwunel as home B) | `infra/matrix-local/` changes | the run itself |

A scheduled failure opens one issue with its label, comments on it on later
failures, and closes it when a run is green again
(`scripts/ci/report-scheduled-run.sh`). Check those issues when you start a
session; they are the only place a nightly failure appears.

## Dependency advisories

`security.yml` runs `scripts/audit-gate.mjs` on every lockfile: the root,
`backend/`, `frontend/`, `word-addin/`, `desktop/`, `mobile/` and
`packages/matrix-crypto/wasm-binding/`. A new lockfile needs a row in its
matrix. Locally, run the gate from the workspace:
`cd desktop && node ../scripts/audit-gate.mjs`.

A high or critical advisory is fixed by updating, in this order: within the
declared ranges (`npm update <package>`), then the direct dependency that
pulls it in, then an `overrides` entry pinned to the fixed release. Only an
advisory with no fix that the tree can take goes in
`scripts/audit-allowlist.json`, with the dependency path, why it is not
reachable here (or what is exposed if it is), a `REMOVE WHEN` condition, and
`workspaces`: the directories (from the repository root, `.` for the root)
where that reasoning holds. The gate fails an allowlisted advisory reported
in a workspace the entry does not list, and fails on an entry without a
reason or workspaces. Drop a workspace from an entry once it no longer
reports the advisory (the gate prints a note), and the entry once it lists
none.

Overrides added for advisories, and when to remove them:

| Workspace | Override | Advisory | Remove when |
|---|---|---|---|
| `frontend` | `unzipper` 0.12.5, for exceljs only (`"exceljs": {"unzipper": ...}`) | GHSA-2756-j7rr-9464 (zip slip in `Extract`, fixed in 0.12.5) | exceljs releases a version that accepts unzipper >=0.12.5. exceljs 4.4.0 asks for ^0.10.11. Only its Node streaming reader (`ExcelJS.stream.xlsx.WorkbookReader`) uses unzipper, and with 0.12.5 that reader fails intermittently ("Cannot read properties of undefined (reading 'sheets')"; it already did, less often, with 0.10.14). The app only writes workbooks, in the browser, through exceljs's prebuilt browser bundle, which the override does not touch; do not start using the streaming reader while the override stands |

The node-tar advisories in `frontend` are allowlisted, not overridden: tar 8
is the only fix and has a new API, and tar's one caller there,
onnxruntime-node 1.21.0 (pinned by @huggingface/transformers 3.8.1, which
kokoro-js 1.2.1 needs), uses the old one in its linux-x64 postinstall.
onnxruntime-node 1.22 and later have no tar dependency, but overriding it
also moves the `onnxruntime-common` that transformers' browser build
imports, so it needs a browser check of the voice models first. The frontend
image sets `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` so its `npm ci` neither
downloads that tarball nor runs tar; CI runners' `npm ci` still does.

Node version: wrangler 4.173, miniflare, `@cloudflare/workers-utils` and
undici 8 in `frontend/` declare `engines.node >=22.19.0`, and jsdom 30
declares `^22.22.2` on the 22 line. The workflows' `node-version: 22` and the
Dockerfiles' `node:22-slim` take the latest 22 release (22.24.0 on
2026-12-07), which satisfies both; the `engines` fields in the root and
`word-addin/` manifests (`>=22`) do not say so, and npm only warns on a
mismatch. Use a current Node 22 locally.

## Dormant features

Inherited features not in active use: **tabular reviews**, **Google
Workspace connections** and the **Word add-in**. Their tests do not gate the
deploy; they run nightly, and fixing them waits until work on the feature
resumes. A change to shared code that breaks one of them shows up in the
`nightly` issue the next morning.

The lists live in `backend/vitest.groups.mts` and
`frontend/vitest.groups.mts` (the test files, and the source files that leave
the gated coverage measurement with them). `MIKE_TEST_GROUP` picks a group:
unset or `core` (what CI runs), `dormant` (`npm run test:dormant`), or `all`.

To make a feature gate again: delete its entries from both lists, restore its
coverage (the floors then include its sources), and for the Word add-in, add
its job back to `ci.yml` or widen `word-addin.yml`'s push paths.

## Watching CI and the staging deploy

Use the authenticated `gh` CLI, never unauthenticated `curl` against the
GitHub API, which allows 60 requests an hour and fails partway through a
poll loop:

```bash
sha=$(git rev-parse HEAD)
gh run list --commit "$sha" --json name,status,conclusion,databaseId
gh run watch "$(gh run list --commit "$sha" --workflow CI --json databaseId --jq '.[0].databaseId')" --exit-status
gh run list --commit "$sha" --workflow "Deploy staging" --json status,conclusion
```

A run appears a few seconds after the push, and `Deploy staging` only after
`CI` completes. A `skipped` deploy means `CI` did not pass; it is not a
deploy failure.

## Diagnosing a red run

1. `gh run view <run id> --log-failed` shows the failing step's output.
   Search it for ` FAIL `, `ERROR: Coverage` and `error TS`.
2. Reproduce with the job's command from the table above, in that package.
   For a test, run the one file: `npm test --prefix frontend -- <path>`.
3. A coverage failure (`ERROR: Coverage for statements (99.98%) does not meet
   global threshold (100%)`) happens after every test passed. The text table
   above it names the file and the uncovered lines.
4. Playwright failures upload an HTML report and traces as run artifacts:
   `gh run download <run id>` (see `docs/e2e-ci.md`).

## Flaky tests

A test that fails and then passes on a rerun has a bug, in the test or the
code. Fix the cause; do not add retries or raise a timeout to make it pass.
The usual causes, and what the suites now do about them:

- **Waiting too briefly.** Frontend `findBy*` and `waitFor` wait up to 5 s
  (`frontend/vitest.setup.ts`), not the library's 1 s.
- **Asserting before an effect runs.** Wait for the outcome (`await
  waitFor(...)`), not for a proxy such as focus. If an action is lost when it
  happens before a listener attaches, repeat the action inside the `waitFor`
  (see `ChatView.panelGestures.test.tsx`).
- **Timing the code.** Don't assert that something took less than N ms in an
  ordinary test; it fails whenever the machine is busy. Prove the behaviour
  instead (count concurrent calls, let the test's own time limit catch a
  hang), and put real speed budgets behind `expectWithinBudget`
  (`backend/src/__tests__/helpers/perfBudget.ts`), checked by
  `npm run test:perf --prefix backend`.
- **Leaking state between tests.** Spies, stubbed globals and stubbed env
  vars are undone after every test (`restoreMocks`, `unstubGlobals`,
  `unstubEnvs` in `frontend/vitest.config.mts`). Stub in `beforeEach`, not
  `beforeAll`, and give each `describe` the setup it needs.
- **A negative assertion that passes too early.** `expect(queryBy...).not
  .toBeInTheDocument()` passes before anything renders; first wait for
  something that proves the render happened.

Frontend test files run in a fresh VM context inside a reused worker thread
(the `unit` project in `frontend/vitest.config.mts`), which is about five
times faster than a process per file. A file that redefines `window`,
`document` or `location`, or loads native tooling, fails there with "Cannot
redefine property" or a module-hook error; add it to `VM_UNSAFE_TESTS` in
that config so it gets its own process.

Playwright retries failed tests twice on CI (`playwright.config.ts`); a test
listed as `flaky` in the report passed only on a retry and needs the same
fix.

## Coverage

- Frontend: `src/app/lib/**` must stay at 100% statements, functions and
  lines and 99% branches. Code that genuinely cannot be tested may be marked,
  with the reason, instead of gaining a test written only to touch it:
  `/* v8 ignore next -- <why> */` before a statement, or
  `/* v8 ignore else -- <why> */` before an `if` whose `else` cannot be
  reached.
- Backend: all of `src/` (less the dormant sources), with floors just under
  the measured numbers so a real drop fails. Raise them when coverage rises.

## Which checks for which change

`npm run verify` covers every gating check. These run separately
(`npm run verify -- pqolm`, `npm run verify -- matrix-crypto`,
`npm run verify -- chat-crypto` and `npm run verify -- matrix-local` are opt-in and never part of the default run,
because `pqolm.yml`, `matrix-crypto.yml` and `matrix-local.yml` do not gate the
deploy):

| You changed | Also run |
|---|---|
| `backend/schema.sql` or `backend/migrations/` | `npm run test:stack --prefix backend`; the `schema-drift` workflow runs on push |
| A `Dockerfile`, `.dockerignore`, tsconfig, or a cross-package import | `npm run verify -- --full` |
| `word-addin/` | `npm run typecheck --prefix word-addin` and `npm run test:e2e --prefix word-addin` |
| `packages/pqolm/` | `npm run verify -- pqolm` (runs `packages/pqolm/verify.sh`; needs rustup, wasm-pack, the wasm-bindgen CLI at the version its `Cargo.lock` pins, Go and Node; see `packages/pqolm/README.md`); also `npm run verify -- matrix-crypto`, which links it |
| `packages/matrix-crypto/` | `npm run verify -- matrix-crypto` (runs `packages/matrix-crypto/verify.sh`; needs rustup, wasm-pack, binaryen's `wasm-opt` version 133, Node 22 with npm, clang, Google Chrome and network access to GitHub, crates.io and npm; the first run installs the wasm-bindgen CLI into `packages/matrix-crypto/target/tools/`; without Chrome it fails unless `MATRIX_CRYPTO_SKIP_BROWSER=1` acknowledges that the tests in Chrome are skipped, and without wasm-pack or `wasm-opt` it fails; see `packages/matrix-crypto/README.md`) |
| `packages/chat-crypto/` | `npm run verify -- chat-crypto` (runs `packages/chat-crypto/verify.sh`, which first checks the checked-in `release/` against its manifest and this checkout's inputs: a change to a source the release is built from fails until `packages/matrix-crypto/wasm-binding/build-release.sh` regenerates it, in Docker; needs Node 22.18 or newer, the binding's release build from `npm run verify -- matrix-crypto` (or `HYBRID_BINDING_PKG`) and Google Chrome; without Chrome it fails unless `CHAT_CRYPTO_SKIP_BROWSER=1` acknowledges that the test in Chrome is skipped; see `packages/chat-crypto/README.md`). Also run it after a change to `packages/matrix-crypto/`, whose binding it uses |
| `backend/src/modules/matrix-identity/` or `backend/src/lib/matrixIdentityConfig.ts` | `npm run test:matrix --prefix backend` (opt-in, never in `npm run verify` or CI: brings up `infra/matrix-local` with its own scripts, runs `src/__tests__/integration/matrixIdentity.harness.test.ts` against real Synapse, always tears the harness down; needs Docker, Node and openssl; see `docs/matrix-identity.md`). The unit and route tests run in the default suite; the table's tests are in `npm run test:stack` |
| `infra/matrix-local/` | `npm run verify -- matrix-local` (runs `infra/matrix-local/verify.sh`; needs Docker, Node and openssl; `MATRIX_LOCAL_HOME_B=tuwunel` for the Tuwunel home B; see `infra/matrix-local/README.md`) |
| A dormant feature | `npm run test:dormant --prefix backend` and `--prefix frontend` |
| A browser flow | the relevant Playwright spec: `npm run test:e2e -- e2e/<spec>` (`docs/frontend-testing.md`) |
