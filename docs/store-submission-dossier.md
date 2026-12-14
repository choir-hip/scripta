# Scripta — App Store & Google Play Submission & Export Compliance Dossier

- **Station:** Mission 21, S10 ([goals/mission-21-group-chat.md](../goals/mission-21-group-chat.md))
- **Source of truth:** [app-store-readiness.md](app-store-readiness.md), [privacy-inventory.md](privacy-inventory.md), [deletion-policy.md](deletion-policy.md), [public-pages.md](public-pages.md), [renaming.md](renaming.md)
- **Repository Baseline:** `fbeba94348d1a1521cdb3f52fe3fdebcd7b3f015` (`main`, 2026-12-13)
- **Current Status:** Documentation and evidence assembly **only**. Zero external accounts, store records, App IDs, certificates, push keys, or domains have been registered, purchased, or created.
- **Pre-Audit Wording Constraint:** All user-facing store listing copy and metadata MUST contain **zero** `"post-quantum"` or `"quantum"` claims until an independent cryptographic audit completes and signs off.

---

## 1. Export Compliance (US BIS EAR & French Encryption Declaration)

### 1.1 Exact Inventory of Non-Exempt Cryptographic Algorithms

Once Station S7 bundles the encrypted chat client and native cryptography library into the signed mobile binary (`mobile/`), the distributed application uses non-exempt encryption beyond standard operating-system HTTPS/TLS transport security. Every algorithm verified in the repository:

| Algorithm | Standard / Primitive | Purpose in System | Where Implemented |
|---|---|---|---|
| **ML-KEM-768** | FIPS 203 (`ml-kem =0.3.7`) | Hybrid key encapsulation for Olm session setup (`x.olm-mlkem768.v3` / `x.mlkem768`) | [kem.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/kem.rs), `packages/matrix-crypto/glue/` |
| **X25519 (Curve25519)** | RFC 7748 (`vodozemac =0.12.0`) | Triple Diffie-Hellman in hybrid session setup + Olm Double Ratchet | [lib.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/lib.rs), `packages/matrix-crypto/patches/sdk/` |
| **Ed25519** | RFC 8032 (`vodozemac =0.12.0`) | Device key, signed prekey, and cross-signing identity signatures (`master`, `self-signing`, `user-signing`) | [lib.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/lib.rs), `packages/matrix-crypto/` |
| **AES-256-CBC** | FIPS 197 (`vodozemac =0.12.0`) | Symmetric payload encryption inside Olm v4 (`x.olm-mlkem768.v3`) and Megolm v1 (`x.megolm.v1.aes-sha2.olm-mlkem768`) | `vodozemac` via `packages/pqolm/` & `packages/matrix-crypto/` |
| **AES-256-GCM** | NIST SP 800-38D (WebCrypto / RustCrypto / Node `crypto`) | At-rest sealing of browser driver storage (`SealedDriverStorage` with hashed-key AAD), Rust store pickling (`matrix-sdk-crypto`), backend re-auth secrets, and agent device state | [sealed-storage.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/chat-crypto/src/sealed-storage.ts), [matrixIdentity.secrets.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/matrix-identity/matrixIdentity.secrets.ts), [agentThreads.sealedStore.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/agent-threads/agentThreads.sealedStore.ts) |
| **HMAC-SHA-256** | RFC 2104 / FIPS 198-1 | Olm v4 32-byte message authentication tags, Megolm authentication, and sealed storage key/replay-digest MACs | `packages/pqolm/SPEC.md`, [sealed-storage.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/chat-crypto/src/sealed-storage.ts) |
| **HKDF-SHA-256** | RFC 5869 (`hkdf 0.13`, WebCrypto, Node `crypto`) | Hybrid handshake root/chain key derivation, browser driver storage key derivation, and agent sealed-store key derivation | [schedule.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/schedule.rs), [sealed-storage.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/chat-crypto/src/sealed-storage.ts), [agentThreads.sealedStore.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/agent-threads/agentThreads.sealedStore.ts) |
| **SHA-256** | FIPS 180-4 (`sha2 0.11`) | Handshake transcript digests (`PQPK_B`, `CT`), replay set entries `SHA256(EK_A \|\| CT)`, URL/credential hashes, speech-model manifest checks | [schedule.rs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/pqolm/src/schedule.rs), [20261213_01_agent_threads.sql](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/migrations/20261213_01_agent_threads.sql) |
| **ECDSA P-256 (`ES256`)** *(server-side only)* | FIPS 186-5 (`node:crypto`) | Signs short-lived (60 s) `org.matrix.login.jwt` login tokens on the backend bridge | [matrixIdentity.tokens.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/backend/src/modules/matrix-identity/matrixIdentity.tokens.ts) |

