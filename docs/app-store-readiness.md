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

| Item | Needed | Who | Status |
| --- | --- | --- | --- |
| Landing page | A public page at the site root describing the product and the self-hosting posture, replacing the password gate for visitors. The app itself stays behind sign-in. | Agent build (page); owner act (copy approval, final domain) | Not started. Station S8. |
| Privacy Policy URL | A public, non-gated page. Must match what the app actually collects and what the deletion policy actually does ([deletion-policy.md](deletion-policy.md)). Must cover chat: what the server operator can see (who talks to whom and when, device lists, room names, addresses) and what it cannot (message content). | Agent build (draft from the code's real behaviour); owner act (legal review and approval) | Not started. Station S8. |
| Terms of Use URL | A public page, with the acceptable-use terms the stores require for user-generated content (no tolerance for objectionable content or abusive users). | Agent build (draft); owner act (legal review and approval) | Not started. Station S8. |
| Support / contact URL | A public page with a working contact. A `/support` route exists in the web app; whether it is reachable without signing in is not checked. | Agent build; owner act (the contact address) | Not checked. Station S8. |
| Account deletion URL | A public page where a person can request deletion without the app (Google Play requires a web link; Apple requires in-app deletion). Wording must be true: what is erased on this server, what cannot be recalled from other people's devices and other servers, that an operator could reactivate an erased chat account. | Agent build; owner act (approval) | Backend deletion closes the chat account first and the policy page states the limits (landed, off by default). Public page not started. Station S8. |
| Domain | The pages must live on the final domain. | Owner act (`D-NAME`) | Currently `choir-ip.com` (owner ruling, 2026-12-12; the brand's `website`). The public pages are not built; no new DNS or certificate was created. |

## 2. In-app requirements

| Item | Needed | Who | Status |
| --- | --- | --- | --- |
| In-app account deletion | Reachable inside the app, completes without contacting support. | Agent build | Exists for the app account (not re-checked for this page). Chat account closure on deletion is landed in the backend, off by default. Mobile surface: station S7/S8. |
| Report content | Report a message, a person and an embedded artifact from inside the app, reaching a named human reviewer (guideline 1.2). | Agent build; owner act (who reviews, and the response commitment) | Not started. Station S8. |
| Block | Block a person and a server; blocked content hidden immediately. | Agent build | Not started. Station S8. |
| Filtering objectionable content | The stores expect a method for filtering. With end-to-end encryption the server cannot read content, so the method is consent before contact (nobody reaches a user before they accept), report, block, and removal by the reviewer on report. This reading needs to be stated to App Review. | Agent build (the mechanisms); owner act (accept the reading) | Not started. Station S8. |
| Terms acceptance | The person accepts the terms before using chat. | Agent build | Not started. Station S8. |
| Consent before contact | Invites must be accepted; nothing auto-joins. | Agent build | Designed (invites are ordinary invites; no public directory). Client not built. Stations S5, S8. |
| Sign-in parity (guideline 4.8) | If the app offers a third-party sign-in, it must offer an equivalent privacy-preserving option. Google sign-in is currently hidden on the web login. With organisation-issued accounts the guideline may not apply; that reading is the owner's to confirm. | Owner act (confirm the reading); agent build (keep parity if any third-party sign-in is shown) | Not checked on mobile. Station S8. |
| Server selection | The sign-in screen lets a person enter their organisation's server; no default that presents our server as a public service. | Agent build | Not started. The mobile shell today loads one hosted address fixed at build time. Station S7. |
| AI disclosure | Where AI-generated artifacts appear in chat they are attributed to the agent, never shown as written by a person. | Agent build | Designed (mission invariant). Station S6. |

## 3. The app binary

| Item | Needed | Who | Status |
| --- | --- | --- | --- |
| Encryption code inside the signed app | The chat client and its cryptography ship inside the signed binary, not loaded from the server at launch. Today the mobile app is a shell that loads the hosted site, so the server could change what holds the keys; this is also the main review risk (guideline 4.2 / 2.5.2 on apps that are a web view or download code). | Agent build | Not started. Native binding built once in a scratch experiment (iOS simulator and Android library); not in the repository. Stations S3.8, S7. |
| Push notifications without content | Notifications carry no message text or names; the phone decrypts locally or shows "New message". | Agent build; owner act (Apple and Google push credentials) | Not started. Station S7. Credentials blocked on accounts and the name. |
| Bundle identifier, application id | Permanent once a store record exists. | Owner act (`D-NAME`) | Chosen: `news.choir.scripta` (owner ruling, 2026-12-12), set as `mobile.appId` in the brand setting and still marked a placeholder until a store record exists. No App ID, record or profile is registered. The Electron Mac app keeps its separate placeholder id, because the Mac Catalyst app now carries `news.choir.scripta` ([renaming.md](renaming.md), section 8). |
| App name, icon, screenshots, description | Store listing content, consistent with the posture above; no "post-quantum" claim before an independent audit. | Owner act (name, approval); agent build (drafts after the name) | Name set (Scripta). Icon, screenshots and description not started. |
| Signing | Developer accounts, certificates and provisioning. | Owner act | Not started. No account is created by an agent. |

## 4. Compliance paperwork

| Item | Needed | Who | Status |
| --- | --- | --- | --- |
| Export compliance | The app uses non-exempt encryption (its own end-to-end encryption, beyond the operating system's). `ITSAppUsesNonExemptEncryption` must be set truthfully and the US export self-classification filed (and the French declaration if distributed there). | Owner act (filing, with counsel); agent build (the dossier of what algorithms are used and where) | Not started. Station S10. |
| Privacy nutrition label (Apple) and Data safety form (Google) | Declared from what the app and server actually collect. | Agent build (inventory from the code); owner act (submission) | Not started. Station S10. |
| Age rating | Questionnaire answers; user-generated content and unrestricted web access affect it. | Owner act; agent build (draft answers) | Not started. Station S10. |
| Demo accounts for App Review | Two working accounts on a server App Review can reach, able to chat with each other, with instructions. | Owner act (a reachable server: staging deploy authorisation, `D-DEPLOY`); agent build (accounts and notes once a server exists) | Blocked on staging authorisation. Station S9/S10. |
| Licence (`D-LICENCE`) | The cryptography packages are AGPL; whether distributing AGPL code through the stores is acceptable, and what notices and source offer the app must carry. The built browser module's third-party notice list is incomplete today. | Owner act (counsel); agent build (complete notices, source offer text) | Not started. Open question recorded. Stations S3.7f, S10. |
| Independent cryptography audit | No "post-quantum" wording anywhere a user can see until an independent audit signs off. The audit dossier is assembled in S10. | Owner act (engage an auditor: spend); agent build (dossier) | Not started. Station S10. |

## 5. Rename cutover

What the owner has set, and what is still open.

| Item | Who | Status |
| --- | --- | --- |
| Final product name (the per-install brand setting already centralises it for web, API and Word add-in) | Owner act | Set to Scripta on 2026-12-11, with the note that it may change again; capitalised `Scripta` in the interface (2026-12-12). Applied in the repository by station S11 with the rename scripts (web, API, Word add-in, phone and Mac app names, sign-in email sender, documentation). |
| Rename scripts and runbook ([renaming.md](renaming.md)) | Agent build | Done: landed by station S11 (`npm run brand:rename`, `brand:sync`, `brand:check`); `brand:rename --app-id` sets the ids and is refused once they are published. |
| Bundle identifier, Android application id | Owner act, then agent build | Chosen `news.choir.scripta` (2026-12-12) and set in the brand setting with `brand:rename --app-id`; still a placeholder until a store record exists. The Electron Mac app keeps `com.yusefmosiah.mike` so it does not collide with the Catalyst app ([renaming.md](renaming.md), section 8). |
| URL scheme | Owner act | Open. The placeholder is `scripta`; the runbook recommends a scheme without the product's name before anything is published. |
| Website, source repository | Owner act | `website` is `https://choir-ip.com` (currently). `sourceUrl` is `https://github.com/choir-hip/scripta`, which does not exist yet: the source offer and source links are dead until the repository is created ([renaming.md](renaming.md), section 8). |
| Associated domains, push topic | Owner act, then agent build | Not started. They follow the domain and the bundle id; nothing registered. |
| Store records (App Store Connect, Play Console) | Owner act | Not started; needs accounts. |
| Mobile, desktop and infrastructure identifiers that still carry the old name | Agent build after the name; infrastructure needs the owner's sign-off | Listed by class in [renaming.md](renaming.md), section 3; most are internal names recommended to stay. |
| Protocol labels and key contexts | Already free of any product name; nothing to rename. | Done (checked by tests in the cryptography packages). |

## What is not ready, in one list

1. No chat client exists yet (web or mobile); the encrypted core, the
   browser binding and the identity bridge's backend are landed and off by
   default.
2. The mobile app is still a shell around the hosted site.
3. The public pages (landing, privacy, terms, support, deletion) do not
   exist; the site root is a password gate.
4. Report, block and terms acceptance are not built.
5. No store account, record or registered identifier exists. The name,
   website and bundle id are chosen; the source repository named in the
   brand setting does not exist yet.
6. Export, privacy-label, age-rating and licence paperwork is not started.
7. No independent cryptography audit has been done.
