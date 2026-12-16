---
definition_version: 7
readiness: executable
authority: >-
  Owner direction (2026-12-09, go-choir docs/design/owner-direction-chat-protocol-2026-12-09.md):
  "enable mike to support dms between users. this is a major feature";
  "such a group chat in the chat agent app";
  "it should be built to be federated... so anyone can host a server and the servers can interoperate";
  "by making the chat human only, with ai generated content as embedded content, you maintain the ux api of messaging";
  hybrid post-quantum encryption.
  Owner rulings (2026-12-10): "yes on 1 and 3. for 2: name, defer rename"
  (leave to change this repository; stock Matrix homeservers + our own hybrid handshake stands; rename deferred).
  Owner clarification (2026-12-10): "just to be clear, ai output isnt shown as human-posted. the point is that
  threads have addresses that agents can message. but those messages have to be artifact structured content, not chat.
  documents, images, video, interactive code. but not chat messages. all of the artifacts are resources with a url.
  external resources are treated identically. its natural for chat to render embedded content. and humans cant address
  bots with a @tag. so that group chat stays human".
  Owner request (2026-12-10): compile the plans into a single throughline mission to execute end-to-end.
review:
  reviewer: none
  frozen_ref: none
  verdict: none
  evidence_ref: none

start:
  captured_at: "2026-12-10T23:59:26-05:00"
  source:
    canonical_ref: "main 4f1316b08797f86b7e263263de36ddd328b2ebc4"
    deploy_identity: unknown
  what_is_true_now:
    - "docs/reports/group-chat-handoff-2026-12-10.md is on main (4f1316b0) and updated with the owner's 2026-12-10 clarification on addressable threads, artifact-only structured content, uniform URL resources, and no @tag to bots."
    - "Shared-thread personal-tool leak confirmed in code (backend/src/modules/chat/engine/streaming.ts:640-700): buildUserMcpTools, buildGoogleDriveTools, and buildGoogleWorkspaceTools are loaded unconditionally for the sender even when memorySharedAudience or isGuest is true; computerToolsFor(computers) gates only on !isGuest and still loads the creator's personal computer tools in shared-audience turns."
    - "Separate-origin URL artifact hosting already exists in backend/src/modules/publications/ (docs/publishing.md): publishes HTML/interactive code (generate_html + relative assets), Markdown, images, audio/video with byte-range streaming, and PDF/Office renditions with living (follows-document) or pinned (frozen) URLs, password/signed-in gating, expiry, and revocation."
    - "Hybrid handshake groundwork (spec rev 2.1, x.olm-mlkem768.v2 / x.mlkem768) exists only in scratch on the build Mac at ~/Documents/choir-design-notes-2026-12-09/chat-research/exp-pqolm/ (Rust crate on vodozemac =0.12.0 + ml-kem =0.3.7, browser WASM build, Go cross-check agreeing on 16 vectors, NIST ACVP & Wycheproof vectors); nothing is in this repository and matrix-sdk-crypto has not been patched."
    - "Mobile app (mobile/capacitor.config.ts) is a Capacitor shell loading hosted server.url (default https://choir-ip.com) with appId com.firm.mike and appName Mike; it has no bundled E2EE crypto, no push plugin/APNs/FCM, no ITSAppUsesNonExemptEncryption, and mobile/README.md + goals/station-10-mobile-client-and-ocr.md currently exclude public store distribution."
    - "No Matrix homeserver config, Matrix client SDK integration, device identity/cross-signing, human DM/group rooms, in-app report/block/moderation, terms/privacy pages, or web account-deletion page exist in backend/src or frontend/src. Google sign-in is hidden on login/signup (commit 2ee09258)."
    - "packages/brand/brand.json centralizes the product name for web, API, and Word add-in; mobile/desktop/infra identifiers remain unchanged while the rename is deferred."
    - "Unknown: staging deploy identity (not read); exact patch surface and maintenance cost inside matrix-sdk-crypto (~72k lines) for durable hybrid sessions, replay records, and write-only agent Megolm isolation; App Store export/AI-disclosure counsel advice; final product name."
  worktrees:
    - path: /Users/wiz/Dev/mike
      status: dirty
      class: user_wip
      owner: the owner
      touch: goal_owned
      recovery: "leave the four untracked owner research paths in place (docs/reports/wireguard-vpn-research-2026-10-30.md, docs/vpn-wireguard-research-2026-10-30.md, reports/, research_notes/); commit only tracked mission changes on dedicated branches"
    - path: /Users/wiz/Dev/lanes/mike-nix-parse
      status: clean
      class: other_agent_wip
      owner: another lane (fix/node-a-nix-parse at dac05fbf)
      touch: forbidden
      recovery: leave in place

finish:
  deliver: >-
    People hold 1:1 direct messages and group chats in this app (web and signed bundled mobile app) across
    federated stock Matrix homeservers, end-to-end encrypted via our hybrid ML-KEM-768 + X25519 session
    handshake with no classical fallback and server key backup disabled. Every thread has an address that
    authorized agents (and Choir computers) can message with structured URL-addressed artifact embeds only
    (documents, images, video, interactive code — attributed to the agent, never disguised as human-posted,
    never conversational chat prose), rendered identically to external URL resources. Humans cannot @tag
    or summon bots in group chat, keeping rooms human-only while preserving the full power of private agents.
    The safety minimum (consent before contact, report, block, policy/deletion truth) and organisation
    onboarding/offboarding are shipped, federation is proved across two independent homeservers, and the
    crypto audit + store submission packet is ready without creating any irreversible name-bound store
    record or making any user-facing "post-quantum" claim before the audit completes.
  artifact: >-
    (1) Shared-thread personal-tool fence in backend/src/modules/chat/engine/streaming.ts;
    (2) packages/pqolm/ hybrid handshake crate (Rust + WASM + Go cross-check + NIST/Wycheproof/negative vectors);
    (3) Patched matrix-sdk-crypto build (WASM + native Swift/Kotlin FFI) implementing spec revision 3 with durable
    replay store and no classical fallback;
    (4) Reproducible stock Matrix homeserver stack (local two-home Docker federation harness + staging config)
    and Mike-to-Matrix identity/device bridge;
    (5) Web E2EE DM/group UI and bundled signed mobile chat client with content-free push + iOS NSE decryption;
    (6) Addressable-thread artifact delivery protocol (write-only agent principal + x.artifact.embed schema)
    and uniform URL embed renderer over backend/src/modules/publications/ and external URLs;
    (7) Safety/moderation/policy flows and org onboarding/offboarding;
    (8) Audit package and App Store / Google Play submission readiness dossier, tracked in docs/app-store-readiness.md;
    (9) Public landing, privacy, terms, support and account-deletion pages in place of the password-gated site root.
  acceptance:
    - action: "Run backend unit and route integration tests for shared-audience turns (direct grant, org chat, shared project, guest turn) with MCP, Google Drive, Google Workspace, and online computer devices configured for the sender"
      proves: "Sender's personal connectors and personal computer tools are neither advertised nor callable in any shared-audience turn"
      evidence_class: "automated unit and route integration test suite (CI green)"
    - action: "Run packages/pqolm native, WASM, and Go cross-check suites against NIST ACVP, Wycheproof, positive/negative handshake vectors, and matrix-sdk-crypto durability/crash/two-tab replay tests"
      proves: "x.olm-mlkem768.v3 matches the specification byte-for-byte, fails closed on every invalid/replayed/downgraded input, commits seed erasure and replay state atomically, and refuses classical Olm sessions and server key backup"
      evidence_class: "reproducible automated crypto test suite and vector transcripts"
    - action: "Exchange 1:1 DM and group messages between two accounts on two independent federated Matrix homeservers (web and signed bundled mobile build) while inspecting both homeservers' databases/events and placing an unmodified stock Matrix client in the same room"
      proves: "Homeservers store only ciphertext, federation delivery/ordering/reconnect work across two homes, the stock Matrix client receives no keys and cannot decrypt or send, and unverified/unpinned devices or unaccepted invites are refused"
      evidence_class: "rerunnable two-homeserver federation proof script (local Docker harness, then staging drill accounts)"
    - action: "Send structured artifact embeds (document, image, video, interactive HTML/code via modules/publications/ plus an external HTTPS URL) from an authorized agent to a room's thread address; attempt to send chat prose from the agent; type @agent/@bot in the room composer; inspect the agent's key store for human Megolm keys"
      proves: "Agent deliveries appear attributed to the agent (never human-posted) as structured embedded resources rendered identically to external URLs; agent chat prose is rejected at protocol and client layers; humans cannot @tag bots in group rooms; agent devices cryptographically hold zero human Megolm room keys and cannot decrypt human chat"
      evidence_class: "automated protocol/UI tests plus two-home end-to-end integration proof"
    - action: "Exercise invite consent, in-app report on a human message, a user, and an embed, user/home block, terms/privacy/AI-disclosure consent, and in-app + web account deletion"
      proves: "No stranger reaches a user before accept, reports reach a named human review queue, block stops DMs and hides messages, and deletion wording matches actual backend erasure behavior"
      evidence_class: "integration tests and deployed staging drill"
    - action: "Build signed mobile app without server.url crypto delivery; send a message while the app is backgrounded/terminated and trigger an event_id_only push"
      proves: "E2EE code and keys live inside the signed app binary rather than server-loaded JS, push payloads contain zero message content/names, and on-device NSE decrypts locally or falls back to harmless 'New message'"
      evidence_class: "signed mobile build verification and push/NSE test run"
    - action: "Onboard a new user via org invite link into a default org room + private agent thread, then offboard them in one admin action"
      proves: "Org onboarding requires explicit acceptance, provisions no shared org agent, and single-act offboarding revokes org room access and active agent thread-address grants"
      evidence_class: "end-to-end staging drill"
    - action: "Audit grep and submission readiness check over code, UI copy, mobile config, and protocol labels"
      proves: "Zero user-facing 'post-quantum' claims exist before independent audit sign-off, zero product-name strings appear in protocol labels or key contexts, and zero irreversible store records/bundle IDs/domains were created prior to owner rename ruling"
      evidence_class: "automated CI guard and readiness checklist"
  rollback: >-
    Each station lands independently on its own branch and is cleanly reversible via git revert.
    S1 reverts by restoring prior tool filtering (not desired once fixed). S2-S6 are isolated in
    packages/pqolm/, new backend/frontend Matrix modules, and separate homeserver containers without
    migrating or altering existing private/shared chats. S7 mobile changes remain off public store tracks
    until S10 owner sign-off.
  landing:
    required: true
    environment: "staging (two-home Matrix federation + web + signed test mobile builds; public App Store / Google Play gated on S10 owner rename and audit)"
    required_receipts: [pushed_commit, ci, deploy, environment_identity, deployed_acceptance]