### 1.2 `ITSAppUsesNonExemptEncryption` Rationale & Repo Status

- **Required Apple declaration:** `ITSAppUsesNonExemptEncryption = true` (`YES`) in the iOS/Mac Catalyst `Info.plist`.
- **Rationale:** End-to-end encrypted messaging uses non-standard / custom cryptographic key agreement (`x.olm-mlkem768.v3`, combining X25519 + ML-KEM-768) and application-layer AES-256-CBC / AES-256-GCM / HMAC-SHA-256 encryption outside Apple's standard OS-provided TLS/HTTPS transport exemptions (Category 5 Part 2, ECCN `5D992.c` / mass-market or publicly available encryption).
- **Current repo state (`fbeba943`):** [ios-project.mjs](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/mobile/scripts/ios-project.mjs) and `mobile/scripts/configure-ios.mjs` do **not** yet write `ITSAppUsesNonExemptEncryption` because Station S7 has not yet bundled the chat client into `mobile/`. S7 must add `ITSAppUsesNonExemptEncryption = true` to the generated `Info.plist` before TestFlight / App Store submission.

### 1.3 Owner & Counsel Filing Steps (Blocked Pending Owner Action)

1. **Publicly available / open-source classification check (BIS EAR §740.13(e) TSU vs. §740.17(b)(1) ENC):** Counsel to confirm whether publishing the complete corresponding AGPL-3.0 source repository (`https://github.com/choir-hip/scripta`, not yet created) qualifies under License Exception TSU (with BIS / NSA notification email for publicly available encryption source code) and/or whether the compiled App Store / Google Play binaries require an annual self-classification report / CCATS filing under §740.17(b)(1) for ECCN `5D992.c`.
2. **App Store Connect Export Compliance questionnaire:** Answer **Yes** to using encryption, **No** to relying solely on exempt OS encryption, attach the BIS annual self-classification / ERN or CCATS reference as advised by counsel, and set `ITSAppUsesNonExemptEncryption = YES` in `Info.plist`.
3. **French Encryption Declaration (ANSSI):** Prior to making the app available on the French App Store or Google Play storefront, submit the cryptographic declaration under Article 30 of LCEN / Decree 2007-663 (or exclude France in storefront availability until filed and acknowledged).

---

## 2. Apple Privacy Nutrition Label & Google Play Data Safety Matrix

Derived strictly from [privacy-inventory.md](privacy-inventory.md), [deletion-policy.md](deletion-policy.md), and the inspected backend/frontend/mobile sources. Each deployment is self-hosted by an organisation ("the operator"); below reflects the software's real behaviour including **default-on** third-party flows.

### 2.1 Truthful Data Flow Facts from Code

