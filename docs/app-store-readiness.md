# App Store and Google Play readiness checklist

This page tracks everything that must be true before the mobile app is
submitted to the App Store or Google Play. It belongs to Mission 21
([goals/mission-21-group-chat.md](../goals/mission-21-group-chat.md),
stations S7, S8 and S10) and is updated in place as items move.

Nothing on this page has been submitted, registered or bought. No store
record, final bundle identifier, Android application id, associated domain,
push topic or rename exists, and none is created until the owner signs off on
each permanent binding; the name itself was set on 2026-12-11 and may change
again (see below).

## The owner's ruling (2026-12-11)

> Another task we should add for the orchestrator is an app store readiness
> checklist. Currently choir-ip.com is showing the password gate for Mike. In
> addition to renaming Mike, we will make a landing page, do all the App Store
> requirements (privacy policy etc) and note that we are positioning for a
> self-hosting posture (I'm building this for my org; and for consulting with
> clients. Not looking to host randos chats. But would like federated chat
> between servers and clients)

## The name (owner ruling, 2026-12-11)

> Rename it to "scripta" — but we may rename again so more than the rename we
> should have scripts and runbook for renaming.

The product name is Scripta, and it may change again. The rename is being
built as a repeatable operation with a runbook ([renaming.md](renaming.md),
written by mission station S11). The runbook separates what a script can
rename safely from what is permanent or costly once it exists outside this
repository: the App Store bundle identifier, the Play application id, the
push topic, associated domains, OAuth registrations and the domain itself.
Because the name may change again, none of those permanent bindings is
created by this ruling; each still needs the owner's explicit sign-off.

Further rulings on 2026-12-12:

> Scripta capitalized as name in ui

> domain (currently): choir-ip.com github should be choir-hip/scripta. and
> bundle id news.choir.scripta

Applied in the repository's brand setting only: the display name is
`Scripta`; `website` is `https://choir-ip.com` ("currently": it may change
with a later name); `sourceUrl` is `https://github.com/choir-hip/scripta`,
a repository that does not exist yet, so the source links are dead until it
does ([renaming.md](renaming.md), section 8); the phone and Mac Catalyst
bundle identifier and Android application id is `news.choir.scripta`, still
marked a placeholder (`identifierStatus`) because no store record exists.
Nothing external was created: no repository, domain record, store record,
App ID or push key.

## Posture: self-hosted, for an organisation and its clients

This is how the product is positioned, and every item below is read against
it:

- **No public consumer chat server.** We do not run a home that strangers
  sign up to. An organisation hosts its own server; a client of ours either
  hosts their own or is given accounts on our organisation's server for the
  length of an engagement.
- **Federation is between known servers.** Chat is federated and end-to-end
  encrypted between servers that have agreed to talk to each other
  (allow-listed federation; no public room or user directory). This is the
  mission's `D-ORG-POLICY` default and stays so.
- **What this means for the store review.** The app is a client for a
  server the user's organisation runs. There is no in-app account sign-up
  for the general public and no in-app purchase: accounts come from the
  organisation. That is the basis for the positioning under App Store
  guideline 3.1.3 (services sold outside the app to organisations) and for
  how guideline 4.8 (sign-in services) applies. Both readings need the
  owner's confirmation and, for 3.1.3, counsel's; they are listed as owner
  acts below, not assumed.
- **What this means for the app.** The sign-in screen must let a person
  point the app at their organisation's server; the default must not send a
  stranger to our own organisation's server as if it were a public service;
  App Review needs a server and demo accounts it can reach.

## Status key

- **Owner act**: only the owner can do it (an account, a purchase, a legal
  decision, a name, a signature).
- **Agent build**: code or documents an agent can produce in this
  repository.
- **Done**, **In progress**, **Not started**, **Blocked on** (what).
- **Not checked** means nobody has looked yet; it is not a claim either way.

## 1. Public web surface

The root of the deployed site currently shows a password gate. Apple and
Google require public pages that load without signing in.

The pages exist in the web app, off by default ([public-pages.md](public-pages.md)):
`PUBLIC_SITE_ENABLED=true` puts the landing page at the root for visitors
without a session; the legal, contact and deletion pages answer at their own
URLs either way. On staging the shared password is enforced by the reverse
proxy (`infra/node-a/staging.nix`, `gate.nix`), outside the app, so the pages
stay behind it until the owner changes that proxy rule; the steps are in
[public-pages.md](public-pages.md). The legal text is a draft, marked so on
the page until `PUBLIC_SITE_LEGAL_DRAFT=false`.