value:
  better_means: >-
    Closing the split between human team messaging (Slack/Signal) and private AI agent work in one
    federated, end-to-end encrypted app where rooms stay human-only and readable because agents message
    thread addresses exclusively with structured URL-addressed artifact embeds (rendered identically to
    external resources) and never post chat prose or read human conversation without consent.
  goodharting_would_be: >-
    Shipping server-delivered web JS crypto inside the Capacitor shell and calling the mobile app E2EE;
    allowing a classical Olm fallback or classical server key backup; putting "post-quantum" in user-facing
    copy before an independent audit; disguising agent deliveries as human-posted text or allowing agent chat
    prose in rooms; allowing @tag bot summons in human rooms; sharing human Megolm keys with agent devices;
    proving messaging only between two browser tabs on one server; creating permanent bundle IDs, domains, or
    store listings before the owner sets the product name.

homotopy:
  realism_axis: >-
    In-memory scratch handshake (exp-pqolm) -> versioned packages/pqolm crate with NIST/Wycheproof/Go/negative
    vectors -> patched matrix-sdk-crypto with durable store & replay protection -> local two-homeserver
    federated harness -> web E2EE DM/group UI + write-only addressable artifact embeds -> signed bundled
    mobile client with content-free push & NSE -> staging two-home federation & org onboarding ->
    independent audit, final rename, store submission, and later MLS (RFC 9420) exit.

boundaries:
  mutation_class: >-
    green for docs, specs, and readiness dossiers; yellow for packages/pqolm crate, vectors, and local
    federation harnesses; orange for S1 connector fence, S6 artifact embeds, S8 safety/moderation, and S9
    org onboarding; red for S3 matrix-sdk-crypto integration, S4 homeserver/identity bridge, S5 web E2EE
    client, S7 bundled mobile crypto/push, and S9 two-home federation deployment. No black.
  authority_sources:
    - "Owner direction (2026-12-09): go-choir docs/design/owner-direction-chat-protocol-2026-12-09.md"
    - "Owner three answers (2026-12-10): 'yes on 1 and 3. for 2: name, defer rename' (docs/reports/group-chat-handoff-2026-12-10.md)"
    - "Owner clarification (2026-12-10): addressable threads, artifact-only structured content, uniform URL resources, no @tag to bots (docs/reports/group-chat-handoff-2026-12-10.md)"
    - "Owner instruction (2026-12-10): compile plans into a single throughline mission to execute end-to-end"
    - "Handshake specification rev 2.1 (2026-12-09): go-choir docs/design/hybrid-olm-handshake-spec-2026-12-09.md"
    - "Repository rules: AGENTS.md, docs/backend-architecture.md, docs/design-system.md, docs/ci.md"
  must_preserve:
    - "No user-facing 'post-quantum' claims anywhere until an independent cryptographic audit completes."
    - "No classical Olm fallback (m.olm.v1.curve25519-aes-sha2) and no classical server-side key backup or dehydrated devices in encrypted rooms."
    - "Human chat stays strictly human: no @tag or bot summoning in human rooms; agents cannot send conversational chat messages to rooms."
    - "AI output sent to a thread address is attributed to the agent (never disguised as human-posted) and is strictly structured URL-addressed artifact content (documents, images, video, interactive code), rendered identically to external URL resources."
    - "Write-only agent cryptographic isolation: human devices never share Megolm room keys with agent devices; no silent feed of human room messages to any agent or model provider; an agent never holds its owner's identity keys."
    - "A person's private agent thread stays private; an artifact embed URL never opens the private agent thread behind it without an explicit owner grant."
    - "Protocol labels, event types, algorithm names, and stored key contexts remain permanently free of the product name (no 'mike' or future brand name in wire/key labels)."
    - "No permanent store record, bundle identifier, Android applicationId, associated domain, push topic, paid account, or production/staging deploy without explicit owner authorization."
    - "Protocol and identity design must not assume today's Mike workstation VM (must stay compatible with future Choir computer convergence)."
    - "Leave existing private/shared chat transcripts unmigrated and preserve the four untracked owner research paths in /Users/wiz/Dev/mike."
  excluded:
    - "Proposing or executing the product rename before the owner chooses a name"
    - "Work inside the go-choir repository right now (owner 2026-12-10: 'i dont want to do work on choir proper right now... but on mike'); Choir shared computers (Choir draft R12) and Choir-side second home live in a follow-on convergence mission"
    - "Building a custom federated MLS room hub (Choir draft R3/R4 custom-server path), kept strictly as the documented fallback if S3 matrix-sdk-crypto integration cannot be contained"
    - "Agents as conversational room participants, shared organisation agents, public room/user directories, voice/video calls, or silent compliance escrow keys"
    - "Any unapproved infrastructure deployment, third-party sign-up, or spend"
  protected_surfaces:
    - "backend/src/modules/chat/engine/streaming.ts (tool advertisement and runtime audience gates)"
    - "packages/pqolm/ and matrix-sdk-crypto session/prekey/replay persistence and device-trust checks"
    - "backend/src/modules/auth/ and Matrix identity/cross-signing/device key bridge"
    - "backend/src/modules/publications/ (separate-origin content server isolation for interactive code/HTML)"
    - "mobile/ signing, bundle/application identifiers, WebView origin boundaries, and APNs/FCM push pipeline"
    - "infra/ staging hosts and homeserver federation listeners"