1. **Account & Identity:** GoTrue (`auth` schema) stores email, password hash, MFA factors, and sessions; `public.user_profiles` stores display name, organisation, jurisdiction, practice setting, and professional title; `public.matrix_accounts` stores a random `p…` localpart (`^p[a-z2-7]{20}$`), server name, and lifecycle state (never Matrix access tokens, devices, or private keys).
2. **Zero Server Plaintext Access to E2EE Chat:** Federated person-to-person chat rooms (`x.megolm.v1.aes-sha2.olm-mlkem768`) store **ciphertext only** on homeservers; keys remain on user devices and server-side key backup is disabled by design.
3. **Chat Metadata Seen by Homeserver Operator:** Matrix protocol metadata remains unencrypted on homeservers: room membership, who communicates with whom and when (timestamps, sizes), device lists and public keys, room names/topics, user/server IDs, IP addresses connecting to the homeserver, and `x.agent.grant` / `x.agent.principal` authorization state events.
4. **Assistant AI & Documents (Separate from E2EE Chat):** Uploaded documents, extracted text, assistant prompts/answers, and Pi Durable transcripts reside in the operator's Postgres/S3-compatible storage and are transmitted to whichever model/search/speech provider the operator (or user with personal API keys) configures.
5. **User-Submitted Safety Reports (`backend/src/modules/safety/safety.reports.ts`):** When a user explicitly submits a report (`POST /safety/reports`), the operator's database stores `reporter_user_id`, `target_kind`, `room_id`, `event_id`, `reported_matrix_user_id`, `reported_server_name`, `reason`, free-text `details`, and—**only if the user explicitly opts in**—a `franked_payload` decrypted snippet (capped at 8,192 bytes) routed to the operator's human review queue. `safety_blocks` and `user_terms_acceptances` store block targets and accepted terms versions.
6. **Crash & Error Diagnostics (Default-On Sentry — Open Decision `D-SENTRY-DEFAULT`):** Unless `SENTRY_DISABLED=true` or a self-hosted DSN is configured, `frontend/src/shared/lib/sentryEvent.ts` (`MIKE_SENTRY_DSN`), the backend, and the Word add-in send scrubbed error events (source paths, line numbers, release, environment, operation labels, bounded error codes, UUID correlation IDs; URLs, headers, bodies, user objects, breadcrumbs, and error messages stripped) to the maintainers' US Sentry account (`mike-xp`). Browser reports route through `/monitoring` (`frontend/src/app/lib/sentryTunnel.ts`), stripping visitor cookies/headers/IP so Sentry sees the operator server's IP; the Word add-in posts directly.
7. **Other Default Network Requests & Mobile Permissions:**
   - **PDF standard fonts:** `unpkg.com` when rendering PDFs using standard fonts (`highlightQuote.ts`).
   - **On-device speech models:** Hugging Face (`VoiceModels.swift`, `ModelPack.java`) + jsDelivr (`cdn.jsdelivr.net` for web ONNX Runtime) **only when the user enables speech**; `NSSpeechRecognitionUsageDescription` explicitly states voice recordings stay on device.
   - **Web fallback error page (`global-error.tsx`):** Google Fonts only on last-resort error screens.
   - **External embeds (`x.artifact.embed`):** Click-to-load only (`referrerpolicy="no-referrer"`, zero requests on arrival).
   - **Mobile permissions (`mobile/scripts/ios-project.mjs`):** Microphone, On-device Speech Recognition, Camera, and Photo Library (read/add), each requested only upon user action.

### 2.2 Apple App Store Privacy Nutrition Label Draft

| Category | Data Type | Collected? | Linked to Identity? | Used for Tracking? | Purpose(s) | Notes / Code Basis |
|---|---|---|---|---|---|---|
| **Contact Info** | Email Address | **Yes** | **Yes** | No | App Functionality | Sign-in, password/MFA/reset notices (`auth` schema, `user_profiles`). |
| **Contact Info** | Name | **Yes** | **Yes** | No | App Functionality | Display name in `user_profiles` and colleague picker. |
| **User Content** | Emails or Text Messages | **Yes** *(Assistant AI & optional Safety Reports)* | **Yes** | No | App Functionality | Assistant chats & documents on operator server; E2EE person-to-person messages are **never** readable by the server, **except** optional user-selected decrypted `franked_payload` on abuse reports (`safety.reports.ts`). |
| **User Content** | Photos or Videos / Audio Data / Other User Content | **Yes** *(when user attaches/records/uploads)* | **Yes** | No | App Functionality | Uploaded files (`documents/`), photo/camera attachments (`NSPhotoLibrary*`, `NSCamera*`); voice dictation audio stays on device for on-device speech or goes to operator-configured speech endpoint if server speech is enabled. |
| **Identifiers** | User ID | **Yes** | **Yes** | No | App Functionality | App UUID (`auth.users`) and random Matrix localpart `^p[a-z2-7]{20}$` (`matrix_accounts`). |
| **Identifiers** | Device ID | **Yes** *(Matrix device ID)* | **Yes** | No | App Functionality | Matrix E2EE device identifier & public keys stored on homeserver. |
| **Diagnostics** | Crash Data / Other Diagnostic Data | **Yes** *(by default unless operator sets `SENTRY_DISABLED=true`)* | **No** *(correlation UUIDs only unlinkable outside install)* | No | App Functionality | Scrubbed stack traces & error codes sent via `/monitoring` tunnel (`sentryTunnel.ts`) to Sentry (`mike-xp`, US) unless disabled/redirected by operator. |
| **Usage Data** | Other Usage Data (Audit & Chat Metadata) | **Yes** | **Yes** | No | App Functionality / Security | Operator audit log (`audit.ts`) and Matrix homeserver metadata (room membership, timestamps, sizes). |
| **Financial / Location / Browsing / Search History / Advertising** | — | **No** | — | No | — | No ads, no analytics cookies, no third-party ad SDKs, no IAP. |

