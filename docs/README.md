# Documentation

## Run and deploy Scripta

- [Local development](local-development.md) — Docker Compose, local services,
  registration, Ollama, and first-run setup
- [Manual and production deployment](deployment.md) — managed infrastructure,
  environment variables, database upgrades, and deployment safety
- [Current project agenda](../goals/STATUS.md) — current mission state, owner
  constraints, and proposed course
- [Goals and plans index](../goals/README.md) — current direction, active
  missions, and historical mission records
- [Mission 22: Scripta as a client of the Choir platform](../goals/mission-22-scripta-choir-client.md) —
  drafted 2026-12-16, refactored 2026-12-17 as an iterative learning experiment:
  Choir accounts, Scripta computer as Choir computer with files openable on
  `choir.news`, Scripta chat as desk and coding-agent orchestrator, and a
  repeating search → publish → index → cite corpus loop
- [Whole-project accounting](../goals/TRIAGE.md) — all phases/missions, omitted
  requests, inherited release obligations, evidence levels and dependencies
- [How this fork differs from upstream](reports/fork-divergence-2026-10-21.md) —
  every change since the fork, bucketed, plus upstream's changes, a sync plan
  and the PRs we could contribute back
- [Watching upstream](upstream-watch.md) — every upstream addition since the
  fork, what we think of it, and how we prepare to give speech back
- [Program accounting letter](reports/mike-program-accounting-2026-10-07.md) —
  readable explanation of the standing state and proposed course
- [Unified activity log and observability (proposal)](reports/unified-observability-2026-10-25.md) —
  one event model for user activity, data sources, agent traces and model
  calls: a tamper-evident ledger plus operational telemetry
- [Group chat between people: handoff](reports/group-chat-handoff-2026-12-10.md) —
  the research and design for encrypted direct messages and group chat, the
  owner's rulings, what was run, and where to start in this repository
  ([compiled end-to-end mission](../goals/mission-21-group-chat.md))
- [Renaming the product](renaming.md) — the rename commands, what they change,
  and the identifiers only the owner can change
- [Troubleshooting](troubleshooting.md) — common local and production problems
- [Safe local testing](safe-local-testing.md) — disposable resources, synthetic
  documents, and secret handling

## Features and clients

- [MCP connectors](connectors.md) — hosted presets, custom servers, OAuth,
  redirect URIs, and Slack/Google deployment setup
- [Scoped memory](memory.md) — app and project Markdown memory, permissions,
  asynchronous learning, deletion, and operations
- [Deletion and retention policy](deletion-policy.md) — what deleting removes
  today, the privacy, ethics and retention rules that bear on it, the proposed
  hold-aware policy, and the questions for legal review
- [Privacy inventory](privacy-inventory.md) — what personal data the app
  collects, keeps and sends to other parties, with file references
- [Public pages](public-pages.md) — the landing, privacy, terms, contact and
  account deletion pages, their off-by-default setting and operator facts
- [CourtListener integration](courtlistener.md) — live US case-law tools and
  optional bulk data
- [Microsoft Word add-in](../word-addin/README.md) — concise setup and command
  reference
- [Word add-in development and deployment](word-addin-development.md) — manual
  setup, sideloading, builds, storage behavior, testing, and troubleshooting
- [Preset contract templates](preset-templates.md) — the bundled General
  Legal, Common Paper and Bonterms catalog, with each file's license
- [Mac app](mac-app.md) — the desktop window around the web app:
  what to take from upstream, what to change, and the later local mode
- [Tamper-evident exports](tamper-evident-exports.md) — document hashes and
  optional signed manifests
- [Model costs](model-costs.md) — which model does what: subscription flash
  models for volume work, pay-per-token models only for decisions
- [Decision models](decision-models.md) — the Auto Mode gate's questions,
  consent-aware policy, injection hardening and eval method, with the
  [2026-10-09 eval report](reports/auto-mode-gate-eval-2026-10-09.md)

## Capability reference

- [Authentication](authentication.md) — sign-in, sessions, OAuth, MFA, and the
  Word add-in handoff
- [Chat](chat.md) — turn runs, branches, sharing, attachments, and questions
- [Projects](projects.md) — project scoping, access, folders, documents, and
  export
- [Organizations](organizations.md) — the admin/member model, invitations, and
  organization-owned resources
- [Documents, files and the library](documents.md) — versions, the library,
  upload sessions, and the assistant's document tools
- [Workflows and quick actions](workflows.md) — the workflow catalogue,
  versions, sharing, addons, and per-surface quick actions
- [Skills](skills.md) — `SKILL.md` authoring and installation from chat
- [Tabular review](tabular-review.md) — documents, extraction, generation, and
  per-review chats
- [Subagents](subagents.md) — synchronous delegation and background subagents
- [Web research](web-research.md) — search providers and cached page reads
- [Computer use](computer-use.md) — connected computers and the
  observe/act tools
- [Speech endpoints](speech.md) — dictation transcription and read-aloud
  synthesis
- [Account and settings](account.md) — profile, API keys, connectors, exports,
  and deletion
- [Audit log](audit-log.md) — the activity log and its CSV export

## Backend

- [Backend architecture](backend-architecture.md) — domain modules over a
  shared kernel: module anatomy, the service contract, the layering rules, and
  the fitness test that enforces them

## Frontend

- [Design system](design-system.md) — color/typography/spacing tokens, the shared
  `components/ui` primitives, and the accessibility baseline

## Testing and CI

- [End-to-end tests in CI](e2e-ci.md)
- [Backend unit-test coverage](testing-coverage.md)
- [Frontend unit-test coverage](frontend-testing.md)
- [Mutation testing and the SSE load harness](test-depth.md)

## Open-source acknowledgments

- [Open-source credits](../CREDITS.md) — the libraries, tools, and
  infrastructure behind Scripta

## Investigation evidence

These dated investigations preserve measured behavior and unresolved acceptance
cases. They are evidence for their recorded revisions, not current setup guidance.

- [Word add-in assistant scroll-jump report](word-addin-chat-scroll-report.md)

Contribution and disclosure policies live in [CONTRIBUTING.md](../CONTRIBUTING.md)
and [SECURITY.md](../SECURITY.md).