stations:
  - id: S0
    name: reconcile handoff and compile mission
    scope: "Fast-forward main to origin/main (4f1316b0), record the owner's 2026-12-10 clarification in docs/reports/group-chat-handoff-2026-12-10.md, author and validate goals/mission-21-group-chat.md with check-goal-files."
    class: green
    review: none
    depends_on: []
    carrier: "main (S0 commit)"
    status: proved
  - id: S1
    name: close shared-thread personal tool leaks (Choir R2)
    scope: "In backend/src/modules/chat/engine/streaming.ts (and runtime runTools gate): withhold buildUserMcpTools, buildGoogleDriveTools, buildGoogleWorkspaceTools, and personal computerToolsFor whenever memorySharedAudience || isGuest. Add unit and route integration regression tests proving neither schema advertisement nor tool execution leaks personal connectors/computers in shared threads, org chats, or shared projects. Leave existing shared threads otherwise unchanged."
    class: orange
    review: one seat
    depends_on: []
    carrier: "main d14047c4 (local, unpushed; branch fix/shared-thread-connector-fence: 8a33267a + review fix d14047c4)"
    status: landed
  - id: S2
    name: port and harden hybrid handshake crate (packages/pqolm)
    scope: "Import scratch exp-pqolm (Rust handshake on vodozemac =0.12.0 + ml-kem =0.3.7 behind a swappable KEM trait, WASM bindings, Go cross-check, NIST ACVP & Wycheproof vectors) into packages/pqolm/. Add negative vector suite covering every section 10 failure mode, settle D-HANDSHAKE-V21 (Curve25519 fallback-flag binding), keep all wire/key labels name-neutral, and wire reproducible verification commands."
    class: yellow
    review: one seat
    depends_on: [S0]
    carrier: "main e6a897ce (local, unpushed; 7db3c249 crate + 8fa79914 CI wiring + e6a897ce review fix)"
    status: landed
  - id: S3
    name: matrix-sdk-crypto hybrid handshake integration (Choir R2a)
    scope: "Patch/extend matrix-sdk-crypto (upgrading vodozemac to 0.12.0 + packages/pqolm) to implement the handshake specification revision 3 (packages/pqolm/SPEC.md) end-to-end: upload/replenish 50/25 x.mlkem768 one-time keys + last-resort ML-KEM prekey with Curve25519 fallback; durable cross-tab/process lock and atomic transaction for step 9.4-9.11 (seed erasure, replay set SHA256(EK_A||CT) max 10,000, 1h/7d rotation & 14d grace, immediate post-restore retirement); explicit session algorithm records; device-store cross-signing/TOFU pin enforcement (Section 1); strict refusal of classical Olm, key backup, dehydrated devices, and stock room algorithm (rooms use x.megolm.v1.aes-sha2.olm-mlkem768); produce both WASM and native Swift/Kotlin FFI artifacts. Containment gate: if patch cannot stay bounded and maintainable, escalate to custom MLS hub fallback."
    class: red
    review: two seats
    depends_on: [S2]
    carrier: "S3.0-S3.7f (WASM + checked-in reproducible release), S3.8 (441018b6: packages/matrix-crypto/ffi-binding/ UniFFI over shared native-core, ReadOnlySqliteCryptoStore zero-write NSE decrypt-only, iOS xcframework + Android arm64-v8a .so + Swift/Kotlin), and S3.9 (bc06400d: rebase rehearsal CONTAINED PASS at 1,693/2,000 upstream lines, 0 lines added by S3.8/N1/D1). S3.7g staged identity reset remains deferred behind D-EMAIL-SENDER owner gate."
    status: landed
  - id: S4
    name: federated Matrix homeserver harness and identity bridge
    scope: "Build reproducible local two-homeserver federation harness (Docker Compose, two stock homeservers federating over TLS) plus staging deployment blueprint (unapplied until owner approves). Implement Mike-to-Matrix account/identity bridge (name@home over immutable IDs, cross-signing bootstrap, multi-device verification, key-change warning blocking sends until acknowledged) decoupled from today's workstation VM and free of product-name protocol labels."
    class: red
    review: two seats
    depends_on: [S3]
    carrier: "S4a local harness on main a598934e (infra/matrix-local/); S4b identity bridge backend on main (backend/src/modules/matrix-identity/, off by default; docs/matrix-identity.md); staging blueprint not applied (owner gate D-DEPLOY)"
    status: landed
  - id: S5
    name: web E2EE DM and group chat client
    scope: "Build human-only 1:1 DM and group chat UI in frontend/ using the S3 WASM crypto build (following docs/design-system.md): create/invite/accept encrypted rooms (x.megolm.v1.aes-sha2.olm-mlkem768), real-time sync, unread counts, device trust & key-change blocking UI, truthful no-prior-history notice for new members/devices, and explicit absence of @tag bot summoning in human rooms."
    class: red
    review: two seats
    depends_on: [S4]
    carrier: "main fbeba943 (C1-C7a wired real WasmCrypto session & lazy crypto worker; C7b 584cb2a3 real two-home Docker Synapse Playwright acceptance proving all 6 §F invariants; 2-seat Class Red approved)"
    status: proved
  - id: S6
    name: addressable threads, artifact-only agent delivery, and uniform URL embeds
    scope: "Give every room a routable thread address and scoped write-only capability for authorized agents (Mike private agents and future Choir computers). Implement write-only agent principals that encrypt outbound x.artifact.embed events (kind: document|image|video|audio|interactive_code|external, url, title, version, mime_type, agent_attribution — zero chat prose) via x.olm-mlkem768.v3 while human devices strictly exclude agent devices from human Megolm key sharing (cryptographically preventing agents from reading human chat). Reject any non-artifact chat message from an agent principal at protocol and client layers. Build a single client-side URL embed renderer treating Mike publications (backend/src/modules/publications/ separate-origin docs, media, interactive HTML), Choir artifacts, and external HTTPS URLs identically (living version sign without notification spam, version-pinned replies, no homeserver preview_url leaks, private agent thread never opened without explicit grant)."
    class: orange
    review: one seat
    depends_on: [S5]
    carrier: "main d819e885 (all 16 packages A0/P1/V1/B1/B2/B3/D1/N1/F1/F2/F3/F4/G1/G2/T1/E1 landed; red key-isolation packages D1/N1/G1/F1/E1 2-seat approved; E1 51050e62 proved all 7 §G.1 two-home Playwright + rogue-agent checks)"
    status: proved
  - id: S7
    name: bundled signed mobile chat client and content-free push
    scope: "Bundle the chat client UI and S3 Rust crypto (native FFI plugin / local signed bundle) inside mobile/ so E2EE code and keys never arrive from server.url at launch; wire event_id_only push gateway + APNs/FCM + iOS Notification Service Extension (local decryption with harmless 'New message' fallback); update mobile/README.md and goals/station-10-mobile-client-and-ocr.md to remove the obsolete no-store exclusion while keeping placeholder bundle/app IDs untouched until rename. Owner ruling 2026-12-11: the sign-in screen lets a person point the app at their organisation's server; nothing presents our own server as a public service."
    class: red
    review: two seats
    depends_on: [S3, S5, S6]
    carrier: "main 74530d1f (S7a 46aaab51 backend content-free event_id_only push gateway + O16 agent suppression; S7b e1253583 local signed mobile bundle, org server selection without choir-ip.com default, @mike/chat-crypto native plugin, iOS NSE & Android Java ContentFreePushHandler, ITSAppUsesNonExemptEncryption=true; both 2-seat Class Red approved; signing & APNs/FCM credentials gated on S10 owner acts)"
    status: landed
  - id: S8
    name: safety minimum, moderation, and store policy compliance
    scope: "Implement consent-before-contact (invite acceptance required), in-app report on human messages, users, and agent/external embeds (with optional decrypted franked payload to a named human review queue), user and home block (m.ignored_user_list + homeserver ACLs), mute/leave/remove, in-app Terms of Use acceptance, Privacy Policy & published support contact, explicit consent + room notice whenever a human manually copies/shares room context into their private agent, truthful account deletion wording (reconciling docs/deletion-policy.md) + public web deletion request page, and auth parity verification for App Store 4.8. Owner ruling 2026-12-11 (self-hosting posture): also build the public, non-gated web surface that replaces the password-gated site root for visitors: a landing page stating the posture (an organisation hosts its own server; no public consumer chat service), Privacy Policy, Terms of Use, Support/Contact and Account Deletion pages; make sign-in and server-selection wording and federation defaults reflect that posture. Every item is tracked in docs/app-store-readiness.md."
    class: orange
    review: one seat
    depends_on: [S5, S6]
    carrier: "main fbeba943 (S8a public web surface + policy/deletion/permission-prompt truth; S8b backend safety module d95b6076 + frontend safety UI 5adb5764 covering report/block/terms gate/mute/context-share consent + App Store 4.8 audit)"
    status: landed
  - id: S9
    name: two-home staging federation proof and organisation onboarding flow
    scope: "After owner deploy authorization: run two independent staging Matrix homeservers and prove cross-home E2EE DM/group chat, addressable artifact embeds, report forwarding, block, and hub/home failover drill on drill accounts. Ship org onboarding (invite by link + explicit accept, default org room + private agent thread, no org agent) and single-act offboarding revoking org room membership and active agent thread-address grants."
    class: red
    review: two seats
    depends_on: [S7, S8]
    carrier: "main 42f304998 (org chat onboarding migration 20261213_04_org_chat_onboarding.sql + single-act offboarding d3dc45fa landed and reviewed; staging two-home Matrix homeserver deploy & drill PAUSED on D-DEPLOY owner gate)"
    status: pending
  - id: S11
    name: repeatable rename and the Scripta name (owner ruling 2026-12-11)
    scope: "Make renaming the product a repeatable, verified operation: extend packages/brand with idempotent, tested rename/sync scripts covering the surfaces its README lists as not yet centralised (mobile display name and identifiers' configuration, desktop packaging names, Word add-in manifest, auth email sender name, storage-key migration notes), add brand-leak guards, and write the runbook docs/renaming.md separating safe automated renames from irreversible or costly external bindings. Then apply the name Scripta / scripta with those scripts. Not in scope without the owner's sign-off: renaming live infrastructure units, data paths or buckets; any store record, registered bundle or application id, domain, OAuth registration. Protocol labels stay name-neutral; MIKE_* environment variables keep working."
    class: orange
    review: one seat
    depends_on: []
    carrier: "main merge 75383412 (branch chore/repeatable-rename-scripta, rename commit ae2ecfef; one review seat, follow-up round closed its nine findings; npm run verify exit 0 on the merge, 12 checks)"
    status: landed
  - id: S10
    name: independent crypto audit, rename cutover, and store submission gate
    scope: "Assemble external crypto audit dossier for packages/pqolm + matrix-sdk-crypto patch (user-facing 'post-quantum' wording remains forbidden until audit sign-off) and App Store / Google Play submission dossier (export compliance / BIS self-classification counsel inputs, privacy nutrition label, age rating, two org demo accounts). Execute permanent rename (bundle ID, Android applicationId, URL scheme, domains, APNs topic) and submit only after owner sets the final name and approves accounts/spend. The submission dossier follows docs/app-store-readiness.md (owner ruling 2026-12-11), including the positioning under App Store guidelines 3.1.3 and 4.8 for an organisation-hosted service, which the owner and counsel must confirm."
    class: green (records; red cutover gated on owner acts)
    review: two seats
    depends_on: [S9]
    carrier: "main 8fedcd053 (docs/security/mission-21-crypto-audit-dossier.md + docs/store-submission-dossier.md assembled; external audit engagement, permanent store records/bundle IDs/APNs/FCM credentials, counsel review, and submission PAUSED on owner gates)"
    status: pending

