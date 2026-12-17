# E3 — Completion gate: host-run checks, change read, and diff pinning (2026-12-17)

- **Hypothesis:** `desk_complete(completed)` can require the host to run the
  assignment's named checks, show Jev the bounded change, and refuse a
  post-review capsule write before the reducer sees Complete.
- **Expected reading that would change the next move:** if a failed/missing
  check, missing receipt, truncated read, absent judge, or changed patch can
  still admit Complete, fix the completion boundary before a live driver.
- **Smallest real probe:** local agentcore fixture with a real assignment Cast
  body naming `checks`, fake capsule seams for check runs and change read,
  real `deskjudge.Admit` with a scripted Jev, and the real backend reducer
  pin check. No live capsule job or paid model call.
- **Boundary / consent:** local test store only; no staging, no spend.

## Code changed

- `internal/agentcore/desk_mcp_host.go`:
  - `assignmentCompletionChecks` extracts bounded, deduplicated `checks` /
    `acceptance_checks` from the durable assignment Cast's `Directive.Body`;
  - `defaultRunCompletionCheck` runs each check as a reducer-staged capsule
    job (`bash -lc <check>`, `/workspace/platform`, 10-minute wall clock) and
    waits for the terminal job view and executor receipt;
  - `defaultReadCompletionChange` uses the new capsule executor seam to read
    the live source patch and digest; `PrepareCompletion` bounds the text to
    `deskjudge.ReadBoundTokens * 4` bytes and marks truncation;
  - `PrepareCompletion` pins the change digest; `Reduce` refuses a
    `Complete(completed)` with no pin, a failed re-read, or a different digest;
  - Jev reads the change through the existing Host `deskjudge.Admit` path with
    `deskMCPJudge` and fails closed to escalation without a judge.
- `internal/capsule/change_patch_linux.go` + `stub_other.go`:
  `Executor.GrantedSourcePatch` renders the bounded `/workspace/platform`
  patch with `UnfinishedPatchFromChanges` and runs the Claude-token scan for
  claude-mode capsules; it does not freeze or quiesce the capsule.
- Tests: added `TestDeskMCPCompletionGateRunsChecksReadsChangeAndPinsDiff` in
  `internal/agentcore/desk_mcp_host_test.go` and a test-only Cast-checks seed
  builder.

## Observations (evidence class: local test)

```text
nix develop -c env GOFLAGS=-mod=mod go test ./internal/agentcore \
  -run 'TestAssignmentDeskMCPHostServesAndReducesThroughRealReducer|TestStartAssignmentDeskMCPWiresTheHostSocketForClaudeAssignments|TestDeskMCPCompletionGateRunsChecksReadsChangeAndPinsDiff' \
  -count=1
-> ok (0.887s)

nix develop -c env GOFLAGS=-mod=mod go test \
  ./internal/claudedelegate ./internal/capsule ./internal/deskmcp ./cmd/choir-desk-mcp -count=1
-> all ok

nix develop -c env GOFLAGS=-mod=mod CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
  go build ./cmd/capsule-broker ./cmd/choir-desk-mcp ./internal/capsule ./internal/agentcore
-> ok

gofmt -l changed Go files -> clean
```

The gate test proved:
- both named checks were extracted from the Cast body, executed through the
  backend seam, and their receipts plus the agent ref reached
  `deskjudge.Admit` (`Admitted`);
- Jev's state contained the change text and the evidence refs carried
  `completion-read-tokens` and `completion-jev:suffice`;
- a second read with a changed diff digest was refused before the Complete
  reached the reducer (`the capsule changed after completion checks and Jev's
  read`).

## Interpretation

1. The completion gate is no longer a no-op for assignments that name checks:
   a completed result needs host-run check receipts and a whole bounded read
   for Jev; no checks, no judge, or a truncated change escalates rather than
   passing. Failed/blocked/partial remain gate-free per the existing rule.
2. Diff pinning covers the source patch digest read at PrepareCompletion; a
   write after the gate is refused at Complete. The default check-run and
   patch-read seams are wired to reducer jobs and the capsule executor, but
   were exercised through stubbed seams in this local probe, not a live
   capsule.
3. Remaining caveats: checks are not yet a typed `engineeringCastSpec` field
   (management spec JSON carries them and the planner preserves the Cast
   body); Jev sees the bounded source patch only, not surrounding context;
   and a live claude-mode capsule MCP round / driver swap is still unproved.

## Decision

- **Deepen / pivot / stop:** deepen E3; the completion boundary now has real
  checks/read/pin semantics in local tests. Next is a live capsule check-job
  and paid Jev round, then the second-driver swap.
- **Goal/doc/contract change:** E3 completion carrier/evidence added to the
  goal card; no schema/contract changes outside the local capsule executor
  seam.
- **Carry-forward:** go-choir working tree files above;
  `docs/reports/mission-22/evidence/e3-completion-gate.json`.
- **Next probe:** live claude-mode capsule connection and a precommit/report
  plus completed-with-checks round, then driver swap and E4 corpus loop if
  the live gate waits.
