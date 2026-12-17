# Mission 22 learning loop

This directory is the evidence and cycle-log location for
[Mission 22](../../../goals/mission-22-scripta-choir-client.md). A cycle is a
small, real, end-to-end probe against current Scripta and Choir components,
not a stage-completion report.

## Rules

- One record per cycle, written before the next decision is taken.
- Separate **observation** (what a command, file read, test, or human saw)
  from **interpretation** (what we think it means).
- Every claim names an evidence class: local read, local test, deployed
  probe, browser/human inspection, or unverified.
- Use disposable or explicitly consented test accounts/computers/files. Do
  not include secrets, API keys, private documents, or live credentials in a
  record; redact them.
- A cycle ends in a decision: deepen, pivot, or stop. Record which part of
  GC-1 or which owner decision the reading changes. If nothing changes, say
  so.
- A cycle that cannot run because of a missing owner act, credential, or
  deployment names the blocker and the smallest safe next probe. It does not
  convert the blocker into a completion claim.

## Cycle record template

Copy this into `docs/reports/mission-22/E<N>-<short-name>-<YYYY-MM-DD>.md`:

```markdown
# E<N> — <short name> (<YYYY-MM-DD>)

- **Hypothesis:** <one sentence tied to GC-1 or a narrower claim>
- **Expected reading that would change the next move:**
  <what result would deepen / pivot / stop>
- **Smallest real probe:** <exact components, account/computer ids, commands>
- **Boundary / consent:** <disposable or consented objects; owner gates>

## Observations

- <command/output/file/test/result, with evidence class and path or ref>

## Interpretation

- <what the observations support, what they do not>

## Decision

- **Deepen / pivot / stop:** <choice>
- **Goal/doc/contract change:** <exact edit or "none">
- **Carry-forward:** <artifact, commit, branch, or evidence path>
- **Next probe:** <smallest next safe action>
```

## Index

- [E0 baseline map — 2026-12-17](E0-baseline-map-2026-12-17.md)
- [Account conversion and computer normalization design — 2026-12-17](account-and-computer-design-2026-12-17.md)
- [E1 local fixture and staging test-account probe — 2026-12-17](E1-local-fixture-and-staging-test-account-2026-12-17.md)
- [E1 Scripta agent turn through write_choir_file — 2026-12-17](E1-agent-turn-2026-12-17.md)
- [E1 durable links and workspace sync routing — 2026-12-17](E1-durable-links-and-workspace-sync-2026-12-17.md)
- [E1 real Postgres link rehearsal — 2026-12-17](E1-postgres-links-rehearsal-2026-12-17.md)
- [E1 Choir registered-client sign-in handoff contract — 2026-12-17](E1-choir-client-handoff-contract-2026-12-17.md)
- [E1 Scripta Choir handoff start/callback endpoints — 2026-12-17](E1-scripta-choir-handoff-2026-12-17.md)
- [E1 logged-out Choir conversion and session issuance — 2026-12-17](E1-logged-out-choir-conversion-2026-12-17.md)
- [E2 repo-agnostic code orchestration substrate — 2026-12-17](E2-repo-agnostic-code-orchestration-2026-12-17.md)
- [E3 desk MCP production host wiring — 2026-12-17](E3-desk-mcp-production-wiring-2026-12-17.md)
- [E3 completion gate: checks, change read, diff pin — 2026-12-17](E3-completion-gate-2026-12-17.md)
- [E4 Choir corpus search-first / fallback / citation probe — 2026-12-17](E4-choir-corpus-search-probe-2026-12-17.md)
- [E4 consent-gated Scripta-document to Choir corpus handoff — 2026-12-17](E4-corpus-publication-handoff-2026-12-17.md)
- [E4 Choir corpus receiver and publication/index mapping — 2026-12-17](E4-choir-corpus-receiver-2026-12-17.md)
- [E4 chat/UI consent elicitation and canonical span-id contract — 2026-12-17](E4-chat-consent-and-span-normalization-2026-12-17.md)
- [E4 deployed staging consent -> publish -> index -> cite loop — 2026-12-17](E4-deployed-staging-consent-loop-2026-12-17.md)
- [E1 real browser cookie-session open of a Workspace file on choir.news — 2026-12-17](E1-browser-cookie-session-file-open-2026-12-17.md)
- [Disposable test setup](disposable-test-setup.md)
- Evidence: [E1 local gateway](evidence/e1-local-fixture.json),
  [E1 local agent turn](evidence/e1-local-agent-turn.json),
  [E1 staging gateway](evidence/e1-staging-test-account.json),
  [E1 staging agent turn](evidence/e1-staging-agent-turn.json),
  [E1 staging search](evidence/e1-staging-search-check.json),
  [E1 staging agent search](evidence/e1-staging-agent-search-check.json),
  [E1 local link-backed agent turn](evidence/e1-local-agent-turn-link.json),
  [E1 staging link-backed agent turn](evidence/e1-staging-agent-turn-link.json),
  [E1 staging link-backed search](evidence/e1-staging-agent-search-check-link.json),
  [E1 Postgres link rehearsal](evidence/e1-postgres-link-rehearsal.json),
  [E2 code orchestration probe](evidence/e2-code-orchestration.json),
  [E3 desk MCP production wiring](evidence/e3-desk-mcp-production-wiring.json),
  [E3 completion gate](evidence/e3-completion-gate.json),
  [E4 Choir corpus search probe](evidence/e4-choir-corpus-search-probe.json),
  [E4 corpus publication handoff](evidence/e4-corpus-publication-handoff.json),
  [E4 Choir corpus receiver](evidence/e4-choir-corpus-receiver.json),
  [E4 chat consent and span normalization](evidence/e4-chat-consent-and-span-normalization.json),
  [E4 staging live consent loop](evidence/e4-staging-live-consent-loop.json),
  [E1 browser cookie-session open](evidence/e1-browser-cookie-session-open.json)