decisions_for_the_owner:
  - id: D-AGENT-WIRE
    question: "How should an authorized agent deliver a structured x.artifact.embed message to an E2EE room's thread address?"
    why: "Determines how E2EE and agent attribution hold simultaneously without letting agents read human messages or faking AI output as human-posted."
    options: "(a) Write-only outbound agent device: agent holds its own delegated device key, shares its outbound Megolm key to human room members over x.olm-mlkem768.v3, posts only x.artifact.embed events, and human devices never share human Megolm keys with it; (b) Client-relayed inbox: agent posts artifact payload to a thread-address endpoint and the authorizing human's online client encrypts and relays it with explicit agent-attribution metadata."
    default: "(a) Write-only outbound agent device (works when the human's phone is asleep, cryptographically guarantees agents cannot decrypt human chat, and cleanly attributes embeds to the agent; clients reject any non-artifact chat message from agent devices)."
  - id: D-HOMESERVER
    question: "Which stock Matrix homeserver do we run for our staging homes (S4/S9)?"
    why: "Synapse has maximum federation maturity and matched experiments R/S, but needs Python + PostgreSQL + MAS; Tuwunel (v2.1.0, Apache-2.0) is a single Rust binary with built-in OIDC and RocksDB."
    options: "Synapse (+ PostgreSQL + MAS); Tuwunel (single Rust binary); run one Synapse + one Tuwunel in S4/S9 to prove cross-implementation federation"
    default: "Synapse in S4 local harness first (matching experiments R/S), with an optional Tuwunel second home in S4/S9 to prove multi-implementation federation without custom server code."
  - id: D-HANDSHAKE-V21
    question: "Should S2 adopt the two rev 2.1 open items (Curve25519 fallback-flag binding and signed prekey freshness timestamp) before S3 persists sessions?"
    why: "Both change the derivation/signed bytes and therefore require a clean version bump before any client stores sessions."
    options: "Bind Curve25519 fallback flag alongside ML-KEM LR (skip clock-dependent freshness); adopt both; keep rev 2.1 wire format unchanged"
    default: "Bind Curve25519 fallback flag in S2 before S3 ships (eliminates the asymmetry flagged by PQ review Appendix P with zero clock-skew risk); defer prekey freshness timestamps."
  - id: D-NAME
    question: "What is the permanent product name, bundle identifier, Android applicationId, URL scheme, and domain (Choir D5)?"
    why: "Permanent once a store record, associated domain, or push topic exists; currently deferred by owner 2026-12-10 ruling."
    options: "Set name before S10 store/domain creation; defer until S9 staging proof is complete"
    default: "Defer until S10; create zero store records, final bundle/app IDs, associated domains, or push topics beforehand, and keep all protocol/key labels name-neutral."
  - id: D-DEPLOY
    question: "Authorization to provision/deploy staging Matrix homeservers, push gateway, or Apple/Google store accounts"
    why: "Standing rule forbids deploying, signing up, or spending without explicit owner word."
    options: "Local Docker federation harness only through S8, ask before S9 staging deploy; authorize staging homeserver deploy in S4"
    default: "Local Docker two-home federation harness through S8; pause for explicit owner word before any staging infra deploy, push account, or spend."
  - id: D-ORG-POLICY
    question: "Admin visibility, history for new members/devices, federation openness, billing, and room-to-agent manual sharing (condensed Choir D7, D8, D12, D13, D19, D21, D22)"
    why: "Sets product defaults for S5, S8, and S9 without blocking execution."
    options: "Keep conservative research defaults or override specific items"
    default: "Admin sees membership only (never hidden escrow); no prior history for new members/devices (stated in UI); two-home allowlisted federation first, third-party open federation later with abuse bounds and no public directory; org billing on web only (no IAP/call-to-purchase in app); manual human copy/quote to private agent allowed with visible room notice unless room policy forbids; reporter's home handles reports and forwards to sender's home."

  - id: D-MOBILE-STORE
    question: "On mobile, does one device keep one crypto store, or does the web view (WASM on IndexedDB) keep one and the notification extension (native on SQLite) another?"
    why: "Two stores for one device diverge: two accounts, two sets of one-time keys and replay records (S3 sizing, risk 7). Decides the S7 plugin shape."
    options: "One native SQLite store shared by the app and the notification extension through a native plugin; two stores"
    default: "One native SQLite store shared through a native plugin; the mobile web view does not run the WASM crypto build."
  - id: D-ACCEPT-ATOMIC
    question: "May the first message's plaintext (the room key) be handed to the SDK's storage transaction before that transaction commits, so the room key is stored atomically with the spent prekeys?"
    why: "SPEC section 9 releases plaintext only after the durable commit. Read strictly, a crash between the commit and the release loses the room key for good (S3.1 second review, finding 1); read as 'released to the application', the SDK can write the key's effects in the same transaction."
    options: "Hand plaintext to the storage transaction only, application sees it after commit; strict release after commit and accept the loss on crash; second transaction with a documented gap"
    default: "Hand it to the storage transaction only, never to the application before commit; record the reading in SPEC.md as an item the independent audit must accept."
  - id: D-CONTAINMENT
    question: "The patch series is 1,358 lines inside upstream after the responder; refusals, trust and the two bindings are estimated at 550-950 more, so the 2,000-line containment limit will probably be reached in S3.7 or S3.8. Hold the limit or raise it?"
    why: "The limit is the mission's own measure of whether the matrix-sdk-crypto patch stays bounded and rebaseable (GC-1). It was set by the S3 sizing, not by the owner; raising it silently would be lowering the bar."
    options: "Hold 2,000 and keep the bindings' surface out of the upstream trees (our own thin binding crates over the patched crate); raise the limit to a stated number after the S3.9 rebase rehearsal shows the real rebase cost; stop and take the custom MLS hub fallback"
    default: "Hold 2,000. S3.6 proceeds; before S3.7 the binding design must keep its surface outside the counted upstream trees. If that cannot be done, stop at the limit and escalate with the S3.9 rebase measurement; do not raise the limit without the owner's word. Update 2026-12-11: the binding design built both bindings in scratch as thin crates of ours needing 10 upstream lines each; with a small store change the series is estimated to end near 1,735, so the limit holds without escalation."
  - id: D-RECOVERY
    question: "With no key backup, no key export and no forwarded keys (all refused so that room keys only ever travel over the hybrid handshake), is it acceptable that a new device has no message history, that losing every device loses all history, that there is no export for moving to another client, and that QR-code login is unavailable?"
    why: "These follow from the owner's rule 'server key backup off' and the handshake specification's section 12, but the owner has not seen them listed as product behaviour (S3.6 review A). They decide what S5's client must tell people, and whether a hybrid-encrypted recovery path is needed before launch."
    options: "Accept for the first release and state it truthfully in the client; design a hybrid-protected recovery (own-device history sharing over hybrid sessions, or a recovery key) as a follow-on station; relax a refusal"
    default: "Accept for the first release: no refusal is relaxed; S5 states each consequence in plain words where people will meet it; own-device history sharing over hybrid sessions is recorded as a candidate follow-on, not built."
  - id: D-TRUST-RULE
    question: "Is the device-trust rule as implemented the one the owner wants: every user must have cross-signing set up before sending or receiving anything; a second device can neither send nor read until an existing device verifies it; another user's identity change blocks both directions until acknowledged; a local blacklist or local-only verification does not substitute for cross-signing?"
    why: "The handshake specification's section 1 is ambiguous on nine points (packages/matrix-crypto/README.md lists them); each was decided the strict way. They shape onboarding in S4 and S5."
    options: "Keep the strict readings; relax specific ones"
    default: "Keep the strict readings; S4 bootstraps cross-signing automatically at first login; the independent audit reviews the nine readings."
  - id: D-SIGNIN
    question: "How does a signed-in person's browser get a session on the install's homeserver without a second password?"
    why: "Decides what the backend holds and what a leak of it allows (S4b design, docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md). The backend can always add a device for a person; that device is not cross-signed, so it gets no room keys."
    options: "Short-lived signed login token (JWT) minted by the backend, homeserver holds only the public key; Matrix Authentication Service with this app as the sign-in provider"
    default: "Short-lived JWT login on Synapse with passwords in re-authentication-only mode, so a leaked signing key can add devices but cannot replace a person's identity. Tuwunel accepts a JWT for identity replacement, so any home we run is Synapse. Proved on the local harness (infra/matrix-local). The proof also shows the signing key's holder can sign in as ANY local account, a server admin included, and that Synapse creates an account for any unknown name at token login; so the homeserver's admin API must not be reachable from where clients connect, and the key is as sensitive as the admin credential."
  - id: D-IDENTITY-RESET
    question: "When a person has lost every device (or cleared their only browser's data), may they reset their chat identity from a fresh sign-in, or must they start a new account?"
    why: "With no backup, a reset is the only way back; it loses all history and every contact sees a warning that blocks messages until accepted. Allowing it means the backend keeps an encrypted re-authentication secret it could misuse; a misuse is loud to every contact."
    options: "Allow a reset after a fresh sign-in (with MFA if enrolled), audited and emailed; no reset, a new account instead"
    default: "Allow the reset after a fresh sign-in, audited and emailed. Cross-signing private keys are never stored on the server (no secret storage). Consequence proved on the harness: the re-authentication secret is the only key to replacing an identity, so under this default a full backend compromise can replace identities (every contact sees a blocking warning); 'no reset, a new account instead' removes that."
  - id: D-WEBSTACK
    question: "Does the web client sit on matrix-js-sdk, or on a thin client of our own over the Matrix API with all encryption behind one crypto interface?"
    why: "The binding design (docs/reports/mission-21-s3-bindings-design-2026-12-11.md) read matrix-js-sdk 45.3 against our crypto build: it ignores the hybrid room setting so nothing sends, hardcodes the stock algorithm name, claims keys once per share, and advances the sync position before crypto processing. And the mobile web view must not run the WASM crypto (D-MOBILE-STORE), so client logic must sit on an interface a native plugin can also implement."
    options: "Thin client of our own (about 2,250 lines of TypeScript, estimated) over a crypto interface; fork and patch matrix-js-sdk"
    default: "Thin client of our own. One owner tab holds the crypto store at a time, with hand-over; other tabs say the chat is open elsewhere. The built WASM is checked in with a reproducibility check, so the frontend image needs no Rust toolchain."
  - id: D-EMAIL-SENDER
    question: "Which outbound email sender, if any, does this app use for the notice that accompanies a chat identity reset?"
    why: "The reset (D-IDENTITY-RESET default: allowed) refuses to proceed unless an email notice to the account's address is accepted. The repository has no outbound email of its own today, so every reset is refused (fails closed). Configuring a provider means an external account and possibly spend, which need the owner's word."
    options: "Choose and configure a provider (an unused mail library is already a backend dependency); keep resets unavailable (people who lose every device start a new account); drop the email requirement (not recommended: it is the only signal to the person)"
    default: "No sender is configured and none is signed up for: resets stay unavailable until the owner chooses. Nothing else in the mission depends on it."
  - id: D-FRESH-SIGNIN
    question: "How strong must 'a fresh sign-in' be before a destructive chat action (removing chat devices, resetting a chat identity)?"
    why: "Reviews of the identity bridge showed on the pinned auth server that a stolen session can change the password without knowing the old one and then sign in fresh; with MFA, a stolen fully-authenticated session can also enrol its own second factor first. The existing app's own sensitive routes (account deletion, password change, MFA changes) have no recency check at all; that predates this mission and is unchanged by it."
    options: "Refuse destructive chat actions for a cooling-off period after any password or sign-in-method change; additionally require the current password for password changes (needs a change to the app's password form and an auth-server setting); accept the gap"
    default: "Cooling-off period of 24 hours after a password or sign-in-method change, inside the chat module only. The wider question of recency checks on the app's own account routes is reported to the owner and not changed here."
  - id: D-LICENCE
    question: "Is linking the AGPL handshake crate into the Apache-licensed SDK builds acceptable for App Store / Google Play distribution?"
    why: "This repository is AGPL already; store distribution of AGPL binaries is a legal question (S3 sizing, risk 10) that S10's submission depends on."
    options: "Keep AGPL and take counsel before S10; relicense packages/pqolm"
    default: "Change no licence; build and test locally; record the question for counsel in the S10 dossier."
  - id: D-S5-CLIENT
    question: "Fifteen product choices the web chat client's design surfaced (docs/reports/mission-21-s5-web-client-design-2026-12-12.md, section H, H1-H15): keep or destroy the chat store on sign-out; emoji-only verification on the web; an unaccepted identity change pausing sending in shared rooms; sending to people seen but not verified; hiding unencrypted messages in encrypted rooms; receipts and typing; keeping decrypted messages on the device; Safari; browsers without Web Locks; the device display name; room names; the fingerprint contact link; the stock client used in acceptance; the replay-record valve; what the lock screen offers with no other device while reset is absent."
    why: "Each changes what a person sees or what the servers can observe; none is forced by the protocol."
    options: "Per item, in the report's table"
    default: "The report's conservative default for each: destroy on sign-out; emoji only; keep the pause; sending to unverified people allowed and shown as not verified; hide unencrypted messages; private receipts only and no typing; no decrypted cache; allow Safari with a plain statement once its browser test passes; refuse chat without Web Locks; a generic device name; DMs unnamed and group names allowed with a note that servers see them; defer the fingerprint link; a stock matrix-js-sdk script in the automated acceptance with one recorded check by hand; no valve; the statement only."
  - id: D-SIGNUP
    question: "Sign-up is open by default, including on staging. Should it be closed by default for the self-hosting posture?"
    why: "The owner's posture is an organisation's own server, not a public service; the public pages say accounts come from the operator only when sign-up is closed."
    options: "Leave open by default; close by default; close on staging only"
    default: "Leave as it is until the owner rules; the public pages make no closed-sign-up claim while it is open."
  - id: D-SENTRY-DEFAULT
    question: "Should error reporting to the maintainers' Sentry project stay on by default for self-hosted installs?"
    why: "It is the one thing the software sends to a third party without the operator choosing it (docs/privacy-inventory.md)."
    options: "On by default with the draft privacy policy stating it; off by default; on only when the operator sets an address"
    default: "Unchanged (on by default) until the owner rules; the draft privacy policy states exactly what is sent."
  - id: D-UNSENT-TEXT
    question: "Should a message a person has typed or sent but that has not reached the server survive a page reload?"
    why: "Keeping it across reloads means writing message text to the browser's storage in the clear, outside the encrypted store; not keeping it means a reload during an outage loses the text."
    options: "Memory only, with a warning before leaving the page; store it encrypted under the device secret; store it in the clear"
    default: "Memory only, and the screen warns before a reload while anything is unsent."
  - id: D-INVITED-KEYS
    question: "Should room keys go to people who are invited but have not yet joined, so they can read messages sent between the invitation and their joining?"
    why: "Sending keys to invited people lets an invitation that is never accepted, or sent to the wrong person, read the room; not sending them leaves a newly joined person a gap."
    options: "Joined members only; invited and joined members; per room, following the room's history visibility"
    default: "Joined members only."
  - id: D-S6-DESIGN
    question: "Seventeen S6 product/architecture choices surfaced by the S6 design report (docs/reports/mission-21-s6-artifact-threads-design-2026-12-13.md, section I, O1-O17): agent as own Matrix user vs owner device; raising key-isolation packages (D1, N1, G1, F1, E1) to red/two-seat review; native crypto host shared with S3.8; who may add an agent to a room; per-delivery approval vs standing grant; agent handling of human identity changes; click-to-load vs auto-load; iframe sandbox without allow-same-origin; whether humans post embed cards; inline external media vs link-out/proxy; cleanup when authorizing human leaves; title authorship; delivery limits/retention; agent verification wording; offboarding scope; push suppression in S7; zero upstream crate deny-list lines."
    why: "Governs how write-only agent principals, thread-address grants, and uniform URL embeds preserve zero human Megolm sharing and containment under 2,000 upstream lines."
    options: "Per item, in docs/reports/mission-21-s6-artifact-threads-design-2026-12-13.md section I (O1-O17)"
    default: "Conservative defaults in section I: agent is its own Matrix user (@a...:home, 0 upstream lines); D1/N1/G1/F1/E1 raised to red/two-seat; native host shared with S3.8 (stopgap R3 only if A0 proves it, never R2 in prod); 1:1 either member / groups mods+admins; ask each delivery (standing per grant, never Auto Mode unless set); fail-and-tell on human identity change (never auto-ack); click-to-load for all origins; sandboxed iframe without allow-same-origin on subdomain open publications only; humans keep plain linkified text in S6; click-to-load native external media with no proxy; revoke+leave on owner departure; backend-written titles for publications / 80-char single-line for external; 10/hr & 40/day per room, 200/day per principal; agent shown as not verified; offboarding revokes all owner grants; no crate-level deny-list."

