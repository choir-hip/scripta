# Shared assistant/chat UI, server-local names, and org retirement plan

Date: 2026-12-17. Status: proposed plan, not implemented. Owner direction
(2026-12-17): human encrypted chat should reuse the Assistant chat UI as much
as reasonably possible; search accounts on the same server by a name unique
per server; account messaging should move to Choir accounts with email and QR
add; organizations are a leftover from Mike and should be retired, planned
and scoped.

## 1. Shared Assistant/chat UI

### Problem today

`/chat` inherits the app shell and sidebar but then renders a separate
two-pane glass app (`directchat/ChatShell.tsx`): its own `RoomList` column,
`RoomView` header, message cards, and `MessageComposer`. Assistant chat instead
uses the standard page shell (`PagesLayoutClient.tsx` + `AppSidebar`) with
`assistant/ChatView.tsx`, `ChatThread.tsx`, `ChatInput.tsx`, and
`AssistantSidePanel.tsx`. That split produced the new UX the owner rejected.

### Target

One shared conversation presentation and composer primitives, with mode-specific
behavior passed in:

| Surface | Assistant chat | Human encrypted chat |
| --- | --- | --- |
| Outer shell | `PagesLayoutClient` + `AppSidebar` | same |
| Left navigation/sidebar | App nav + assistant history | App nav + chat room list/invites in the same sidebar pattern |
| Main thread | `ChatView`/`ChatThread` / message list | same layout components with Matrix timeline adapter |
| Message renderer | `AssistantMessage`/`UserMessage`, document/media/embed cards | same base message row, attachment, audio/video/image, and `ArtifactEmbedCard` components; no branch/model/regenerate/assistant-tool controls |
| Composer | `ChatInput` + `AskInputPopup` styling, uploads, dictation, voice | shared composer primitives: text/send/stop, upload/paste/drop, progress/chips, dictation/voice; no model selector, slash commands, or assistant ask-input controls |
| Right sidebar | `AssistantSidePanel` tabs (documents/citations) | same panel frame/swipe/resize; tabs for room people/invite/QR, shared content/artifacts, devices/verification |
| Gates | standard page content | E2EE/terms/session gates render in the main surface using the same shell, not a separate app chrome |
| Mobile | sidebar/panel gestures, status-bar handling | same `PagesLayoutClient` behavior |

### Required extraction, not a CSS copy

- `ChatInput.tsx` (~2,050 lines) currently owns assistant model, tools, documents,
  voice chat, uploads, and dictation. Extract the reusable composer shell and
  hooks (dictation, upload queue/progress, attachment chips, keyboard/safe-area
  behavior) so Assistant and human chat compose the same controls. Keep
  assistant-only props outside the shared component.
- `ChatThread` should render a generic timeline item model; add a Matrix
  adapter from `useLiveChatGate`/Matrix `model.ts` into that view model.
  Preserve existing E2EE safety states (unverified/identity changed, blocked,
  invite consent, report) in item actions/modals.
- **Uploads are not only UI.** Human chat is text-only today. Reuse the picker,
  drop/paste, progress, and preview UI, but add encrypted Matrix attachments:
  encrypt file bytes and filename/metadata in the crypto worker/`CryptoPort`,
  upload ciphertext to Matrix media, send `m.room.encrypted` file/image/audio
  events, decrypt/render on receipt. No plaintext media to the homeserver.
- Embedded content reuses the existing click-to-load URL/embed renderer and
  artifact cards (`ArtifactEmbedCard`, origin policy, sandboxed iframe without
  `allow-same-origin`). External URLs stay click-to-load; no automatic prefetch.
- The standalone `directchat` chrome (`ChatShell` outer layout, old
  `RoomList` split-pane, bespoke message/composer styling) is replaced; its
  Matrix/session/safety logic stays behind the adapter.

## 2. Server-local names and directory