### 2.3 Google Play Data Safety Matrix Draft

| Data Category / Type | Collected | Shared with Third Parties | Optional vs. Required | Purpose | Ephemeral / Encrypted in Transit / User Can Request Deletion |
|---|---|---|---|---|---|
| **Personal info — Name, Email address, User IDs** | Yes | No *(unless operator configures Google SSO or external SMTP/LLM)* | Required for account | App functionality, Account management | Encrypted in transit (HTTPS); deletion supported in-app & via `/delete-account` (with documented exceptions). |
| **Messages — Other in-app messages** | Yes *(Assistant AI; E2EE chat is ciphertext-only on homeservers; optional opt-in safety report snippets)* | Yes *(Assistant prompts go to operator-configured LLM provider; E2EE messages are never sent to maintainers)* | Optional / Feature-driven | App functionality; Safety/Moderation (when reported) | Encrypted in transit; E2EE end-to-end encrypted on device. |
| **Files and docs / Photos and videos / Audio** | Yes *(user-initiated uploads, attachments, dictation)* | Operator-configured storage/model providers only | Optional | App functionality | Encrypted in transit; on-device speech packs fetched from Hugging Face on first use (no user audio sent). |
| **App info and performance — Crash logs, Diagnostics** | Yes *(default-on Sentry)* | **Yes** *(Maintainers' US Sentry org `mike-xp`, unless operator sets `SENTRY_DISABLED=true` or self-hosts)* | Collected automatically when default enabled | App functionality (debugging/reliability) | Encrypted in transit; scrubbed of URLs/headers/bodies/PII; server IP seen via `/monitoring` tunnel. |
| **Device or other IDs** | Yes *(Matrix E2EE device ID)* | Federated Matrix homeservers chosen by room members | Required for E2EE chat | App functionality, Security | Encrypted in transit; removed on account deletion (subject to Matrix federation semantics). |
| **Data sold or used for advertising** | **No** | **No** | — | — | None. |

---

## 3. App Review Notes (Apple & Google Play)

> **Draft Reviewer Briefing (to attach in App Store Connect / Play Console once S7 & S9/deploy gates are satisfied)**

### 3.1 Positioning & Guideline 3.1.3 / 4.8 Compliance

- **Self-Hosted Enterprise / Client-Engagement Posture (Guideline 3.1.3):** Scripta is a client application for organisations running their own private, self-hosted server and federated Matrix homeserver for internal staff and engaged clients. There is no public consumer chat service, no public room or user directory, and no in-app purchase or call-to-purchase. Accounts are provisioned by the organisation (`GOTRUE_DISABLE_SIGNUP=true` in production). *(Owner & counsel must confirm this 3.1.3 reading prior to submission.)*
- **Sign-In Parity (Guideline 4.8):** Verified across `/login`, `/signup`, and `/login/sso` (`frontend/src/app/login/page.tsx`, `signup/page.tsx`, `frontend/src/app/components/auth/GoogleAuthButton.tsx`): `GOOGLE_AUTH_ENABLED = false`. Only organisation-managed email/password and enterprise SSO are presented. Because no consumer third-party social login is offered, Sign in with Apple parity is not triggered (S7 mobile sign-in must maintain this rule and include a server URL selector without defaulting strangers to an internal server). *(Owner confirmation open.)*

### 3.2 Guideline 1.2 — User-Generated Content (UGC) & Moderation

Because person-to-person rooms use end-to-end encryption (`x.megolm.v1.aes-sha2.olm-mlkem768`), the server operator cannot scan message content in transit. Abuse mitigation relies on four controls built into backend `/safety/*` (`backend/src/modules/safety/`) and web chat UI (with S7 implementing matching native mobile views):

1. **Consent before contact:** There is no public directory and no auto-joining. Every new DM or group invite renders an explicit Accept/Decline gate (`InviteCard`) before any message can be read or sent.
2. **In-app Terms of Use gate:** Interactive chat rooms are blocked behind `TermsAcceptanceGate` (`GET /safety/terms`, `POST /safety/terms/accept`) linking to public `/terms` and `/privacy`, which state zero tolerance for objectionable content or abusive users.
3. **In-app Content & User Reporting:** Users can report any message, room member, embedded artifact, or refused event (`POST /safety/reports`) with an explicit opt-in toggle to attach a decrypted `frankedPayload` snippet (never attached automatically) routed to the operator's human review queue (`GET/PATCH /safety/review-queue`). *(Owner gate: configure `SAFETY_REVIEWER_USER_IDS` / `SAFETY_REVIEWER_EMAILS` / `SAFETY_OPERATOR_ORG_ID` and review SLA.)*
4. **Immediate Blocking & Mute:** Users can block any Matrix user or federated server (`POST /safety/blocks`, synced with `m.ignored_user_list`), immediately hiding messages, embeds, and invites from that user or server, and can mute or leave rooms.

### 3.3 Guideline 2.5.2 / 4.2 — Bundled Binary Requirement (CRITICAL PRE-SUBMISSION BLOCKER)

- **Current repo state (`fbeba943`):** [capacitor.config.ts](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/mobile/capacitor.config.ts) currently runs as a Capacitor wrapper pointing `server.url` at `APP_SERVER_URL` (`https://choir-ip.com` fallback).
- **Mandatory S7 requirement before submission:** Submitting a thin WebView wrapper risks rejection under **App Store Guidelines 2.5.2 (executable code downloaded from server) and 4.2 (minimum functionality)**, and violates the cryptographic trust boundary (keeping E2EE code and keys inside the signed binary). Station **S7** MUST bundle the React chat UI and native Rust+SQLite crypto library inside the signed binary, add the server-selection screen, and implement content-free APNs/FCM push before any store build is submitted.

### 3.4 Guideline 5.1.1(v) — Truthful Account Deletion

- **In-app deletion:** Available inside Settings (`Delete account`), requiring MFA if enrolled and organisation admin transfer if sole admin, and mirrored on the public web page `/delete-account` (`frontend/src/app/(public)/delete-account/page.tsx`) for Google Play's external web deletion URL requirement.
- **Deletion execution & truthful disclosure ([deletion-policy.md](deletion-policy.md)):**
  - Closes the user's Matrix chat account **first** (`matrixIdentity.deactivate.ts`: revokes devices/keys, deactivates with erase, leaves an owner-less tombstone row to prevent random `p…` localpart reuse) and deactivates owned agent principals.
  - Deletes app account, profile, documents, memory, and audit log entries.
  - **Truthfully states limits in-app and at `/delete-account`:** Recipients' devices and other federated homeservers keep encrypted copies already received; backups retain data until expiry; model conversation transcripts in Pi Durable / citation snapshots are not yet automatically purged; and a homeserver admin technically retains the ability to reactivate a deactivated Matrix account.

### 3.5 App Review Demo Accounts Template (Blocked on `D-DEPLOY`)

> *Do not populate or submit until the owner authorizes a reachable review/staging server (`D-DEPLOY`).*
>
> - **Server URL:** `https://<owner-approved-review-domain>` (with `PUBLIC_SITE_ENABLED=true`, `GOTRUE_DISABLE_SIGNUP=true`, `MATRIX_IDENTITY_ENABLED=true`, and proxy password gate removed for public/app routes).
> - **Account 1 (Primary Reviewer):** `<reviewer-1@example>` / `<generated-password>` (pre-provisioned on Home A, MFA disabled or TOTP seed supplied).
> - **Account 2 (Federation / Chat Peer):** `<reviewer-2@example>` / `<generated-password>` (pre-provisioned on Home A or Home B so reviewer can test invite acceptance, E2EE DM/group chat, emoji SAS verification, report, and block).

---

## 4. Age Rating Questionnaire Draft

Draft answers for Apple App Store Connect and Google Play IARC questionnaires:

| Question / Descriptor | Draft Answer | Rationale from Codebase |
|---|---|---|
| Violence (cartoon, realistic, prolonged) | **None** | Productivity / legal & knowledge-work AI + private team messaging. |
| Sexual content, nudity, profanity, horror, gambling, drugs/alcohol/tobacco | **None** | No such content generated or curated by the app. |
| **User-Generated Content (UGC) / Messaging** | **Yes** | Users exchange text messages and links inside private 1:1 and group rooms; mitigated via invite-only consent, Terms gate, user/server blocking, and human review queue. |
| **Unrestricted Web Access** | **Yes** *(verify Apple rating impact)* | `x.artifact.embed` cards can carry external `https://` URLs opened by user click (`originPolicy.ts`, `EmbedCard`), and open interactive HTML publications render in sandboxed opaque-origin iframes (`sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"`). |
| **Expected Store Rating** | **17+** (Apple if Unrestricted Web Access = Yes) / **12+ or Teen** (Google Play / IARC with UGC) | Apple's questionnaire typically sets **17+** when "Unrestricted Web Access" is marked Yes. If owner wishes to target **12+**, S7/policy must evaluate restricting external URL opening via `SFSafariViewController` / link-out disclosures per Apple's updated age-rating guidance. Confirm with counsel before submission. |

---

## 5. Store Listing Draft Copy (Self-Hosting Posture)

> **Compliance check:** Every line below is strictly compliant with the pre-audit wording ban — **zero** occurrences of `"post-quantum"`, `"quantum"`, `"PQ"`, or unverified strength claims, and **zero** hardcoded literal former product names.

### 5.1 Short Description / Subtitle

- **Apple Subtitle (29 / 30 chars):** `Private team & AI workspace`
- **Google Play Short Description (78 / 80 chars):** `Self-hosted AI workspace and end-to-end encrypted team chat for your org.`

### 5.2 Full Description Draft

> **Scripta** is an AI workspace and private messaging client built for organisations that run their own server and work closely with clients.
>
> **Designed for self-hosted organisations**
> - Connect directly to your organisation's own server—there is no central consumer chat directory or public server for strangers.
> - Accounts are issued and managed by your organisation's administrator.
>
> **End-to-end encrypted team & client rooms**
> - Communicate in 1:1 direct messages and private group rooms with end-to-end encryption where keys remain on your devices.
> - Federate selectively between known organisation servers without exposing message content to server operators.
> - Approve invitations before anyone can message you, verify your own devices with emoji verification, and receive immediate warnings if a contact's security key changes.
> - Report abusive behaviour or block users and federated servers directly inside the app.
>
> **Structured AI artifacts, clearly attributed**
> - Invite your private AI assistant to deliver documents, images, media, and interactive previews to a room only when you grant permission.
> - AI-generated artifacts are always clearly attributed to their author's assistant, while human conversations stay strictly private from automated participants.
>
> **Research, documents, and voice**
> - Upload and review documents, run research workflows, and use on-device speech dictation configured for your organisation's deployment.
>
> *Note: Requires access to an organisation-hosted Scripta server.*

### 5.3 Privacy & Security Card Summary (Store Copy)

> Message contents in person-to-person chat rooms are end-to-end encrypted using keys held on your devices; the homeserver stores ciphertext only and server-side key backup is turned off. Server operators can still see routing metadata such as room membership, device lists, room names, and connection timestamps. See your organisation's Privacy Policy (`/privacy`) for details on AI providers, optional diagnostics, and deletion limits.

---

## 6. AGPL-3.0 & Third-Party Notice Counsel Checklist (`D-LICENCE`)

Source evidence: [THIRD-PARTY-NOTICES.txt](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/chat-crypto/release/THIRD-PARTY-NOTICES.txt) (529,633 bytes, 10,130 lines, generated inside the pinned release container) and [app-store-readiness.md](app-store-readiness.md) §4.

### 6.1 Verified Crate & Licence Inventory (WASM Release Graph)

- **Combined work licence:** `AGPL-3.0-only` (linking first-party `pqolm`, `hybrid-olm-glue`, and `hybrid-crypto-wasm` with Apache-2.0 `matrix-rust-sdk` / `matrix-sdk-crypto-wasm`).
- **Crate counts:**
  - **211** crates from the Cargo graph linked into `matrix_sdk_crypto_wasm_bg.wasm`.
  - **73** Cargo crates used at build time only (proc-macros, build scripts).
  - **21** Rust standard library / toolchain-vendored crates (`rustc 1.99.1 (58cf8f9c3 2026-10-13)`).
- **Web serving status:** The web app already serves `/licences/chat-crypto/THIRD-PARTY-NOTICES.txt`, `LICENSE.txt`, and `NOTICE.txt` alongside every build (`docs/chat-client.md`); linking to them from the chat Help UI remains to be wired.

### 6.2 Open Legal Questions for Counsel

1. **App Store / Google Play ToS vs. AGPL-3.0-only distribution (`D-LICENCE`):** Confirm whether distributing an `AGPL-3.0-only` combined binary through Apple App Store (DRM/FairPlay & App Store standard EULA terms) and Google Play is legally acceptable to the owner, or whether first-party crypto crates (`pqolm`, `hybrid-olm-glue`, `hybrid-crypto-wasm`) require dual-licensing / relicensing prior to S7/S10 binary distribution.
2. **AGPL-3.0 §13 Corresponding Source Offer:** The brand configuration `sourceUrl` (`https://github.com/choir-hip/scripta` in [brand.json](/Users/wiz/.t3/worktrees/mike/t3-4fa2498b-945b68c2689f61d8/packages/brand/brand.json)) **does not exist yet**. Counsel must verify the exact source-offer wording and ensure the repository URL is live and serving exact tagged release source before distributing any web or mobile build referencing it.
3. **31 Cargo crates shipping no upstream licence file:** `THIRD-PARTY-NOTICES.txt` §2 flags **16 linked crates** (including `ruma` 0.18.0, `ruma-client-api`, `ruma-common`, `ruma-events`, `ruma-identifiers-validation`, `eyeball` 0.8.8, `eyeball-im` 0.9.1, `readlock` 0.1.11, `readlock-tokio` 0.1.6, `matrix-pickle` 0.2.3, `cms` 0.2.3, `decancer` 4.0.0, `gloo-timers`, `gloo-utils`, `matrix_indexed_db_futures`, `wasm_evt_listener`) and **15 build-time crates** whose published crate tarballs omit a `LICENSE` file. Counsel to advise whether declaring their SPDX identifiers and sources in `THIRD-PARTY-NOTICES.txt` satisfies binary redistribution notices or whether fetched upstream licence texts must be bundled.
4. **MPL-2.0 / MPL-2.0+ crates (7 linked):** `as_variant`, `eyeball`, `eyeball-im`, `imbl`, `imbl-sized-chunks`, `readlock`, `readlock-tokio` carry weak file-level copyleft (`MPL-2.0` / `MPL-2.0+`) requiring source availability notices under MPL-2.0 §3.2.
5. **Rust stdlib & legacy slash-SPDX crates:** `dlmalloc` 0.2.14 and `rustc-demangle` 0.1.28 declare `MIT/Apache-2.0`; `compiler_builtins` includes `Apache-2.0 WITH LLVM-exception` alongside `MIT`. Counsel to confirm toolchain licence text inclusion suffices.
6. **S3.8 / S7 Native FFI Notice Generation:** Once Station S3.8/S7 introduces native iOS/Android FFI binaries (`matrix-sdk-crypto-ffi` + `sqlite`), generate an equivalent `THIRD-PARTY-NOTICES` artifact for the native mobile targets and bundle it inside the app's About / Licences screen.

---

## 7. Owner Gate Checklist (Explicitly Blocked Pending Owner Action)

Every item below requires an explicit decision, external registration, or spend by the owner and **must not** be executed autonomously by an agent:

| Gate ID | Action Required | Current Repository State (`fbeba943`) |
|---|---|---|
| **`D-DEPLOY` (Staging & Review Infra)** | Authorize staging Matrix homeserver deployment (S9), open staging Caddy proxy gate for public pages (`/`, `/privacy`, `/terms`, `/contact`, `/delete-account`), and provision 2 reachable App Review demo accounts. | Staging proxy still gated behind `infra/node-a/gate.nix`; no staging Matrix homeserver deployed. |
| **`D-NAME` (Permanent Bindings)** | Lock final product name, domain (`choir-ip.com` current), create `https://github.com/choir-hip/scripta`, replace `frontend/public/link-image.jpg` old wordmark, choose a **name-free** `urlScheme` (replacing placeholder `scripta`), and lock `mobile.appId` (`news.choir.scripta` placeholder) before setting `identifierStatus: "published"`. | `brand.json` has `"identifierStatus": "placeholder"`, `"mobile.appId": "news.choir.scripta"`, `"urlScheme": "scripta"`; GitHub repo does not exist yet. |
| **Developer Accounts & Signing** | Enroll / confirm Apple Developer Program & Google Play Console accounts; create App IDs, distribution certificates, provisioning profiles, and Android upload/app-signing keystore. | None created (`0` store records). |
| **Push & Associated Domains** | Provision APNs auth key / topic (`news.choir.scripta` or final ID), FCM project/credentials, and publish `apple-app-site-association` on final domain. | Not started (belongs to S7 + owner accounts). |
| **Independent Crypto Audit** | Engage and fund an external cryptographic auditor to review `docs/security/mission-21-crypto-audit-dossier.md`, `packages/pqolm/`, `packages/matrix-crypto/`, and S6 isolation; **keep `"post-quantum"` / `"quantum"` out of all user-facing text until written audit sign-off**. | Not started; pre-audit dossier assembled in S10. |
| **Legal & Policy Sign-Off (`D-LICENCE`, Public Pages)** | (1) Confirm AGPL-3.0 store distribution (`D-LICENCE`) and `THIRD-PARTY-NOTICES` sufficiency; (2) File US BIS EAR & French ANSSI encryption declarations; (3) Review/approve `/privacy`, `/terms`, `/delete-account`, and accept the 9 operator commitments in [public-pages.md](public-pages.md), then set `PUBLIC_SITE_LEGAL_DRAFT=false`; (4) Set `PUBLIC_SITE_OPERATOR_NAME`, `PUBLIC_SITE_CONTACT_EMAIL`, `PUBLIC_SITE_JURISDICTION`, `PUBLIC_SITE_RETENTION`, `PUBLIC_SITE_URL`, and `PUBLIC_SITE_ENABLED=true`; (5) Confirm App Store 3.1.3 & 4.8 readings. | Public pages built behind `PUBLIC_SITE_ENABLED=false` and `PUBLIC_SITE_LEGAL_DRAFT=true`. |
| **Operational Config Decisions** | (1) Set `GOTRUE_DISABLE_SIGNUP=true` (`D-SIGNUP`) before turning on public landing page; (2) Decide `D-SENTRY-DEFAULT` (keep default-on maintainers' Sentry vs. opt-out); (3) Configure `SAFETY_REVIEWER_USER_IDS` / `SAFETY_REVIEWER_EMAILS` / `SAFETY_OPERATOR_ORG_ID` and SLA; (4) Choose outbound email sender (`D-EMAIL-SENDER`) if identity resets are enabled; (5) Finalize `D-TRUST-RULE` ambiguity 10, `D-RECOVERY`, and `S6 O1–O17`. | Running on conservative defaults; `D-EMAIL-SENDER` unset (resets fail closed). |
| **Engineering Prerequisites** | Complete Stations **S3.7g**, **S3.8 / N1** (native SQLite crypto), **S3.9** (rebase rehearsal), **S6 E1** (two-home agent E2E), **S7** (bundled signed mobile app + `ITSAppUsesNonExemptEncryption = true` + server selector + native safety UI + push), and **S9** (two-home staging federation & org onboarding/offboarding) before store submission. | Web client & backend modules landed behind flags; mobile bundled crypto & staging proof pending. |