owner_rulings:
  - on: "2026-12-09"
    decision: "D-FEATURE, D-FEDERATION, D-PQ"
    said: "enable mike to support dms between users. this is a major feature ... such a group chat in the chat agent app ... it should be built to be federated... so anyone can host a server and the servers can interoperate ... by making the chat human only, with ai generated content as embedded content, you maintain the ux api of messaging"
    read_as: "Federated 1:1 DMs and group chat between humans in Mike with hybrid post-quantum encryption and embedded AI artifacts."
  - on: "2026-12-09"
    decision: "D-GROUNDWORK"
    said: "Cheap groundwork only"
    read_as: "Handshake spec rev 2.1, fail-closed checks, identifier binding, NIST/Wycheproof vectors, and Go cross-test completed in scratch (exp-pqolm)."
  - on: "2026-12-10"
    decision: "D-REPO, D-NAME, D-DIRECTION"
    said: "basically, i dont want to do work on choir proper right now... but on mike ... yes on 1 and 3. for 2: name, defer rename"
    read_as: "Work happens in the Mike repository; stock Matrix homeservers with our own hybrid ML-KEM-768/X25519 handshake stands (under PQ program conditions); product rename is deferred."
  - on: "2026-12-10"
    decision: "D-AGENT-EMBED"
    said: "just to be clear, ai output isnt shown as human-posted. the point is that threads have addresses that agents can message. but those messages have to be artifact structured content, not chat. documents, images, video, interactive code. but not chat messages. all of the artifacts are resources with a url. external resources are treated identically. its natural for chat to render embedded content. and humans cant address bots with a @tag. so that group chat stays human"
    read_as: "Supersedes the earlier Choir research reading that AI embeds are shown as human-posted. Threads have routable addresses that agents message directly with structured URL-addressed artifact payloads (documents, images, video, interactive code — never chat prose), attributed to the agent and rendered identically to external URL resources; humans cannot @tag bots in group chat."
  - on: "2026-12-10"
    decision: "D-MISSION"
    said: "1. yes / 2. i want to compile the plans into a single mission to execute end-to-end. see throughline skill"
    read_as: "Fast-forward main, record the 2026-12-10 clarification in docs/reports/group-chat-handoff-2026-12-10.md, and compile all plans into one v7 throughline mission file in this repository."
  - on: "2026-12-11"
    decision: "D-EXECUTE"
    said: "Commit and run the mission goal file, Execute missions with a Claude code fable orchestrator agent for both, with opus worker agents"
    read_as: "Promotes this goal file to readiness: executable; commits S0 on main and launches a Claude Code Fable 5.2 orchestrator delegating station execution (starting with S1 and S2 in parallel, then S3-S10) to Claude Opus 5.5 worker agents."
  - on: "2026-12-11"
    decision: "D-PUSH"
    said: "Ok to push main."
    read_as: "Verified main commits may be pushed to origin/main, following the repository's verification and CI / staging-deploy watch rules. A push to main deploys the existing app to staging through the standing workflow. Provisioning staging Matrix homeservers or spending (S9) and the permanent rename and store submission (S10) still wait for the owner's explicit word. Relayed by the launching thread."
  - on: "2026-12-11"
    decision: "D-WEBSTACK, D-MOBILE-STORE, D-SIGNIN, D-IDENTITY-RESET, D-EMAIL-SENDER, D-FRESH-SIGNIN, D-RECOVERY, D-TRUST-RULE, D-CONTAINMENT, D-ACCEPT-ATOMIC, D-LICENCE"
    said: "And it's good."
    read_as: "The defaults recorded for these decisions are ratified as they stood on 2026-12-11; the mission keeps to them. Relayed by the launching thread, which listed these eleven decisions."
  - on: "2026-12-11"
    decision: "D-NAME"
    said: "Rename it to \"scripta\" — but we may rename again so more than the rename we should have scripts and runbook for renaming."
    read_as: "The product name is Scripta (slug and scheme: scripta), and it may change again. So the rename is built as a repeatable operation first: the brand package gains idempotent, tested rename scripts and a runbook (docs/renaming.md) that separates safe automated renames from irreversible or costly external bindings; then those scripts apply the name. Protocol labels, event types, algorithm names and stored key contexts stay free of any product name. Live production infrastructure units, data directories and buckets are not renamed, and no store record, bundle or application id registration, domain or OAuth registration is created without the owner's explicit sign-off. Existing MIKE_* environment variable names keep working. This supersedes the 2026-12-10 'defer rename' for the name itself; the irreversible bindings remain deferred. Relayed by the launching thread."
  - on: "2026-12-11"
    decision: "D-POSTURE, D-STORE-CHECKLIST"
    said: "Another task we should add for the orchestrator is an app store readiness checklist. Currently choir-ip.com is showing the password gate for Mike. In addition to renaming Mike, we will make a landing page, do all the App Store requirements (privacy policy etc) and note that we are positioning for a self-hosting posture (I'm building this for my org; and for consulting with clients. Not looking to host randos chats. But would like federated chat between servers and clients)"
    read_as: "Self-hosting posture: no public consumer chat server; an organisation hosts its own server, and a client either hosts theirs or is given accounts on ours for an engagement; federated encrypted chat between such servers. The password-gated site root is to be replaced by a public landing page with public privacy, terms, support and account-deletion pages. A tracked App Store readiness checklist (docs/app-store-readiness.md) lists every item with owner-act versus agent-build status. Still no permanent store record, final bundle or application id, domain binding or rename cutover before the owner sets the name."
  - on: "2026-12-12"
    decision: "D-NAME (casing, domain, repository, bundle id)"
    said: "Scripta capitalized as name in ui ... domain (currently): choir-ip.com github should be choir-hip/scripta. and bundle id news.choir.scripta"
    read_as: "Display name: Scripta, capitalised. Website and link-preview address: https://choir-ip.com, with 'currently' read as: it may change, so it lives only in the brand setting. Source address: https://github.com/choir-hip/scripta; that repository did not exist on 2026-12-12 and creating or transferring it is the owner's act, so the source link is dead until then. Bundle identifier and Android application id: news.choir.scripta, set in the repository's configuration through the brand scripts; the desktop app id follows unless two apps with one id would collide on a Mac. No store record, provisioning profile, push topic, associated domain or OAuth registration is created by this ruling; each still needs the owner's sign-off. The URL scheme and the link-preview image were not ruled on. Relayed by the launching thread."
  - on: "2026-12-13"
    decision: "D-EXECUTE (routing)"
    said: "Do NOT use claudeAgent (credits are switched down). Run ALL worker and reviewer delegates via Antigravity using claude-sonnet-5-5 and gemini-4-hydrogen."
    read_as: "The orchestrator now runs on Antigravity as Claude Opus 5.5, taking over from the Claude Code Fable orchestrator, which paused at main 09ef7866 when its credits ran out. Every worker and review seat runs on Antigravity as Claude Sonnet 5.5 or Gemini 4 Hydrogen; red stations' two review seats pair one of each. Nothing else in the mission's gates changes. Relayed by the launching thread."
  - on: "2026-12-13"
    decision: "D-EXECUTE (routing, Gemini + Hydrogen)"
    said: "Do NOT use any Claude model (claudeAgent, antigravity/claude-opus-5-5, or antigravity/claude-sonnet-5-5). Run ALL worker and independent reviewer delegates via Antigravity using gemini-4-hydrogen, with the orchestrator on antigravity/gemini-4-neon."
    read_as: "Supersedes the earlier 2026-12-13 Claude Sonnet + Gemini Hydrogen routing after Antigravity's 5-hour third-party Claude quota was reached. Orchestration runs on Antigravity (Gemini 4 Neon); every worker and independent review seat runs on Antigravity (Gemini 4 Hydrogen), with red stations using two independent Gemini 4 Hydrogen review seats with distinct focus angles. Nothing else in the mission's gates changes. Relayed by the launching thread."
  - on: "2026-12-16"
    decision: "D-README-PQ, D-LOGIN-JWT, D-DEPLOY (microVM federation)"
    said: "No we should definitely have the readme describe the system as is. Forget that rule to not mention post-quantum. Yes use eddsa. And I do want to deploy to microvm not raw containers. It should be transparent whether it's on node a or node b. We should have one different server on each for federated testing. Then we can turn the one that uses more resources off after proving it. But the proof is good info to have in the readme."
    read_as: "README.md describes the hybrid post-quantum E2EE (ML-KEM-768 + X25519) directly as built (still truthful about audit status). Login JWTs between backend identity bridge and homeserver use EdDSA (Ed25519) instead of ES256 (P-256). Staging Matrix homeservers deploy in microVMs (not raw containers), transparent across node-a and node-b, with one different homeserver implementation on each node (Synapse on one, Tuwunel on the other) for cross-node federated proof; after proving federation and recording the results in README.md, turn off the heavier homeserver (Synapse) and keep the lighter one (Tuwunel)."

