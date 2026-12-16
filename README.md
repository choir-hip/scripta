# Scripta

![Scripta](docs/assets/link-image.jpg)

An open-source, self-hosted AI workspace and federated hybrid post-quantum
end-to-end encrypted messaging platform for organisations and client consulting.
Run it on your own infrastructure, connect with colleagues and external
organisations over federated chat, and use it from the web, Microsoft Word,
iPhone, Android, or Mac against the AI models you choose — including private
and hardware-attested ones.

Scripta is built for private organisational deployments, not as a public
consumer service: each organisation runs its own server, and organisations
federate directly with one another.

This repository (`https://github.com/choir-hip/scripta`) is a fork of
[open-legal-products/mike](https://github.com/open-legal-products/mike), an
open-source legal AI platform. We forked on 2026-10-07 and have since diverged
a long way. Legal workflows, contract templates, and US case-law tools are all
still here, while the workspace itself serves general knowledge work and
federated organisational collaboration. See
[How this fork differs from upstream](docs/reports/fork-divergence-2026-10-21.md)
for what changed and what we aim to contribute back.

The web app, Word add-in, API, and mobile/desktop configurations read the
product name and links from [`packages/brand/brand.json`](packages/brand/README.md),
so any installation can carry its own brand with `npm run brand:rename` and
`npm run brand:sync` ([docs/renaming.md](docs/renaming.md)).

## What it does

### AI Assistant

- **Chat over projects, folders, and a document library.** Run reusable
  workflows and tabular reviews, and keep scoped memory across projects and
  accounts.
- **Durable execution on [Pi Durable](docs/backend-architecture.md) and pi-ai.**
  Every turn is stored in Postgres:
  - Answers interrupted by a server restart resume where they stopped.
  - Long threads compact their own context with message-id references and
    search/read tools (`history_search`, `history_read`) over the full history.
  - Conversations are trees: edit prompts, regenerate answers, switch versions,
    or branch into new threads.
- **Pluggable model lanes** ([docs/configured-models.md](docs/configured-models.md)):
  - Native Anthropic, Google, and OpenAI APIs;
  - Routers: OpenCode Go, OpenRouter, and Vercel AI Gateway;
  - Local Ollama and any declared OpenAI-compatible endpoint.
- **Strict private mode & hardware attestation.** Keeps egress strictly to
  operator-declared endpoints. On attested lanes, gateway hardware attestation
  is verified before every request and recorded in the audit log.
- **Shared AI threads.** Multiple team members can collaborate in a shared
  assistant thread with database-backed generation claims and `/nr` notes.
- **Skills (`SKILL.md`).** Import skills from GitHub or zip archives, save
  skills from a chat, and restore earlier versions.
- **Visible, versioned memory.** Scoped memory files can be inspected, edited,
  or rolled back at any time ([docs/memory.md](docs/memory.md)).
- **Subagents and web search.** Delegate research to subagents (including
  experimental background subagents under **Settings → Features**) and open
  cited web sources as saved reader copies with highlighted quotes.

### Federated Hybrid Post-Quantum Group Chat & Addressable Threads

- **1:1 direct messages and group chats on stock Matrix homeservers.**
  Organisations run standard Matrix homeservers (tested in CI against Synapse
  1.167 and Tuwunel 2.1, and proved live across two nodes in jailed Firecracker
  microVMs between Tuwunel 1.9.4 + RocksDB and Synapse 1.162.0 + PostgreSQL 17)
  and federate directly across servers over port 443 without a central relay
  ([docs/chat-client.md](docs/chat-client.md),
  [infra/matrix-homeserver/README.md](infra/matrix-homeserver/README.md)).
- **Live cross-node microVM federation & resource footprint (2026-12-16).**
  Two hardened stock homeservers were deployed in jailed Firecracker microVMs
  on separate bare-metal hosts (`matrix-a.choir-ip.com` on `node-a` running
  Tuwunel `1.9.4` + RocksDB; `matrix-b.choir-ip.com` on `node-b` running
  Synapse `1.162.0` + PostgreSQL 17), verified for Let's Encrypt TLS, 443-only
  `.well-known` discovery, public `/_synapse/admin/*` refusal (`403`), password
  login disabled, `EdDSA` (Ed25519) JWT login, and bidirectional encrypted room
  message delivery (`m.room.encrypted`) across implementations:

  | Service VM | Stack | Configured RAM / Disk | Firecracker RSS | CPU Time | Persistent Disk |
  | --- | --- | --- | ---: | ---: | ---: |
  | `matrix-tuwunel` (`node-a`) | Tuwunel `1.9.4` + RocksDB | 512 MiB / 4 GiB | **412.9 MiB** (`207 MiB` cold) | 73.61 s | **68.4 MiB** |
  | `matrix-synapse` (`node-b`) | Synapse `1.162.0` + PG 17 | 1024 MiB / 8 GiB | **698.3 MiB** | 114.38 s | **139.2 MiB** |

  Staging retains the lighter `matrix-tuwunel` microVM (`matrix-a.choir-ip.com`)
  and retires the temporary `matrix-synapse` VM after the proof.
- **Hybrid post-quantum end-to-end encryption (ML-KEM-768 + X25519).**
  Human rooms require our hybrid post-quantum session setup
  (`x.olm-mlkem768.v3` / `x.megolm.v1.aes-sha2.olm-mlkem768`, combining
  NIST FIPS 203 ML-KEM-768 with X25519 inside `packages/pqolm/` and
  `packages/matrix-crypto/`) with zero classical Olm fallback, zero server-side
  key backup, and Ed25519 cross-signing device verification. This protects
  encrypted message traffic against harvest-now-decrypt-later attacks while
  running on unpatched stock Matrix homeservers. Short-lived (60 s) login JWTs
  between the backend identity bridge and homeserver are signed with `EdDSA`
  (Ed25519). The cryptography is covered by reproducible builds and NIST ACVP,
  Wycheproof, and Rust/WASM/Go cross-implementation test vectors, and has not
  yet undergone an independent third-party audit
  ([docs/security/mission-21-crypto-audit-dossier.md](docs/security/mission-21-crypto-audit-dossier.md)).
- **Opaque identities & private discovery.** People receive opaque
  `@p<20-char>:server` addresses and agents receive `@a<20-char>:server`
  addresses provisioned through the backend identity bridge (`/matrix/*`).
  Colleagues in the same organisation are found by display name or email;
  external contacts on federated servers are added by exact chat address. There
  is no public user directory.
- **Addressable threads & structured URL-addressed artifact embeds.**
  Human chats do not allow `@tag` bot summoning or agent chat prose. Instead, a
  room member can grant a specific agent explicit permission to deliver
  structured URL-addressed artifacts (`x.artifact.embed` — `document`, `image`,
  `video`, `audio`, `interactive_code`, or `external`) attributed to the agent
  on behalf of its owner. Clients validate the closed schema fail-closed and
  render agent artifacts uniformly alongside external URLs behind click-to-load
  isolation.
- **Safety, consent, and moderation.** Invites require explicit Accept or
  Decline; users can block accounts/servers, submit reports to a human review
  queue (`/safety/*`), and accept operator Terms of Use and Privacy Policy
  pages ([docs/public-pages.md](docs/public-pages.md)).

### Documents, Citations & Publications

- **Real tracked changes in `.docx` files.** Edits address paragraphs by stable
  ID, touch only modified runs, validate against Word's schema before saving,
  and are tested against a corpus of Word-authored files.
- **Unified document model.** Word, PDF (with local OCR for scans), Markdown,
  plain text, CSV, spreadsheets, and slides are read into a single block model
  with background upload processing.
- **Citation verification.** Drafted and edited documents can be checked against
  retrieved sources with saved snapshots and quote matching
  ([docs/inline-citations.md](docs/inline-citations.md)).
- **Published document links.** Share read-only or versioned publications as
  URLs ([docs/publishing.md](docs/publishing.md)).
- **Microsoft Word add-in** ([word-addin/README.md](word-addin/README.md)).
  Brings durable assistant chat and tracked-change editing directly into Word's
  task pane.

### Code Mode, Workstations & Vault

- **Per-account workstations** *(requires a Linux host with KVM)*: each account
  runs in an isolated micro-VM with per-turn snapshots, a logging egress proxy,
  read-only document mounts, and write-back as new documents or versions.
- **Python code mode.** The assistant executes code cells inside the account's
  workstation with persistent variables and tool functions.
- **Secrets vault** ([docs/vault.md](docs/vault.md)). Lets the assistant use
  credentials without the model, VM, or backend holding raw secrets.

### Mobile, Desktop & Voice

- **Bundled iPhone, Android, and Mac Catalyst app** ([mobile/README.md](mobile/README.md)).
  Boots directly from a signed local bundle (`mobile/www/`) with no remote code
  loading (`server.url` omitted by default): users connect to their
  organisation's server, sign in via Bearer auth (with TOTP MFA), browse rooms
  and invites, start 1:1 DMs and federated group chats, and encrypt/decrypt
  through the native SQLite `@mike/chat-crypto` plugin (`HybridCryptoFFI`, zero
  WASM fallback in mobile WebViews) with content-free (`event_id_only`) push
  notifications and on-device speech (Fluid Speech Mini dictation & Phonon
  read-aloud).
- **Dictation, read-aloud, and hands-free voice mode**
  ([docs/voice-chat.md](docs/voice-chat.md)). Supports server speech endpoints,
  browser speech, and on-device mobile models with a personal
  [dictation vocabulary](docs/dictation-vocabulary.md).
- **Mac app** ([docs/mac-app.md](docs/mac-app.md)). The legacy Electron wrapper
  in `desktop/` is being replaced by the Mac Catalyst build of `mobile/`.

### Feature flags & current maturity

Several newer capabilities are built and tested behind opt-in flags while
staging deployment, external cryptographic audit, and store registration gates
are completed:

- Federated chat (`CHAT_CLIENT_ENABLED`, `MATRIX_IDENTITY_ENABLED`),
  addressable agent threads (`AGENT_THREADS_ENABLED`), and public legal pages
  (`PUBLIC_SITE_ENABLED`) default to off until configured by the operator.
- See [goals/STATUS.md](goals/STATUS.md), [goals/mission-21-group-chat.md](goals/mission-21-group-chat.md),
  and [docs/app-store-readiness.md](docs/app-store-readiness.md) for current
  readiness and open owner gates.

## Quick start

The Docker Compose stack runs the web app, Express API, Postgres, GoTrue,
RustFS object storage, and local email capture with no managed cloud services.

1. Copy the local environment templates:

   ```bash
   cp .env.example .env
   cp backend/.env.example backend/.env
   ```

2. In `backend/.env`, set `DOWNLOAD_SIGNING_SECRET` and
   `USER_API_KEYS_ENCRYPTION_SECRET` to distinct 32-byte hex values:

   ```bash
   openssl rand -hex 32
   ```

3. Add a model API key to `backend/.env` (Anthropic, Google Gemini, OpenAI,
   `OPENCODE_API_KEY`, `OPENROUTER_API_KEY`, or `AI_GATEWAY_API_KEY`), or point
   at local Ollama.

4. Start the stack:

   ```bash
   docker compose up --build
   ```

5. Open [http://localhost:3000](http://localhost:3000) and create an account.

For local development details, endpoints, and Ollama setup, see
[docs/local-development.md](docs/local-development.md). To run two local
federated Matrix homeservers (Synapse and/or Tuwunel) against the app for chat
development and E2E testing, see [infra/matrix-local/README.md](infra/matrix-local/README.md);
for production/microVM NixOS homeserver modules, see
[infra/matrix-homeserver/README.md](infra/matrix-homeserver/README.md).

### Rebranding & self-hosting

Edit `packages/brand/brand.json` (or run `npm run brand:rename -- --name ...`),
then run `npm run brand:sync` and `npm run brand:check` to update all user-facing
surfaces consistently. See [docs/renaming.md](docs/renaming.md).

### Telemetry

By default the app sends scrubbed error reports to the configured Sentry DSN
with no document content, user identities, or request bodies. Set
`SENTRY_DISABLED=true` to opt out, or set `SENTRY_DSN` to use your own instance.
See [docs/observability.md](docs/observability.md) and
[docs/sentry-data-audit.md](docs/sentry-data-audit.md).

## Repository

| Path | Purpose |
| --- | --- |
| `frontend/` | Next.js web application (assistant, documents, `/chat` client, public pages) |
| `backend/` | Express API, Pi Durable agent engine, document processing, Matrix identity bridge, agent-threads, safety/moderation, push gateway |
| `mobile/` | Bundled Capacitor iPhone, Android, and Mac Catalyst app, native `@mike/chat-crypto`, `@mike/speech`, and `@mike/files` plugins, iOS Notification Service Extension |
| `word-addin/` | Microsoft Word task-pane add-in |
| `desktop/` | Legacy Electron Mac wrapper (superseded by Mac Catalyst in `mobile/`) |
| `packages/brand/` | Central product branding config (`brand.json`) and rename/sync/check tooling |
| `packages/contracts/` | Shared TypeScript API/event wire contracts (`@mike/contracts`) and embed test vectors |
| `packages/pqolm/` | Rust hybrid post-quantum session-setup crate (`x.olm-mlkem768.v3`, ML-KEM-768 + X25519, `SPEC.md`, test vectors) |
| `packages/matrix-crypto/` | Contained `matrix-sdk-crypto` patches, `hybrid-olm-glue`, browser WASM release builder, and native UniFFI mobile FFI (`ffi-binding/` + `native-core/`) |
| `packages/chat-crypto/` | Reproducible browser WASM crypto release, sealed IndexedDB driver storage, and `CryptoPort` wrapper |
| `packages/pdf-text-order/` | Shared PDF text ordering utilities |
| `infra/` | NixOS staging/production hosting, portable Matrix homeserver modules (`infra/matrix-homeserver/`), workstation VMs, vault, egress, and `infra/matrix-local/` federated Matrix test harness |
| `skills/` | Bundled `SKILL.md` skills |
| `e2e/` | Playwright browser tests (including federated two-home E2EE chat acceptance tests) |
| `backend/schema.sql` | Complete fresh-install Postgres schema |
| `backend/migrations/` | Incremental SQL migrations applied by `backend/scripts/migrate.sh` |
| `docs/` | Architecture, deployment, security, testing, and store readiness documentation |
| `goals/` | Mission logs, rulings, and project status |

## Documentation

- [Documentation index](docs/README.md)
- [How this fork differs from upstream](docs/reports/fork-divergence-2026-10-21.md)
- [Local development](docs/local-development.md) and [Manual and production deployment](docs/deployment.md)
- [Backend architecture](docs/backend-architecture.md) and [Design system](docs/design-system.md)
- [Federated encrypted chat client](docs/chat-client.md), [Portable NixOS homeserver modules](infra/matrix-homeserver/README.md), and [Local Matrix harness](infra/matrix-local/README.md)
- [Cryptography audit dossier](docs/security/mission-21-crypto-audit-dossier.md)
- [App Store & Google Play readiness](docs/app-store-readiness.md) and [Store submission dossier](docs/store-submission-dossier.md)
- [Branding & renaming runbook](docs/renaming.md) and [Public legal/support pages](docs/public-pages.md)
- [Configured models](docs/configured-models.md) and [model costs](docs/model-costs.md)
- [Publishing documents as links](docs/publishing.md), [Inline citations](docs/inline-citations.md), and [Tamper-evident exports](docs/tamper-evident-exports.md)
- [Resuming interrupted answers](docs/resume-interrupted-answers.md), [Scoped memory](docs/memory.md), and [Secrets vault](docs/vault.md)
- [Voice chat](docs/voice-chat.md), [Mac app](docs/mac-app.md), [Mobile apps](mobile/README.md), and [Word add-in](word-addin/README.md)
- [MCP connectors](docs/connectors.md), [Google Drive](docs/google-drive.md), [Gmail & Calendar](docs/google-workspace.md), and [CourtListener](docs/courtlistener.md)
- [CI, coverage, and testing](docs/ci.md), [Safe local testing](docs/safe-local-testing.md), and [E2E testing](docs/e2e-ci.md)
- [Contributing](CONTRIBUTING.md), [Open-source credits](CREDITS.md), and [Security policy](SECURITY.md)

## System workflows

System assistant and tabular-review workflows are maintained upstream in
[`Open-Legal-Products/mike-workflows`](https://github.com/Open-Legal-Products/mike-workflows).
See [CONTRIBUTING.md](CONTRIBUTING.md#mike-workflows) for synchronisation details.

## Gmail and Google Calendar

Gmail and Calendar are optional, explicitly opted-in connections under
**Settings → Connectors** ([docs/google-workspace.md](docs/google-workspace.md)):

- Google sign-in never connects Gmail or Calendar automatically.
- Read access is the default; write permissions require separate consent.
- Every send, edit, or delete requires explicit user approval of the exact
  contents.

## License

[GNU Affero General Public License v3.0](LICENSE). Bundled
[public contract templates](docs/preset-templates.md#maintaining-the-catalog)
keep their publishers' separate licenses and notices. Third-party models,
datasets, and cryptography crate notices are documented in [CREDITS.md](CREDITS.md)
and `packages/chat-crypto/release/THIRD-PARTY-NOTICES.txt`.