| Item | Needed | Who | Status |
| --- | --- | --- | --- |
| Landing page | A public page at the site root describing the product and the self-hosting posture, replacing the password gate for visitors. The app itself stays behind sign-in. | Agent build (page); owner act (copy approval, final domain, turning it on, opening the proxy gate) | Built, off by default: `/` shows it when `PUBLIC_SITE_ENABLED=true` and the visitor has no session. It says the server is run for the operator's own people and clients, and says accounts come from the operator only when sign-up is closed (`GOTRUE_DISABLE_SIGNUP=true`); sign-up is open by default, and the operator should close it before turning the page on. Station S8. |
| Privacy Policy URL | A public, non-gated page. Must match what the app actually collects and what the deletion policy actually does ([deletion-policy.md](deletion-policy.md)). Must cover chat: what the server operator can see (who talks to whom and when, device lists, room names, addresses) and what it cannot (message content). | Agent build (draft from the code's real behaviour); owner act (legal review and approval, operator facts) | Draft at `/privacy`, written from [privacy-inventory.md](privacy-inventory.md). Marked draft. Names the operator from configuration. It states that, unless the operator turned it off or chose its own service, error reports go to the software makers' Sentry account in the United States, and that Sentry sees the sending address. Open for the owner: whether that default stays on. Station S8. |
| Terms of Use URL | A public page, with the acceptable-use terms the stores require for user-generated content (no tolerance for objectionable content or abusive users). | Agent build (draft); owner act (legal review and approval, governing law) | Draft at `/terms`, marked draft. Reporting is by email to the operator until in-app report and block exist (section 2). Station S8. |
| Support / contact URL | A public page with a working contact. A `/support` route exists in the web app; whether it is reachable without signing in is not checked. | Agent build; owner act (the contact address) | `/contact`, public, shows `PUBLIC_SITE_CONTACT_EMAIL` or says it is not configured. `/support` redirects to `/contact` for both signed-in and signed-out visitors (the dead `/api/support` feedback form was removed). Station S8. |
| Account deletion URL | A public page where a person can request deletion without the app (Google Play requires a web link; Apple requires in-app deletion). Wording must be true: what is erased on this server, what cannot be recalled from other people's devices and other servers, that an operator could reactivate an erased chat account. | Agent build; owner act (approval) | Backend deletion closes the chat account first and the policy page states the limits (landed, off by default). Public page at `/delete-account` (draft): in the app (Settings, Delete account) and by email without it; what is erased; what is not; that an operator can reactivate an erased chat account. The in-app Settings delete-account row and confirmation dialog now match backend deletion (what is and is not erased, chat account closure and reactivation, and what other devices and servers keep) and link to `/delete-account`. Station S8. |
| Operator commitments in the text | The drafts promise, on the operator's behalf: reviewing reports; removing content and warning, suspending or closing accounts; possibly passing reports to other servers and stopping federation with a server that does not act; closing unintended accounts; announcing changes before they apply; answering privacy and deletion requests by email; not knowingly holding children's data; naming providers and transfer safeguards on request; making true, while sign-up is open, that the server is run "for its own people and the clients it works with". The full list is in [public-pages.md](public-pages.md) ("What the text promises"). | Owner act (accept each, or have the text changed) | Open. Station S8. |
| Domain | The pages must live on the final domain. | Owner act (`D-NAME`) | Currently `choir-ip.com` (owner ruling, 2026-12-12; the brand's `website`). The pages use relative links and work on any domain; no new DNS or certificate was created. |

## 2. In-app requirements

| Item | Needed | Who | Status |
| --- | --- | --- | --- |
| In-app account deletion | Reachable inside the app, completes without contacting support. | Agent build | Exists for the app account (not re-checked for this page). Chat account closure on deletion is landed in the backend, off by default. Mobile surface: station S7/S8. |
| Report content | Report a message, a person and an embedded artifact from inside the app, reaching a named human reviewer (guideline 1.2). | Agent build; owner act (who reviews, and the response commitment) | Built in backend (`/safety/reports`, `/safety/review-queue`) and web chat UI (message, member, and embed/refused-line targets, with explicit opt-in for decrypted franked payloads). Open for the owner: name the human reviewer (`SAFETY_REVIEWER_*` / `SAFETY_OPERATOR_ORG_ID`) and response commitment; mobile native UI remains station S7. |
| Block | Block a person and a server; blocked content hidden immediately. | Agent build | Built in backend (`/safety/blocks`) and web chat UI (user and federated server block actions, immediate message/embed/invite hide, `m.ignored_user_list` account-data sync, and unblock management modal). Mobile native UI remains station S7. |
| Filtering objectionable content | The stores expect a method for filtering. With end-to-end encryption the server cannot read content, so the method is consent before contact (nobody reaches a user before they accept), report, block, and removal by the reviewer on report. This reading needs to be stated to App Review. | Agent build (the mechanisms); owner act (accept the reading) | Built for web chat (consent-before-contact invite cards, in-app report with optional franked payload, user/server blocking with immediate hide, and human review queue). Open for the owner: accept and state this reading to App Review. |
| Terms acceptance | The person accepts the terms before using chat. | Agent build | Built in backend (`/safety/terms`, `/safety/terms/accept`) and web chat UI (`TermsAcceptanceGate` blocks interactive chat rooms until accepted, linking to `/terms` and `/privacy`). Mobile native gate remains station S7. |
| Consent before contact | Invites must be accepted; nothing auto-joins. | Agent build | Built in web chat (S5 C5: ordinary invites only, no public directory, explicit `InviteCard` Accept/Decline before join). Mobile native surface remains station S7. |
| Sign-in parity (guideline 4.8) | If the app offers a third-party sign-in, it must offer an equivalent privacy-preserving option. Google sign-in is currently hidden on the web login. With organisation-issued accounts the guideline may not apply; that reading is the owner's to confirm. | Owner act (confirm the reading); agent build (keep parity if any third-party sign-in is shown) | Verified on web: `/login`, `/signup`, and `/login/sso` offer email/password and organisation SSO only (`GOOGLE_AUTH_ENABLED = false`; no un-paired third-party sign-in shown). Not yet checked on mobile; owner confirmation still open. |
| Server selection | The sign-in screen lets a person enter their organisation's server; no default that presents our server as a public service. | Agent build | Built for mobile in `mobile/www/index.html`, `mobile/www/server-select.mjs`, and `mobile/www/offline.html`, with `mobile/capacitor.config.ts` omitting `server.url` by default so it boots the signed local bundle (tested in `mobile/scripts/server-url.test.mjs` and `mobile/scripts/mobile-bundle.test.mjs`; never defaults to `choir-ip.com`). Station S7b. |
| AI disclosure | Where AI-generated artifacts appear in chat they are attributed to the agent, never shown as written by a person. | Agent build | Built in web chat (S6 F1–F3: agent artifacts render via attributed `ArtifactEmbedCard`, agent prose is refused, and manual context sharing to private assistant requires explicit consent + visible room notice). Mobile native UI remains station S7. |

## 3. The app binary

| Item | Needed | Who | Status |
| --- | --- | --- | --- |
| Encryption code inside the signed app | The chat client and its cryptography ship inside the signed binary, not loaded from the server at launch. Today the mobile app is a shell that loads the hosted site, so the server could change what holds the keys; this is also the main review risk (guideline 4.2 / 2.5.2 on apps that are a web view or download code). | Agent build | In progress (S7b landed): `mobile/capacitor.config.ts` omits `server.url` by default so the binary boots from `mobile/www/`, and `mobile/plugins/chat-crypto/` (`@mike/chat-crypto`) provides the single shared native SQLite crypto boundary (`D-MOBILE-STORE`, zero WASM in mobile WebView, failing closed with `native_crypto_unavailable` until the Rust `HybridCryptoFFI` xcframework / `.so` artifacts are linked into the native app build). Stations S3.8, S7b. |
| Push notifications without content | Notifications carry no message text or names; the phone decrypts locally or shows "New message". | Agent build; owner act (Apple and Google push credentials) | In progress (S7b landed): `buildEventIdOnlyPusherConfig` (`event_id_only`), iOS Notification Service Extension (`mobile/ios-extensions/NotificationService/NotificationService.swift`, decrypt-only with `"New message"` fallback), `remote-notification` background mode, and Android data-only handler (`ContentFreePushHandler.kt` + `POST_NOTIFICATIONS`) are implemented and tested. Open for the owner: APNs/FCM accounts, push credentials, and push gateway deploy (`D-DEPLOY`, `D-NAME`). |
| Bundle identifier, application id | Permanent once a store record exists. | Owner act (`D-NAME`) | Chosen: `news.choir.scripta` (owner ruling, 2026-12-12), set as `mobile.appId` in the brand setting and still marked a placeholder until a store record exists. No App ID, record or profile is registered. The Electron Mac app keeps its separate placeholder id, because the Mac Catalyst app now carries `news.choir.scripta` ([renaming.md](renaming.md), section 8). |
| App name, icon, screenshots, description | Store listing content, consistent with the posture above; no "post-quantum" claim before an independent audit. | Owner act (name, approval); agent build (drafts after the name) | Name set (Scripta). Icon, screenshots and description not started. |
| Signing | Developer accounts, certificates and provisioning. | Owner act | Not started. No account is created by an agent. |

## 4. Compliance paperwork

| Item | Needed | Who | Status |
| --- | --- | --- | --- |
| Export compliance | The app uses non-exempt encryption (its own end-to-end encryption, beyond the operating system's). `ITSAppUsesNonExemptEncryption` must be set truthfully and the US export self-classification filed (and the French declaration if distributed there). | Owner act (filing, with counsel); agent build (the dossier of what algorithms are used and where) | Binary flag landed in S7b: `mobile/scripts/ios-project.mjs` (`IOS_ENCRYPTION_COMPLIANCE`) and `mobile/scripts/configure-ios.mjs` write `ITSAppUsesNonExemptEncryption = true` to `Info.plist` (tested in `mobile/scripts/ios-project.test.mjs`). Open for the owner: algorithm/export dossier, US export self-classification, and any French declaration with counsel. Station S10. |
| Privacy nutrition label (Apple) and Data safety form (Google) | Declared from what the app and server actually collect. | Agent build (inventory from the code); owner act (submission) | Not started. Station S10. |
| Age rating | Questionnaire answers; user-generated content and unrestricted web access affect it. | Owner act; agent build (draft answers) | Not started. Station S10. |
| Demo accounts for App Review | Two working accounts on a server App Review can reach, able to chat with each other, with instructions. | Owner act (a reachable server: staging deploy authorisation, `D-DEPLOY`); agent build (accounts and notes once a server exists) | Blocked on staging authorisation. Station S9/S10. |
| Licence (`D-LICENCE`) | The cryptography packages are AGPL; whether distributing AGPL code through the stores is acceptable, and what notices and source offer the app must carry. The checked-in browser module (`packages/chat-crypto/release/`) carries a generated `THIRD-PARTY-NOTICES.txt`, a record of what the crates declare and ship, not a statement that the notice obligations are met: the crates of the Cargo graph linked into the WebAssembly module (211) and those used only to build it (73), each with its version, source and declared licence; the Rust standard library's crates linked from the toolchain (21: `std`, `core`, `alloc`, `compiler_builtins`, the unwinding and panic crates, and the crates.io crates the toolchain vendors, such as `hashbrown`, `dlmalloc`, `memchr` and `miniz_oxide`), listed from the toolchain's own sources, with the Rust project's notice for the library; the licence texts the crates ship; and the AGPL-3.0 text for this repository's crates and the combined work. CI checks it is current. Still for counsel: whether that is all a redistributor must include; 31 crates of the Cargo graph ship no licence file (16 linked, among them `ruma`, `eyeball`, `readlock`, `matrix-pickle`; 15 used only at build time), so no text of their own is reproduced; the standard library's bundled crates and their licences (`dlmalloc` and `rustc-demangle` declare the old `MIT/Apache-2.0` syntax; `compiler_builtins` includes code under `Apache-2.0 WITH LLVM-exception` alongside MIT; the in-tree crates ship no licence file of their own, so their texts are the toolchain's licence files; and the list is the most that is linked, because link-time optimisation drops what the module does not call); the MPL-2.0 crates (`as_variant`, `eyeball`, `eyeball-im`, `imbl`, `imbl-sized-chunks`, `readlock`, `readlock-tokio`) and their source-availability terms; and the AGPL section 13 source offer, whose address does not exist yet. The web app serves the notice with every build, beside the module it describes: `/licences/chat-crypto/THIRD-PARTY-NOTICES.txt`, and the binding's own `/licences/chat-crypto/LICENSE.txt` (upstream's Apache-2.0) and `/licences/chat-crypto/NOTICE.txt`, copied from the release by the same hash-checked step that copies the module (`docs/chat-client.md`). Nothing in the app links to them yet, because no chat screen exists; the chat's help is to link them (the UI package). | Owner act (counsel); agent build (source offer text, the link from the chat's help) | Notices generated and checked (S3.7f) and served by the web app (F2); the legal questions are open. Stations S3.7f, S10. |
| Independent cryptography audit | No "post-quantum" wording anywhere a user can see until an independent audit signs off. The audit dossier is assembled in S10. | Owner act (engage an auditor: spend); agent build (dossier) | Not started. Station S10. |