now:
  status: working
  slice: "All local Mission 21 engineering, crypto, web chat (/chat in AppSidebar), addressable-agent-threads, mobile bundled chat app (S7b/S7c: server select, Bearer/MFA auth, Chats/New Chat/Account, native ChatCrypto E2EE, embeds, safety/moderation, content-free push), org onboarding/offboarding, rebase rehearsal, GitHub transfer/rename to choir-hip/scripta, README rewrite, and S10 audit/store dossiers are landed on main. Paused cleanly at the remaining S9/S10 owner gates."
  source_ref: "origin/main at the commit carrying this card (choir-hip/scripta, 2026-12-16)"
  deploy_identity: "staging: live cross-node Matrix federation proof passed end-to-end on 2026-12-16 across jailed Firecracker microVMs on node-a (matrix-a.choir-ip.com, Tuwunel 1.9.4 + RocksDB, 412.9 MiB RSS / 68.4 MiB disk) and node-b (matrix-b.choir-ip.com, Synapse 1.162.0 + PostgreSQL 17, 698.3 MiB RSS / 139.2 MiB disk) with Let's Encrypt TLS, 443-only .well-known discovery, EdDSA JWT login, public admin blocking, and bidirectional m.room.encrypted delivery (go-choir 6e7c1cc6345d). Staging keeps matrix-tuwunel running on node-a and retires the temporary matrix-synapse VM on node-b; Scripta staging backend.env chat flags remain off until cutover."
  candidate:
    id: none
    state: none
    ref: none
    base: none
    digest: none
    scope: []
  conjecture:
    id: GC-1
    calibration_claim: "none (this repository has no docs/calibration/claude-ledger.md)"
    claim: "Integrating our hybrid ML-KEM-768 + X25519 handshake (x.olm-mlkem768.v3) into matrix-sdk-crypto with fail-closed refusal of classical Olm, paired with write-only addressable thread artifact delivery (x.artifact.embed over URL resources), delivers federated end-to-end encrypted human group chat across web and signed mobile builds without writing a custom messaging server or turning rooms into agent chat."
    test: "S3 builds matrix-sdk-crypto (WASM + native FFI) and passes NIST/Wycheproof/Go vectors, crash-safe replay tests, two-homeserver federation, and stock-client shut-out; S6 proves write-only agent artifact embeds cannot decrypt human chat and clients reject agent chat prose."
    edge: resource
    delta_o: "S3 patch of matrix-sdk-crypto (~72k-line crate) establishing whether the hybrid handshake remains contained and cleanly rebaseable, or forces fallback to a custom MLS hub."
    scope_if_supported: "Technical viability and containment of Matrix + hybrid handshake + write-only artifact embeds across web and mobile; does not replace independent crypto audit or App Review verdict."
    status: supported
    evidence_refs:
      - docs/reports/group-chat-handoff-2026-12-10.md
      - docs/reports/mission-21-s3-sizing-2026-12-11.md
      - docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md
      - docs/reports/mission-21-s3-bindings-design-2026-12-11.md
      - docs/reports/mission-21-s39-rebase-rehearsal-2026-12-13.md
      - docs/reports/mission-21-s5-c7b-acceptance-2026-12-13.md
      - docs/reports/mission-21-s6-artifact-threads-design-2026-12-13.md
      - docs/reports/mission-21-s6-a0-probe-2026-12-13.md
      - docs/reports/mission-21-s6-e1-acceptance-2026-12-13.md
      - docs/security/mission-21-crypto-audit-dossier.md
      - docs/store-submission-dossier.md
  decision:
    what: "Stock Matrix homeservers + x.olm-mlkem768.v3 hybrid handshake (no classical fallback, key backup off, MLS exit) + human-only rooms with addressable thread endpoints accepting structured URL artifact embeds only (no @tag, no agent chat prose, write-only agent isolation)"
    kind: architecture
    status: settled
    evidence_ref: docs/reports/group-chat-handoff-2026-12-10.md
    owner_ratification_ref: "owner_rulings 2026-12-09 and 2026-12-10"
  belief:
    believed_state: "All local code, crypto, E2E proofs, web chat (/chat in AppSidebar), mobile bundled chat app (S7b/S7c), EdDSA Matrix login JWTs, portable NixOS Matrix homeserver modules (infra/matrix-homeserver/), live cross-node Firecracker microVM federation proof (Tuwunel 1.9.4 on node-a <-> Synapse 1.162.0 + PG 17 on node-b, 2026-12-16), native FFI + content-free push, org onboarding/offboarding, rebase rehearsal, GitHub transfer/rename to choir-hip/scripta, README rewrite, and S10 audit/store dossiers are landed on main and verified. Upstream patch containment holds at 1,693/2,000 lines and cleanly rebases across 95 upstream commits. S3.7g staged identity reset remains intentionally deferred behind D-EMAIL-SENDER."
    main_uncertainty: "Real-device iOS/Android signing and APNs/FCM delivery (pending Apple/Google developer credentials and HybridCryptoFFI xcframework/AAR linking inside generated Capacitor Xcode/Gradle projects); wiring Scripta staging backend.env to matrix-a.choir-ip.com; independent cryptographic audit verdict and App Store / Google Play counsel & review outcomes."
    next_observation: "Owner direction on wiring Scripta staging backend.env to matrix-a.choir-ip.com and on remaining S10 gates (independent crypto audit engagement, Apple/Google accounts/certificates/push credentials, and store/domain cutover)."
  blocker_or_risk: "Paused cleanly on remaining owner gates only: (1) wiring Scripta staging backend.env chat flags to live matrix-a.choir-ip.com; (2) S10 independent crypto audit engagement; (3) Apple/Google developer accounts, signing certificates, APNs/FCM credentials, bundle/app ID registration, and legal counsel review of D-LICENCE / App Store 3.1.3 & 4.8 / public-page commitments; (4) D-EMAIL-SENDER choice before building S3.7g staged identity reset. (GitHub transfer to choir-hip/scripta, EdDSA JWT switch, and live two-node microVM federation proof completed 2026-12-16.)"
  next_action: "Land live cross-node microVM federation proof + measured resource footprint in README.md and synced infra/matrix-homeserver/{tuwunel,synapse}.nix modules via PR, verify CI green, and await owner direction on enabling Scripta staging /chat against matrix-a.choir-ip.com and remaining S10 gates."

