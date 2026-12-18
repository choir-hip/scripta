# Shared assistant/chat UI, server-local names, and chat decoupling from organizations

Date: 2026-12-17; updated 2026-12-18. Status: proposed/partly decided, not
implemented.

Owner direction:

- Human encrypted chat should reuse the Assistant chat UI as much as
  reasonably possible (same shell/sidebars, uploads, voice dictation, embedded
  content).
- Accounts on the same server are searchable by a name unique per server, and
  users can add each other by email or QR. The per-server handle was accepted
  on 2026-12-17; address/alias shape is recorded below.
- Account messaging should move to Choir accounts rather than organization
  membership.
- **Correction, 2026-12-18:** keep organizations for now. They remain useful
  for project/workflow access; do not retire or migrate organizations. Only
  decouple organizations from chat.
- **Clarification (voice correction), 2026-12-18:** user chat threads, just
  like agent threads, belong in the unified thread list in the left sidebar
  (not a separate in-page room-list column).
- Accepted defaults: handles/directory ship on existing Scripta/GoTrue
  accounts first (Choir login conversion separate); alias layer for all
  accounts in v1 (native handle MXIDs deferred to Choir migration); first-run
  choose-handle gate; QR display/copy add-link first, camera scanning where
  supported/mobile integration later.

## 1. Shared Assistant/chat UI

### Problem today

`/chat` inherits the app shell and sidebar but then renders a separate
two-pane glass app (`directchat/ChatShell.tsx`): its own `RoomList` column,
`RoomView` header, message cards, and `MessageComposer`. Assistant chat instead
uses the standard page shell (`PagesLayoutClient.tsx` + `AppSidebar`) with
`assistant/ChatView.tsx`, `ChatThread.tsx`, `ChatInput.tsx`, and
`AssistantSidePanel.tsx`.

### Target mapping

| Surface | Assistant chat | Human encrypted chat |
| --- | --- | --- |
| Outer shell | `PagesLayoutClient` + `AppSidebar` | same |
| Left navigation/sidebar | App nav + assistant thread history | same unified thread list: agent threads and human chat rooms/invites appear together in the left sidebar; no separate in-page room-list column |
| Main thread | `ChatView`/`ChatThread`/message list | same layout components with Matrix timeline adapter |
| Message renderer | `AssistantMessage`/`UserMessage`, document/media/embed cards | same base message row, attachment, audio/video/image, and `ArtifactEmbedCard`; no branch/model/regenerate/tool controls |
| Composer | `ChatInput` + `AskInputPopup` styling, uploads, dictation, voice | shared composer primitives: text/send/stop, upload/paste/drop, progress/chips, dictation/voice; no model selector, slash commands, or assistant ask-input controls |
| Right sidebar | `AssistantSidePanel` tabs (documents/citations) | same panel frame/swipe/resize; tabs for people/invite/QR, shared content/artifacts, devices/verification |
| Gates | standard page content | E2EE/terms/session gates render in the main surface using the same shell, not separate chat chrome |
| Mobile | sidebar/panel gestures, status-bar handling | same `PagesLayoutClient` behavior |

### Required extraction, not a CSS copy

- The left sidebar's thread list is shared: assistant threads and human chat
  threads/invites are one list (same selection/title/loading patterns, route
  to `/assistant/chat/:id` or `/chat/:roomId`). Human rooms are not a second
  sidebar column.
- Extract reusable composer shell and hooks (dictation, upload queue/progress,
  attachment chips, keyboard/safe-area behavior) from `ChatInput.tsx`
  (~2,050 lines, currently coupled to assistant model/tools/voice/documents).
  Assistant keeps its model/tools/voice actions; human chat plugs in Matrix send
  and encrypted attachments.
- Render a generic timeline item model in `ChatThread`; add a Matrix adapter
  from `useLiveChatGate`/Matrix `model.ts`. Preserve E2EE safety states
  (unverified, identity changed, blocked, invite consent, report) in item
  actions/modals.
- **Uploads are not only UI.** Human chat is text-only today. Reuse the picker,
  drop/paste, progress, and preview UI, but add encrypted Matrix attachments:
  encrypt file bytes and filename/metadata in the crypto worker/`CryptoPort`,
  upload ciphertext to Matrix media, send `m.room.encrypted` file/image/audio
  events, decrypt locally on receipt. No plaintext media to the homeserver.
- Embedded content reuses `ArtifactEmbedCard`, click-to-load origin policy,
  sandboxed iframe without `allow-same-origin`, and existing media/document
  cards. External URLs stay click-to-load; no automatic prefetch.
- The standalone `directchat` chrome (`ChatShell` outer layout, old `RoomList`
  split-pane, bespoke message/composer styling) is replaced; Matrix/session/
  safety logic stays behind the adapter.

## 2. Server-local names, search, addresses and aliases

Matrix MXIDs/localparts stay random immutable `@p…:server` for existing accounts
so rooms, devices, and keys keep working and emails do not leak into federated
IDs. Add a **server-local chat handle** unique case-insensitively per server:

- Enforce `unique(server_name, lower(handle))` in the identity/bridge layer,
  not in Matrix `displayname` (display names are non-unique, mutable, and
  remote homes can duplicate them).