## 5. Rename cutover

What the owner has set, and what is still open.

| Item | Who | Status |
| --- | --- | --- |
| Final product name (the per-install brand setting already centralises it for web, API and Word add-in) | Owner act | Set to Scripta on 2026-12-11, with the note that it may change again; capitalised `Scripta` in the interface (2026-12-12). Applied in the repository by station S11 with the rename scripts (web, API, Word add-in, phone and Mac app names, sign-in email sender, documentation). |
| Rename scripts and runbook ([renaming.md](renaming.md)) | Agent build | Done: landed by station S11 (`npm run brand:rename`, `brand:sync`, `brand:check`); `brand:rename --app-id` sets the ids and is refused once they are published. |
| Bundle identifier, Android application id | Owner act, then agent build | Chosen `news.choir.scripta` (2026-12-12) and set in the brand setting with `brand:rename --app-id`; still a placeholder until a store record exists. The Electron Mac app keeps `com.yusefmosiah.mike` so it does not collide with the Catalyst app ([renaming.md](renaming.md), section 8). |
| URL scheme | Owner act | Open. The placeholder is `scripta`; the runbook recommends a scheme without the product's name before anything is published. |
| Website, source repository | Owner act | `website` is `https://choir-ip.com` (currently). `sourceUrl` is `https://github.com/choir-hip/scripta`, live as of 2026-12-16 (transferred and renamed from `yusefmosiah/mike`; [renaming.md](renaming.md), section 8). |
| Associated domains, push topic | Owner act, then agent build | Not started. They follow the domain and the bundle id; nothing registered. |
| Store records (App Store Connect, Play Console) | Owner act | Not started; needs accounts. |
| Mobile, desktop and infrastructure identifiers that still carry the old name | Agent build after the name; infrastructure needs the owner's sign-off | Listed by class in [renaming.md](renaming.md), section 3; most are internal names recommended to stay. |
| Protocol labels and key contexts | Already free of any product name; nothing to rename. | Done (checked by tests in the cryptography packages). |

