# Privacy inventory

What personal data the web app, the API, the Word add-in and the phone app
collect, keep, and send to other parties, read from the code on `main` on
2026-12-12. The public Privacy Policy draft (`/privacy`,
`frontend/src/app/(public)/privacy/page.tsx`) is written from this page and
must stay consistent with it and with [deletion-policy.md](deletion-policy.md).
Mission 21, station S8; tracked in [app-store-readiness.md](app-store-readiness.md).

This is an engineering inventory, not legal advice. Each install is run by an
organisation on its own server, so "the operator" below is that
organisation: it chooses which optional services are switched on, and it is
the party the Privacy Policy names ([public-pages.md](public-pages.md)).

**Not checked** marks what nobody has traced yet. It is not a claim either way.

## Sent to third parties by default

These leave an install without the operator choosing them. "Network
address" below means the IP address the request comes from: the person's
own when their browser, add-in or phone makes the request, the server's when
the server does.

| What | When | Who receives it | What they see | Source |
| --- | --- | --- | --- | --- |
| **Error reports** | On by default in the backend, the web app (browser and Next server) and the Word add-in, unless `SENTRY_DISABLED=true` or the operator sets their own DSN | The software makers' Sentry account (organisation `mike-xp`), a service in the United States | Scrubbed error events: source paths and line numbers, release, environment, operation labels, bounded error codes, UUID correlation ids that only the install can link to a person. Request URLs, headers, bodies, user objects, breadcrumbs and error messages are removed ([sentry-data-audit.md](sentry-data-audit.md)). Sentry sees the network address of whatever connects to it and adds geographic enrichment ([sentry-data-audit.md](sentry-data-audit.md), "The connection, not the payload"): the person's device for the Word add-in, which posts directly; this server for the browser app, whose reports go through the site's own `/monitoring` route (`frontend/src/app/lib/sentryTunnel.ts`), which forwards the report's bytes with a fixed header set and no cookie, address or other header from the visitor's request; this server for the backend and the Next server. From 2026-09-22 until that route replaced a rewrite on 2026-12-12, installs with reporting on and a hosted Sentry address sent the visitor's request headers, including session cookies, with each browser report. When the operator sets a self-hosted Sentry, the browser posts to it directly | `frontend/src/shared/lib/sentryEvent.ts` (`MIKE_SENTRY_DSN`, `resolveDsn`), `frontend/next.config.ts` (`tunnelRoute`), `word-addin/src/taskpane/lib/errorReporting.ts`, [observability.md](observability.md) |
| **PDF standard fonts** | When the web app shows a PDF that uses a standard font | unpkg.com (a public CDN) | The person's network address and browser details; the font file requested, not the document | `frontend/src/app/components/shared/views/highlightQuote.ts` (`STANDARD_FONT_DATA_URL`), used by `frontend/src/app/components/shared/views/PdfView.tsx` |
| **Word add-in: Office.js** | Every time the add-in opens | Microsoft (`appsforoffice.microsoft.com`), which the Office host requires | Network address and browser details | `word-addin/src/taskpane/index.html`, `word-addin/src/oauth-dialog/index.html`, `word-addin/src/commands/commands.html` |
| **Word add-in: fonts** | Every time the add-in opens | Google Fonts (`fonts.googleapis.com`, `fonts.gstatic.com`) | Network address and browser details | `word-addin/src/taskpane/index.html` |
| **Web app error page fonts** | Only when the web app's last-resort error page shows | Google Fonts | Network address and browser details | `frontend/src/app/global-error.tsx` (the normal pages use self-hosted fonts, `frontend/src/app/fonts/fonts.css`) |
| **In-browser speech** | When a person turns on in-browser voice | Hugging Face (models) and jsDelivr (`cdn.jsdelivr.net`, the ONNX Runtime engine) | Network address and browser details, not the person's audio or text | `frontend/src/app/lib/voice/browserModels.ts`, `frontend/src/app/lib/voice/browserModels.engine.ts` (`ORT_CDN`), `frontend/src/app/lib/voice/web/models.ts` |
| **Phone app speech models** | When the phone app's on-device speech is first used | Hugging Face | The phone's network address | `mobile/plugins/speech/ios/Sources/MikeSpeechPlugin/VoiceModels.swift`, `PhononVoice.swift`; Android `mobile/plugins/speech/android/src/main/java/com/firm/mike/speech/ModelPack.java` |
| **Workflow catalogue** | When the `workflow-sync` service runs (each Compose start) | GitHub (`codeload.github.com`), the default repository `Open-Legal-Products/mike-workflows` | The server's network address; no personal data | `backend/src/lib/workflowCatalogSource.ts`, `docker-compose.yml` (`workflow-sync`) |

The Privacy Policy's sentence about addresses is one constant,
`SENTRY_ADDRESS_SENTENCE` in `frontend/src/app/components/public/sentryAddress.ts`,
pinned word for word by a test.