- Search results are limited to signed-in confirmed accounts on this home with
  active chat: handle exact/prefix (and optionally display name), minimum
  length, result cap, rate limit, excluding self. Return handle, optional
  display name, immutable MXID. No public directory or cross-home lookup.
- Exact full verified email lookup is also allowed (rate-limited, minimal
  result) because users pass emails; cross-home accounts use full MXID or QR.
- QR/add link encodes the canonical immutable MXID or an HTTPS add link that
  resolves it, never just a mutable alias. Scanning opens New Chat prefilled;
  invite acceptance remains required. This is separate from device-verification
  QR.
- Existing accounts choose/backfill handles; two accounts sharing an email
  localpart (e.g. `yusefnathanson@gmail.com` and `yusefnathanson@me.com`) get
  distinct handles. Renaming holds old handles for a cooldown.

### Addresses and Matrix aliases

Matrix's native global address is `@localpart:server_name`; the server part is
the homeserver DNS name (optional port), not a URL. Matrix has no native user
alias/rename mechanism (room aliases are separate; 3PID email mappings are
home-local). Therefore:

- **New accounts:** use the chosen server-unique handle as the immutable Matrix
  localpart (`@yusef:matrix-a.choir-ip.com`), a true global address in every
  Matrix client/federation. Renames would require a new MXID.
- **Existing accounts with random MXIDs:** never rewrite the MXID; keep a
  server-local alias (`handle@server` → immutable MXID) in the Choir directory.
  Our clients/search/QR links resolve the alias; stock Matrix clients need the
  full MXID, shown in details/share.
- **First delivery accepted:** implement the unique server-local handle alias
  for all accounts now (including new ones); defer native `@handle:server`
  localparts to the later Choir-backed account cutover so this slice does not
  rewrite Matrix identity/rooms/keys.
- Display name can remain an optional non-unique label; handle is the unique
  searchable name.

## 3. Choir account migration

Reuse Mission 22's additive link contract (`choir_identity_links`,
`/auth/client/authorize` + `/redeem`, logged-out conversion) instead of a second
identity stack:

- One Choir account per person is sign-in authority; `auth.users.id` stays the
  internal data-owner key mapped 1:1 to Choir user via verified email.
- One Matrix account per person remains; resolve through the link and preserve
  localpart, keys, rooms, and history.
- Directory/search resolves Choir accounts on this install, not organization
  rosters or duplicate Scripta profiles.
- Organizations remain a separate collaboration/access feature for
  projects/workflows; they no longer appear in chat contact discovery,
  invitations, or onboarding.

## 4. Chat-only decoupling scope (organizations stay)

### Keep unchanged

- `backend/src/modules/orgs/*`, `lib/orgs.ts`, org access checks in
  `lib/access.ts` / `contentAccess.ts` / `orgAccessOverrides.ts`, org schema
  (`organizations`, `org_members`, `org_invitations`, org columns on projects/
  documents/workflows/chats/tabular_reviews, override tables), triggers, and
  RLS.
- Organizations nav, settings, pages, org invitations and membership, project/
  workflow org scoping, offboarding, user data export/cleanup, docs
  (`docs/organizations.md`), and existing org tests.

### Remove/rewire chat couplings only

- **Frontend picker:** remove `listOrganizations`, `resolveMatrixContacts`,
  `ChatOrganization`, org selector and org colleagues section from
  `PeoplePickerSection.tsx`, `NewChatModal.tsx`, `InviteMemberModal.tsx`,
  `ChatShell.tsx`, `useLiveChatGate.ts`, `directchat/types.ts`, and the
  `listOrgs`/`resolveMatrixContacts` use in `mikeApi.ts`. Replace with local
  directory search (handle/email/display name), full-MXID lookup, QR add.
- **Backend contacts:** replace `matrixIdentity.contacts.ts` and `POST
  /matrix/contacts/resolve` (which requires `org_id`) and its
  `MatrixContactsResolve*` contracts with a chat directory endpoint not
  referencing organizations.
- **Org chat onboarding:** `/orgs/:orgId/chat-onboarding`, `org_chat_settings`
  default-room reads/writes, and the `acceptInvitation` default-room/Matrix
  onboarding response are chat-specific. Stop exposing/using them from chat;
  remove the chat-onboarding routes/service logic or leave the table dormant
  without dropping it. Org invitations remain for organization membership, not
  Matrix room provisioning.
- Keep safety reports/blocks, agent threads, and private agent grants as-is.

No organization tables/rows need migration or deletion for this slice. The
retirement plan is superseded; keep org schema and access code intact.

## 5. Delivery slices

1. **Directory/decoupling:** backend local-chat directory + contracts/tests;
   remove org picker/contacts resolve from chat UI and org chat onboarding from
   accept flow; browser verification with two staging accounts finding each
   other by handle/email/full MXID/QR.
2. **Shared UI shell:** extract composer primitives; render human rooms in
   Assistant `ChatView` shell with AppSidebar and side panel; remove old
   `ChatShell` chrome.
3. **Attachments/embeds/voice:** encrypted uploads, shared attachment/embed
   cards, dictation/voice controls.
4. **Review/verification:** mobile/desktop browser checks, E2EE regression,
   org feature regression tests (orgs unaffected).

### Open owner decisions

- Encrypted attachment previews/voice recordings: v1 uploads as encrypted
  file/audio events with local-generated previews, no server-side plaintext
  thumbnail generation.