## What is not ready, in one list

1. The web chat client (`/chat`, linked in the app sidebar when enabled),
   the encrypted core, the browser binding, the identity bridge, addressable
   agent-threads, and safety/moderation endpoints are landed behind flags
   (off by default until staging homeservers are deployed in S9).
2. The mobile app boots from its signed local bundle (`mobile/www/`) with
   organisation server selection, Bearer sign-in/MFA, Chats/New Chat/Account
   navigation, org colleague + federated `@p…:server` discovery, E2EE room
   messaging over `@mike/chat-crypto`, click-to-load `x.artifact.embed`
   rendering, in-app report/block/terms consent, iOS Notification Service
   Extension, Android data-only push handler, and `ITSAppUsesNonExemptEncryption = true`
   (S7b/S7c). Real-device native `HybridCryptoFFI` linking, signing certificates,
   and live APNs/FCM credentials remain open pending owner store/developer accounts.
3. The public pages (landing, privacy, terms, contact and deletion) are
   built but off by default and their legal text is an unreviewed draft. Still
   needed from the owner: copy approval and counsel's review (then clear the
   draft marker), the operator facts (name, contact address, governing law),
   closing public sign-up, the error-reporting default, accepting the
   operator commitments the text makes, the final domain and `PUBLIC_SITE_URL`,
   turning `PUBLIC_SITE_ENABLED` on, and opening the staging proxy's password
   gate for those paths ([public-pages.md](public-pages.md)).
4. Report, block, and terms acceptance are built in the backend and web chat UI (owner still needs to configure the reviewer/SLA and confirm the App Store 4.8 / 1.2 readings; mobile native surfaces remain S7).
5. No store account, record or registered identifier exists. The name,
   website and bundle id are chosen; the source repository named in the
   brand setting does not exist yet.
6. Export, privacy-label, age-rating and licence paperwork is not started.
7. No independent cryptography audit has been done.