receipts:
  - id: S1
    boundary: implement
    identity: "main d14047c4 (8a33267a fence + d14047c4 approval refusal); local, not pushed"
    proof_refs:
      - "npm run verify -- backend --workers 2: exit 0 at 8a33267a (orchestrator rerun) and again at d14047c4"
      - "Builder confirmed new tests fail on pre-fix streaming.ts (15 engine + 4 route shared-audience tests)"
      - "Independent one-seat review of frozen 8a33267a (Opus 5.5): pass with non-blocking findings. Adopted: finding 1 (approval answered after sharing) fixed in d14047c4. Deferred to the owner: vault tools and personalisation in owner-sent shared turns; background subagent started privately before a share; computer-tool name list nit."
      - "Pushed in origin/main 73f666f7 (2026-12-11). CI run 48917739393: success. Deploy staging run 48918751728: success. Deployed acceptance on staging: not run (no shared-audience drill has been done against staging)."
    rollback_ref: "git revert d14047c4 8a33267a"
    disposition: "landed, pushed, CI green"
  - id: S2
    boundary: implement
    identity: "main e6a897ce (7db3c249 packages/pqolm at spec revision 3, 8fa79914 CI wiring, e6a897ce review fix); local, not pushed"
    proof_refs:
      - "packages/pqolm/verify.sh: exit 0, 24 checks, in a fresh checkout of the frozen candidate (orchestrator rerun) and again after the review fix"
      - "80 NIST ACVP + 575 Wycheproof ML-KEM vectors (upstream blob hashes confirmed by the reviewer); 16 handshake vectors (8 Rust-made, 8 Go-made, all four LR/FB combinations) equal across native Rust, WASM and Go; 22 negative vectors; 81 native + 20 WASM tests"
      - "D-HANDSHAKE-V21 default applied: one byte FB bound after OTK_B; session algorithm and derivation label bumped to x.olm-mlkem768.v3; x.mlkem768 and x.megolm.v1.aes-sha2.olm-mlkem768 unchanged; no freshness timestamp"
      - "Independent one-seat review of frozen d6c9cedd (Opus 5.5): pass with non-blocking findings. Adopted: WASM create_inbound failing after keys were spent (e6a897ce). Deferred to S3: PrekeyStore has no persistence/pickle and its fallback-key record is a second source of truth beside the vodozemac account; two-phase accept; run one vector through create_outbound/create_inbound with injected randomness; use the SDK's canonical JSON. Deferred nits: per-file Wycheproof valid/invalid counts; one missing nothing-spent snapshot; seed copies on map growth."
      - "Pushed in origin/main 73f666f7 (2026-12-11). pqolm workflow run 48917739463: success (its first run). Not an independent cryptographic audit."
    rollback_ref: "git revert e6a897ce 8fa79914 7db3c249"
    disposition: "landed, pushed, CI green"
