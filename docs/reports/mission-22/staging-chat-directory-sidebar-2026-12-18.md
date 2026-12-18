# Mission 22 — staging chat directory, unified sidebar, and QR/add-link verification (2026-12-18)

## Deployment checked

- Staging `https://choir-ip.com` deployed commit
  `5b7dcd5496cf1045be989872af67bffbdc7984ab` (PR #16 plus the first-run
  display-name fix from PR #17); `mike-staging health` reported `healthy`.
- Migration `20261218_01_matrix_chat_handles.sql` applied on staging at
  `2026-12-18T07:13:02Z`; `public.matrix_chat_handles` is live.
- `CHAT_CLIENT_ENABLED=true`, `MATRIX_IDENTITY_ENABLED=true`,
  `MATRIX_SERVER_NAME=matrix-a.choir-ip.com`, `MATRIX_IDENTITY_RESET=off`.
  The pre-existing node-a relay unit and podman1 -> 18008 nftables allow were
  already active and were left unchanged.

## Browser verification

Automated Playwright Chromium against `https://choir-ip.com` (through the
staging password gate), with two freshly created disposable accounts on the
same staging server. Credentials existed only in process memory/temporary
files and are not recorded here.

Observed:

- Both fresh accounts reached the first-run `Choose your chat name` gate,
  saved a unique server-local handle, accepted the chat terms gate, and
  entered `/chat`.
- Matrix profile display names matched the chosen handles after first
  activation. (The first staging pass exposed that choosing a handle before
  the Matrix account row existed skipped the original handle-time sync; PR
  #17 fixed activation-time sync without overwriting later custom names.)
- The shared left `Sidebar` and `Threads` section rendered; the old in-page
  `Conversations` complementary landmark was absent.
- `New chat` opened the local directory modal (`Find people on this server`,
  `Search people`, full-address fallback); no organization picker or roster
  request appeared.
- `My QR / share address` rendered a PNG QR data URL, the handle, and the
  immutable `@p…:matrix-a.choir-ip.com` address.
- Visiting `/chat?add=<encoded MXID>` opened `New chat` with the recipient
  already selected and `Start chat` enabled. Starting the DM from that add
  link created the room and left the other account's `Invites` region
  requiring `Accept` before the message composer or accepted room appeared.
- Accepting the invite joined the DM; the human chat thread then appeared in
  the shared left sidebar `Threads` list.
- `Room details` opened the right-side panel showing `Room members` with both
  immutable addresses and the end-to-end encryption notice, then closed.
- Searching by the other account's handle returned the local contact (handle
  and MXID shown); searching by the exact full email returned the same
  contact.

Evidence: [staging-chat-directory-sidebar-2026-12-18.json](evidence/staging-chat-directory-sidebar-2026-12-18.json).

## Cleanup

- Both disposable accounts were deleted through the product's
  `DELETE /api/user/account` path (`204` each), which closes the Matrix
  accounts and deletes the auth users.
- Post-cleanup database check for the run's addresses: `auth.users` rows 0;
  the two handles are retired tombstones with `owner_user_id = null`; the two
  `matrix_accounts` rows are `deactivated` tombstones with
  `owner_user_id = null`; no active handle rows remain.
- No staging credentials, cookies, service keys, or disposable account
  passwords were written to the repository or this report.

## Limits

- QR scanning with a phone camera is not yet wired; the browser check covers
  QR/link display and `/chat?add=` prefill with invite consent.
- Organizations remain intact and unchanged by this slice; only chat contact
  discovery, invite picker, and onboarding were decoupled from organization
  membership.
- Staging node-a's internal relay unit and nftables rule remain transient
  host state until folded into the NixOS configuration.