The Matrix MXID/localpart stays a random immutable `@p…:server` so existing
rooms, devices, and federation state never change and emails are not leaked
into federated IDs. Add a **server-local chat handle** (working name;
displayed as the person's name in search and headers) that is unique per
server, case-insensitive, reserved against renaming/tombstones, and searchable
only by signed-in confirmed accounts on that server. Optional free-form display
name can sit beside it; if the product wants one field for v1, use the unique
handle as the visible name.

- Enforce `unique(server_name, lower(handle))` in the identity/bridge layer,
  not in Matrix `displayname` (Matrix display names are non-unique, mutable,
  and remote homes can duplicate them).
- **Search:** exact or prefix match over handle (and optionally display name),
  minimum length, result cap, rate limit, exclude self, only active chat
  accounts on this home; return handle, optional display name, immutable MXID.
  No public directory or cross-home lookups.
- **Email add:** exact full verified email for accounts on this home (rate
  limited, minimal result), because users can pass emails. Cross-home accounts
  use full MXID/QR.
- **QR/share link:** static public add URL containing the immutable MXID, e.g.
  `https://choir-ip.com/chat/add#u=<mxid>`; never a secret/session; opens New
  Chat prefilled and still requires invite acceptance. Not the same thing as
  device-verification QR.
- **Existing accounts:** backfill handles; two accounts sharing an email
  localpart (e.g. `yusefnathanson@gmail.com` and `yusefnathanson@me.com`) get
  distinct handles or choose one during migration. Rename holds old handles
  for a cooldown to reduce impersonation.

### Addresses and Matrix aliases

Matrix's native global user address is `@localpart:server_name`; the server
part is the homeserver's DNS name (with optional port), not a URL
(`matrix-a.choir-ip.com`, not `https://matrix-a.choir-ip.com`). A unique
localpart per home therefore gives a globally unique address, and stock
Matrix clients/federation resolve it with no extra directory. Matrix has no
native user-alias/rename mechanism (room aliases are separate; 3PID email
mappings are home-local and not globally discoverable).

Recommended shape:

- **New accounts:** let the chosen server-unique handle be the immutable Matrix
  localpart (`@yusef:matrix-a.choir-ip.com`). That is the true global address
  for other Matrix homes and any client. Handles cannot be renamed without a
  new MXID, so make rename rules explicit.
- **Existing accounts with random MXIDs:** never rewrite the Matrix ID (rooms,
  devices, and keys depend on it). Keep an app-level per-server handle alias
  in the Choir directory mapping to the immutable `@p…:server` MXID. Our web
  and mobile clients, search, and QR/add links resolve the alias; standard
  Matrix clients cannot see the alias, so details also show/share the full
  MXID. A renameable alias layer applies here without breaking federation.
- **QR/add links:** encode the canonical immutable MXID (or an HTTPS add link
  that resolves it), not just a mutable alias, so shared codes keep working.
- **Search:** server-local because there is no standard Matrix user directory;
  federated people outside the server are added by full MXID or QR link.

## 3. Choir account migration

Reuse Mission 22's additive link contract (`choir_identity_links`,
`/auth/client/authorize` + `/redeem`, and the logged-out conversion route)
instead of a second identity system:

- One Choir account per person is the sign-in authority; `auth.users.id` stays
  the internal owner key for existing projects/documents/data while linked 1:1
  to the Choir user through verified email.
- One Matrix account per person remains; resolve via the link, preserving
  localpart, device keys, rooms, and history.
- Directory/search resolves Choir accounts on this install, not org rosters or
  duplicate Scripta profiles.
- Existing owner staging accounts and both Matrix accounts stay intact; no
  destructive migration or org-based onboarding is required for DMs.

## 4. Organization retirement: scope and phases

Inventory in the current tree: 106 non-test source files reference org
concepts (66 backend, 40 frontend), 79 test files, four backend org modules
(`orgs.routes/service/onboarding/offboarding`), org access helpers in
`lib/orgs.ts`, `lib/orgAccessOverrides.ts`, `lib/access.ts`, plus 11 org tables:
`organizations`, `org_members`, `org_invitations`, `org_chat_settings`,
`projects`, `documents`, `workflows`, `chats`, `tabular_reviews`,
`project_org_access_overrides`, `workflow_org_access_overrides`.

1. **Chat decoupling (can land first, no data drop):** remove org picker and
   `POST /matrix/contacts/resolve`; add local handle search + email/QR add;
   remove org chat onboarding from the chat flow. Leave `org_chat_settings`
   and org tables dormant.
2. **UI removal:** remove Organizations from `AppSidebar` and account menu,
   `/organizations` pages/components, `settings/organizations`, legacy
   `user_profiles.organisation` field, and org selectors in project/workflow
   creation; redirect old routes; keep read-only compatibility only if needed.
3. **Access-model replacement (decision required):** organizations currently
   supply project/workflow/document/chat/tabular roles and sharing. Choose
   either personal accounts only, or direct per-account grants replacing org
   roles. Migrate any org-owned rows (`org_id`) to personal owners/direct
   grants first; preserve existing creator/owner access. Staging has zero
   organizations, so it validates UI/route retirement but not data migration.
4. **Backend/schema removal:** delete org routes/services and org branches of
   access predicates/triggers only after no code reads them; then add
   reversible migrations dropping org columns/functions/tables, update
   `backend/schema.sql` and migration ledger, and remove stale docs/tests
   (`docs/organizations.md`, account invitation copy, privacy inventory).
5. **Verification:** backend unit/integration tests for owner access preserved,
   no org-gated resource reads, migration rehearsal on isolated copy with
   backup/rollback; frontend type/lint/tests; Playwright browser chat proof
   (search/add/QR/upload/dictation/embed/panel on mobile and desktop).

### Suggested delivery slices

- **S1:** design/contracts for handle + directory/add-by-email/QR; remove org
  aspect from New Chat; tests and staging browser check.
- **S2:** shared conference shell/composer extraction; human thread rendered in
  Assistant layout with left sidebar and right panel; remove old chat chrome.
- **S3:** encrypted attachments and shared embeds/uploads/dictation in chat.
- **S4:** remove org nav/settings/pages/invites; redirect legacy routes.
- **S5:** replace/remove org authorization; migrate rows; schema drop in a
  later migration after rehearsal.

### Open owner decisions

0. Accepted direction (2026-12-17): unique per-server handle, with the address
   shape above (handle-as-localpart for new accounts and an alias layer for
   existing random MXIDs).
1. Sharing after orgs: personal-only, or direct account grants?
2. Encryption of attachment thumbnails/voice recordings: v1 uploads as
   encrypted file/audio events with generated previews locally; no server-side
   thumbnails if that would leak plaintext.