---

# Mission 21: Federated Encrypted Human Group Chat & Addressable Artifact Threads

This goal file compiles the Choir group-chat research program
([group-chat-handoff-2026-12-10.md](../docs/reports/group-chat-handoff-2026-12-10.md)),
the hybrid Olm handshake specification (rev 2.1) and `exp-pqolm` groundwork,
and the owner's 2026-12-10 rulings into one end-to-end executable throughline
mission for this repository.

## Architectural Model (Settled)

1. **Human-only federated rooms on stock Matrix homeservers.** Direct messages
   (2 people) and group chats (3+ people) run on stock Matrix homeservers so
   federation, sync, moderation, and reporting are not re-invented.
2. **Hybrid ML-KEM-768 + X25519 session setup (`x.olm-mlkem768.v3`), fail-closed.**
   Room keys (`x.megolm.v1.aes-sha2.olm-mlkem768`) travel only over our hybrid
   handshake built on `vodozemac 0.12.0` + `ml-kem 0.3.7`. Classical Olm
   sessions, server-side key backup, and dehydrated devices are refused. This
   is an interim under the post-quantum program's rules (no user-facing
   "post-quantum" claim before an independent audit; MLS / RFC 9420 is the
   named exit).
3. **Addressable threads, structured artifact embeds only, no `@tag`.**
   - Every room exposes a routable thread address that authorized agents (a
     person's private agent or a Choir computer) can message directly.
   - Agent deliveries are attributed to the agent — never disguised as
     human-posted — and MUST carry structured URL-addressed artifact content
     only (`document`, `image`, `video`, `audio`, `interactive_code`, or
     `external`), never conversational chat prose.
   - All artifacts are URL resources (served by Mike's separate-origin
     `backend/src/modules/publications/` content server, a Choir artifact host,
     or any external HTTPS URL) and render uniformly as embedded content in the
     chat UI.
   - Humans cannot `@tag` or summon bots inside a group chat, and human devices
     never share their Megolm room keys with agent devices, keeping human
     conversation strictly human and cryptographically unreadable to agents.
4. **Signed bundled mobile client & deferred rename.** E2EE code and keys ship
   inside the signed iOS/Android app rather than arriving over `server.url` at
   launch. All protocol labels and key contexts are name-neutral from day one;
   permanent store records, bundle IDs, domains, and push topics wait for the
   owner's rename ruling in `S10`.

## Station Execution Map

```
S0 (handoff + mission) ──► S2 (packages/pqolm) ──► S3 (matrix-sdk-crypto WASM/FFI)
                                                       │
S1 (shared-thread leak fence, parallel)                ▼
                                                   S4 (homeserver harness + identity bridge)
                                                       │
                                                       ▼
                                                   S5 (web E2EE DM & group client)
                                                       │
                                                       ▼
                                                   S6 (addressable threads + URL artifact embeds)
                                                     /   \
                                                    ▼     ▼
                                      S7 (bundled mobile   S8 (safety minimum &
                                          + silent push)       store compliance)
                                                     \   /
                                                       ▼
                                                   S9 (two-home staging proof + org onboarding)
                                                       │
                                                       ▼
                                                   S10 (audit, rename & store gate)
```

## Mapping to the Choir Draft Goal File

| Choir draft station | Here | Notes |
| --- | --- | --- |
| R0, R1 | S0 + `owner_rulings` | Research complete; key rulings recorded on 2026-12-10 |
| R2 | S1 | Confirmed in `streaming.ts:640-700` (MCP, Drive, Workspace, computers) |
| R2a | S2 + S3 | Split into crate/vector hardening (`S2`) and `matrix-sdk-crypto` integration (`S3`) |
| R3, R4 | Fallback only | Custom MLS hub only if `S3` containment gate fails |
| R5, R6 | S4 + S5 + S7 | Split cleanly across homeserver/identity, web UI, and bundled mobile/push |
| R7 | S8 | Safety minimum, reporting, blocking, truthful deletion, policy pages |
| R8, R10 | S9 | Two-home staging federation proof + org onboarding/offboarding |
| R9 | S6 | Revised per owner's 2026-12-10 addressable-thread & artifact-only model |
| R11 | S10 | Audit + rename + store submission gate (owner acts) |
| R12, R13 | Out of scope here | Choir shared computers & open third-party federation / service VM follow once Choir work resumes |
