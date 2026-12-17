# E3 — Desk MCP production host wiring to the real reducer (2026-12-17)

- **Hypothesis:** a coding-agent harness can reach a host-bound desk socket
  whose calls land in the real Scripta/Choir reducer as one-intent trays,
  without moving authority into the capsule.
- **Expected reading that would change the next move:** if a call can change
  identity from the capsule, bypass the reducer, or the socket cannot carry
  calls through `deskmcp.Host`, fix that boundary before adding a second
  harness.
- **Smallest real probe:** `deskmcp.NewHost` + `deskmcp.ServeSocket` on a
  Unix socket, with a backend that sends each tool through
  `rlmReductionForCall` / `commit` over the real `agentcore` store fixture;
  a fake capsule runtime proves the assignment-spawn hook binds the host
  socket only for claude-mode assignments. No live capsule boot, no Claude
  call and no paid round.
- **Boundary / consent:** local test store and temporary Unix sockets only;
  no production data, no staging, no credentials.

## Code changed

- `internal/agentcore/desk_mcp_host.go` (new):
  - implements `deskmcp.Backend` over the real runtime reducer
    (`rlmReductionForCall` + `commit`) for `desk_precommit`, `desk_report`,
    `desk_ask`, `desk_reply`, `desk_freeze`, `desk_run_checked`,
    `desk_complete`, and observation tools `desk_records`, `desk_context`,
    `desk_wait`;
  - validates the socket `Binding` and the durable assignment/run binding on
    every call; unique per-call cell ids avoid lifecycle command collisions;
  - maps `desk_complete(completed)` with no checks to the existing
    `deskjudge.Admit` escalation and writes a non-final management Report via
    `Escalate`; failed/blocked/partial are admitted;
  - `startAssignmentDeskMCP` serves the host socket for claude-mode
    assignments and stores its stop function on the runtime;
  - `deskMCPJudge` runs Jev routing decisions through `rt.judgeCall` when a
    candidate judge is configured.
- `internal/capsule/control_socket_linux.go` + `capsule.go`/`executor.go`/
  `stub_other.go`: host-owned guest-reachable control socket in the capsule
  merged tree (`/run/capsule/desk.sock`), chowned to the capsule namespace
  identity, closed on capsule destroy.
- `internal/agentcore/engineering_assignment_runtime.go`: starts the desk MCP
  host after durable bind before activation for `NetworkMode == "claude"`.
- `internal/agentcore/engineering_assignment_fate.go` + `runtime.go`: stop
  the host on capsule revoke / cleanup / runtime stop.
- `internal/claudedelegate/spec.go`: `ArgsWithDeskMCP` fills
  `deskmcp.McpConfigJSON(binary, socket)` into `--mcp-config` and adds
  `deskmcp.AllowedToolNames()` to `--allowedTools`; `Env` allows the two fixed
  desk path env vars as clean absolute paths.
- `cmd/capsule-broker/delegate.go`: forwards the fixed desk path env vars from
  the broker to the claude delegate stage and uses `ArgsWithDeskMCP` when both
  are present.
- `flake.nix`, `nix/autoputer-vm.nix`, `nix/guest-content-paths.txt`,
  `scripts/guest-content-digest`: build/install `cmd/choir-desk-mcp` in the
  guest and include its packages in the guest content paths.
- Tests:
  - `internal/agentcore/desk_mcp_host_test.go`: wire test over a real Unix
    socket and real reducer/store; verifies context, forged-binding refusal,
    rule precommit record, non-final report record, Ask record, Reply record,
    records read, completed escalation without terminalizing, and the
    claude-mode spawn hook.
  - `internal/claudedelegate/desk_args_test.go`: MCP config/allowed tools and
    desk path env propagation.

## Observations (evidence class: local test)

```text
nix develop -c env GOFLAGS=-mod=mod go test ./internal/agentcore \
  -run 'TestAssignmentDeskMCPHostServesAndReducesThroughRealReducer|TestStartAssignmentDeskMCPWiresTheHostSocketForClaudeAssignments' \
  -count=1 -v
-> two tests PASS

nix develop -c env GOFLAGS=-mod=mod go test \
  ./internal/claudedelegate ./internal/deskmcp ./cmd/choir-desk-mcp ./internal/deskjudge -count=1
-> all ok

nix develop -c env GOFLAGS=-mod=mod go test ./internal/capsule -count=1
-> ok

nix develop -c env GOFLAGS=-mod=mod CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
  go build ./cmd/capsule-broker ./cmd/choir-desk-mcp ./internal/capsule ./internal/agentcore
-> ok

GOFLAGS=-mod=mod scripts/check-guest-floor-paths --content
-> ok (165 floor packages covered by 173 listed paths)
```

The reducer test showed the actual records landing in the management inbox
(SenderInbox = `engineering:<assignment>`) and the rule precommit landing in
the assignment's ledger; the host rejected a forged assignment binding before
calling the backend. `desk_complete` with `completed` returned management
escalation text and left the assignment non-terminal.

## Interpretation

1. The host boundary is now wired in production code: `deskmcp.NewHost` and
   `ServeSocket` have callers, socket identity is host-bound, and calls pass
   through the same reducer path as cells; the capsule never supplies
   assignment identity.
2. Fixed `/run/capsule/desk.sock` and `/run/current-system/sw/bin/choir-desk-mcp`
   are passed through the broker to Claude's MCP config without carrying
   credentials; the guest build and content lists include the server binary.
3. Several station-2 items remain red/unproved and are intentionally not
   claimed: host-run assignment checks and the Jev change read in
   `PrepareCompletion` (completed escalates), live `desk_run_checked` job
   receipt flow, `desk_restate` body shape, durable `RecordRoute` persistence,
   and the default request fields synthesized for `desk_ask`'s optional `req`.
   No live capsule boot, Claude Code MCP connection, or second-driver swap ran.

## Decision

- **Deepen / pivot / stop:** deepen E3; the host/reducer transport boundary
  holds in the real-store wire test, so the next probe is a live claude-mode
  capsule connection (server half and MCP tool list from Claude), then a
  driver swap with records intact.
- **Goal/doc/contract change:** E3 station moved to working with this carrier;
  evidence path recorded in the goal file.
- **Carry-forward:** go-choir working tree files above;
  `docs/reports/mission-22/evidence/e3-desk-mcp-production-wiring.json`.
- **Next probe:** run the claude-mode capsule with the host-served socket and
  ephemeral test harness, checking MCP tool discovery and a precommit/report
  round, then complete the checks/diff gate and second-driver E3 proof.