The owner should decide whether error reporting stays on by default for
self-hosted installs. The Privacy Policy draft states the default and that
the operator can turn it off or redirect it; the frontend cannot tell which
applies to the backend and the add-in, which are configured separately
(`docs/public-pages.md`).

Everything else below that reaches a third party does so only because the
operator configured that service or a person chose to use it.

## Inventory

| Category | What is collected or kept | Where it lives | Sent to a third party? | Source |
| --- | --- | --- | --- | --- |
| Account and sign-in | Email, password hash, MFA factors, sessions, sign-in method records and GoTrue's audit log of credential changes | Postgres (`auth` schema, GoTrue) on the operator's server | No, unless Google sign-in is configured (`GOTRUE_EXTERNAL_GOOGLE_*`); it is hidden on the web sign-in page | `docker-compose.yml` (`auth`), `backend/src/lib/gotrue.ts`, `frontend/src/app/components/auth/GoogleAuthButton.tsx` |
| Profile | Display name, organisation, jurisdiction, practice setting, professional title, email copy | `public.user_profiles` | No | `backend/schema.sql` |
| Session cookie | `mike-session` (or `__Host-mike-session` over HTTPS), HTTP-only, up to 400 days, split into chunks when long; a PKCE verifier cookie during OAuth | The visitor's browser | No | `backend/src/lib/authSession.ts` |
| Publication cookies | `pub_unlock` (after the password of a password-protected published page is entered) and `pub_member` (a signed-in viewer of a members-only page), lasting 12 hours and one hour, on the published pages' own origin | The visitor's browser | No | `backend/src/modules/publications/publications.shared.ts` (`UNLOCK_COOKIE`, `MEMBER_COOKIE`) |
| Browser storage | Sidebar state; unsent message drafts and queued messages per chat (`mike.composerDraft.v1:*`, `mike.composerQueue.v1:*`); voice preferences and downloaded speech models | The visitor's browser (local storage, cache) | No (speech models are downloaded from Hugging Face, above) | `frontend/src/app/lib/chatDraft.ts`, `chatQueue.ts`, `frontend/src/app/lib/voice/` |
| Documents | Uploaded files and their extracted text, versions, generated documents, exports | Object storage the operator configures (S3-compatible; `R2_*` settings; local Compose runs its own `storage` service) and Postgres | Not by storage itself; document text goes to the model provider when a chat uses it (next row) | `backend/src/lib/storage.ts`, `backend/src/modules/documents/` |
| Assistant chat content | Prompts, answers, tool results, summaries, attachments list, citations | Postgres: the chat tables and the model's conversation store (Pi Durable) | **Yes: to the model provider the operator (or the person, with their own key) configures:** Anthropic, Google Gemini, OpenAI, an OpenAI-compatible endpoint, OpenRouter, Vercel AI Gateway, OpenCode Go, or a local Ollama. Each provider's own terms govern what it keeps | `backend/src/lib/llm/types.ts` (`Provider`), `backend/src/lib/llm/endpoints.ts`, `backend/src/lib/llm/pi/providers.mts`. A configured model may be routed through an attested confidential-inference gateway (`backend/src/lib/llm/attestation/aci.ts`, for example Phala's) |
| Personal API keys | Model-provider keys a person adds in Settings | Postgres (`backend/src/modules/user/user.apiKeyStore.ts`) | Sent only to that provider | as cited |
| Web search and research | Search queries the assistant writes, URLs it fetches | Citation snapshots in Postgres | **Yes, when configured:** the search provider the operator chose (Keenable, Tavily, Exa or Parallel), CourtListener for case law, and the web sites fetched | `backend/src/lib/search/providers.ts`, `backend/src/lib/courtlistener.ts`, `backend/src/lib/citationSnapshots.ts` |
| Speech | Audio for transcription and text for read-aloud | Not stored by the speech route | **Yes, when server speech is used:** OpenRouter's speech models; in-browser speech stays on the device | `backend/src/modules/audio/audio.openrouter.ts` |
| Connectors | Tokens for services a person connects (MCP servers; the presets include Slack, Notion, Linear, Airtable, Google Drive and Gmail, and a legal research server; Google Workspace) and what the assistant reads through them | Postgres (encrypted where the vault applies) | Yes, to the service the person connected; off unless they connect it. Google Workspace is a dormant feature | `backend/src/lib/mcpConnectors.ts`, `backend/src/lib/integrations/`, [connectors.md](connectors.md), [vault.md](vault.md) |
| Memory | Notes the assistant learns from chats | Postgres | Sent to the model provider as context | [memory.md](memory.md) |
| Workstation computers | Files the agent writes, disk snapshots, logs of web requests | The operator's workstation hosts | The sites the agent visits | [deletion-policy.md](deletion-policy.md), [computer-use.md](computer-use.md) |
| Publications | Documents a person publishes at a link, with optional password or sign-in gate and expiry | Postgres and object storage | Whoever has the link. A published page may embed players from YouTube (`youtube-nocookie.com`, `youtube.com`), Vimeo, Spotify and SoundCloud; a viewer's browser then contacts those sites | [publishing.md](publishing.md), `backend/src/modules/publications/publications.shared.ts` (`FRAME_SOURCES`) |
| Skills and workflows imported by a person | A skill or workflow a person imports from a GitHub address | Postgres | GitHub (`raw.githubusercontent.com`), from the server, when the person asks | `backend/src/modules/workflows/workflows.skillImport.ts` |
| Audit log | Chat title, email, model, cost, and events for publications, organisations, uploads and exports | Postgres | No | `backend/src/lib/audit.ts`, [audit-log.md](audit-log.md) |
| Organisations and sharing | Memberships, roles, sharing grants | Postgres | No | [organizations.md](organizations.md) |
| Email | Sign-up confirmation, password reset and invitation messages, sent by GoTrue | The operator's SMTP service (`GOTRUE_SMTP_*`; local Compose uses Mailpit, which sends nothing) | The operator's mail provider | `docker-compose.yml` |
| Server logs | Errors and operational events; IP addresses for rate limiting (in memory) | The operator's hosts | No (error reports: above) | `backend/src/app.ts` (rate limiter key), `backend/src/lib/log.ts`, `backend/src/lib/safeError.ts` (redacted error categories in logs) |
| Backups | Database copies | Wherever the operator keeps them | Operator's choice | [deletion-policy.md](deletion-policy.md), [recovery-drill.md](recovery-drill.md) |
| Word add-in | The same account, documents and chat content as the web app; the add-in's own error reporting (same default as above) | Same server | Same as the web app | `word-addin/src/taskpane/lib/errorReporting.ts` |
| Phone app | A shell that loads the operator's site; it holds the same cookies and browser storage as the site, stores files the person saves, and keeps on-device speech models. It asks for the microphone (dictation, voice mode), the camera (scanning a document) and the photo library (attaching or saving a picture), each only when used | The device | Speech models come from Hugging Face (above); otherwise only the operator's server | `mobile/capacitor.config.ts`, `mobile/scripts/ios-project.mjs` (usage descriptions), `mobile/plugins/` |

## Chat between people (off by default)

Person-to-person chat is not shipped: no chat client exists on `main`, and the
identity bridge is off unless `MATRIX_IDENTITY_ENABLED=true`
(`backend/src/lib/matrixIdentityConfig.ts`, [matrix-identity.md](matrix-identity.md)).
When an operator turns it on, each person gets an account on the operator's
Matrix homeserver with a random localpart.

What a chat-server operator (this one, and any other server a conversation
federates with) **can** see, because Matrix keeps it outside the encryption:

- who is in which room, who talks to whom, and when (room membership and
  event metadata, timestamps, sizes);
- each account's devices and their public keys, display names and avatars;
- room names, topics and other room state, which Matrix does not encrypt;
- addresses: the account ids, server names, and the IP addresses that
  connect to that server.

What it **cannot** see: the content of end-to-end encrypted messages and
attachments. Homeservers store only ciphertext; the keys stay on people's
devices, and server key backup is disabled by design (mission invariant).

The bridge itself keeps, per account, the random localpart, the server name,
a lifecycle state and timestamps (`public.matrix_accounts`); it never holds a
person's Matrix access token, devices or keys
([matrix-identity.md](matrix-identity.md)). Finding colleagues reads display
names and emails of members of an organisation the caller belongs to
(`backend/src/modules/matrix-identity/matrixIdentity.contacts.ts`).

## Deletion

What account deletion erases, and what it does not, is in
[deletion-policy.md](deletion-policy.md) ("What deletion does today"). In
short: the app's own rows, documents and memory go with the account; the
model's conversation store, citation snapshots, workstation files and backups
do not today; recipients' devices and other servers keep chat messages they
received; and a homeserver operator can reactivate an erased chat account.

## Not checked

- What each model, search or speech provider keeps: governed by the
  operator's contract with that provider.
- The Mac app (`desktop/`), beyond the shell's configuration; the phone app's
  native plugins were read for network hosts and permissions only.
- Every route that logs to the console in production: the logging helpers
  redact errors (`backend/src/lib/safeError.ts`), but individual call sites
  were not audited for this page.
- Retention periods for server logs and backups: set by the operator
  (`PUBLIC_SITE_RETENTION` prints their words on the deletion page).

## How the sweep was done

On 2026-12-12, every `http(s)://host` literal in the production sources of
`frontend/src`, `word-addin/src`, `backend/src`, `mobile/plugins`,
`mobile/scripts`, `mobile/www` and `mobile/capacitor.config.ts` was listed
and each host that is not an example, a test fixture or a schema namespace
was traced to its use. Hosts that appear only as allow-list or block-list
entries (`metadata.google.internal`, the Google, Slack and GitHub OAuth and
API hosts a connector uses once a person connects it), documentation
comments (`models.dev`), preset templates' source links, and the default
site address (`choir-ip.com`, the phone shell's build-time default) send
nothing by themselves.
