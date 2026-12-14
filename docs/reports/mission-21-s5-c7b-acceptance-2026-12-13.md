# Mission 21 S5 — Package C7b Two-Home Chat E2E Acceptance Report

- **Date:** 2026-12-13
- **Branch:** `feat/s5-c7b-chat-e2e-acceptance` (branched from `c7d2f566234c9c31611f4f60550a6843f7519a73`)
- **Design reference:** `docs/reports/mission-21-s5-web-client-design-2026-12-12.md` (§F, §G.1 row C7)

---

## 1. Deliverables Implemented

- **Isolated Playwright chat configuration & runner:**
  - `playwright.chat.config.ts`: Dedicated Playwright configuration (`testDir: "./e2e/chat"`, `playwright-report-chat`, `CHAT_E2E_BROWSER=chromium|firefox|webkit|all` selector).
  - `playwright.config.ts`: Added `/[/\\]chat[/\\]/` to `testIgnore` so the standard `e2e` suite excludes the two-home Matrix E2E suite.
  - `package.json`: Added `"test:chat-e2e": "bash scripts/chat-e2e.sh"` and included `e2e/chat/*.ts` and `playwright.chat.config.ts` in `"typecheck:e2e"`.
  - `scripts/chat-e2e.sh`: Orchestrates `infra/matrix-local` federated Synapse stack (`home-a` `:38008` + `home-b` `:38009`, `db-a` + `db-b`), GoTrue/Postgres (`mike-chat-e2e` Compose project), provisioned identity bridge backends A (`:3101`) & B (`:3103`), production-built Next.js apps (`next build` + `next start`, `CHAT_CLIENT_ENABLED=true`) on `:3100` & `:3102`, the `.next/` `chat_crypto_test_double` zero-occurrence guard, and full teardown on exit.
  - `.github/workflows/chat-e2e.yml`: Non-gating workflow triggered on `workflow_dispatch` and chat / `infra/matrix-local` path changes (never gates `CI` or `Deploy staging`).
- **Two-home real-crypto acceptance suite (`e2e/chat/`):**
  - `e2e/chat/provision-admins.mjs`: Provisions and confirms home A / home B test accounts in GoTrue.
  - `e2e/chat/helpers.ts`: Bridge sign-in helpers, `psql` query wrapper across `db-a` and `db-b`, stock Matrix HTTP client (non-hybrid `m.olm.v1.curve25519-aes-sha2` / `m.megolm.v1.aes-sha2` keys), cross-signing identity reset helper on `home-b`, and `.next/` bundle guard (`assertNoTestDoubleInNextBuild`).
  - `e2e/chat/chat-acceptance.spec.ts`: Executes the bundle guard and all six S5 §F acceptance invariants end-to-end.

---

## 2. Real S5 Bugs Found & Fixed During Live E2E Execution

Running the production Next.js build against real federated Synapse homes and the real `WasmCrypto` Web Worker uncovered four genuine integration bugs that mocked unit tests did not catch:

1. **Loopback HTTP homeserver policy (`frontend/src/app/lib/chat/session/browserDeps.ts`, `browserDeps.test.ts`)**:
   - `browserSessionDeps` instantiated `MatrixSession` without `baseUrlPolicy: { allowLoopbackHttp: isLoopbackPageOrigin() }`, causing `checkHomeserverBase` to reject local HTTP homeservers such as `http://127.0.0.1:38008` during loopback runs. Added `allowLoopbackHttp: isLoopbackPageOrigin()` (matching `isLoopbackPageOrigin()` checks on `globalThis.location`).
2. **Synapse privacy-restricted `/profile` lookup over federation (`frontend/src/app/components/directchat/PeoplePickerSection.tsx`, `NewChatModal.test.tsx`)**:
   - Real Synapse 1.167 with `limit_profile_requests_to_users_who_share_rooms: true` returns `403 M_FORBIDDEN` (`Profile isn't available`) when looking up a federated user who does not yet share a room. Updated `PeoplePickerSection.tsx` to preserve `failedLookupId` and offer an explicit `"Add anyway"` fallback when the entered string is a valid Matrix MXID (`isUserId`).
3. **WasmCrypto `storeName` character validation (`frontend/src/app/lib/chat/session/deviceRecord.ts`, `deviceRecord.test.ts`)**:
   - `chatStoreName` used `encodeURIComponent`, producing `%40`/`%3A` (`%`), which `packages/chat-crypto/src/validate.ts` (`storeName`, `/^[A-Za-z0-9._:@!-]+$/`, max 128 chars) rejects with `invalid-argument` when opening IndexedDB under `WasmCrypto`. Replaced with `encodeStorePart` (`_XX` hex escaping) plus bounded `fnv64Hex` truncation.
4. **SAS initiation deadlock in checked-in crypto release (`frontend/src/app/components/directchat/VerificationModal.tsx`, `VerificationModal.test.tsx`)**:
   - In the checked-in `packages/chat-crypto/release` WASM binding, `Sas.weStarted()` reflects whether the device initiated the `m.key.verification.request`, not who sent `m.key.verification.start`. If the request acceptor (`!view.weStarted`) clicked `"Compare emoji"` first, the caller entered `sas-incoming` while the peer entered `sas-started` (where `driver.ts` refuses `acceptSas`), deadlocking both devices. Updated `VerificationModal.tsx` so `!view.weStarted` displays `"Waiting for the other device to start the emoji comparison…"` while the request initiator (`view.weStarted`) presents `"Compare emoji"`.

---

## 3. Acceptance Results (Chromium — Exit Code `0`)

Command run against real Docker `infra/matrix-local`, GoTrue, Postgres, Express backends, and production Next.js (`next build` + `next start`):

- Production build (`next build` + `postbuild` `check-chat-crypto-unloaded.mjs`):
  - Rebuilt `.next/` with `VerificationModal.tsx` fix during run (`task-357`), verified `"crypto worker/WASM isolated to lazy /chat chunks only, zero non-chat route leaks, and zero test doubles in the build"`.
- E2E run (`CHAT_E2E_SKIP_BUILD=1 npm run test:chat-e2e`, `task-403`): **Exit code `0`** (duration `1.3m` for test execution):
  - **Bundle guard:** `[C7b bundle guard] scanned 1990 files in .next/: 0 occurrences of chat_crypto_test_double`
  - **Item 1 (Two browsers across two homes):** Passed. Alice (`@ptosi6jt5d4v2goyzyi46:home-a.test`) on `home-a` and Bob (`@pjfxsgkjvr27unxccwgdk:home-b.test`) on `home-b` signed in via bridge JWT login -> Matrix login -> `WasmCrypto` Web Worker + IndexedDB.
  - **Item 2 (1:1 DM, group room, invite consent, `home-b` restart ordering):** Passed. Verified invite consent UI blocks reading/sending prior to acceptance, exchanged bidirectional messages in both rooms, stopped & restarted `home-b` Synapse, exchanged follow-up messages, and confirmed chronological ordering across restart.
  - **Item 3 (Ciphertext-only in both Synapse Postgres DBs):** Passed. Queried `db-a` and `db-b` `events` / `event_json` tables via `psql` inside the containers: zero `m.room.message` rows in either encrypted room, `>= 8` `x.megolm.v1.aes-sha2.olm-mlkem768` ciphertext events per room, and **zero matches** across both databases (`select count(*) from event_json where json like '%<sentinel>%'`) for every plaintext sentinel string (including post-acknowledge messages).
  - **Item 4 (Unmodified stock Matrix client shut out):** Passed. Stock client (`@stock_...:home-a.test` with standard `m.olm.v1.curve25519-aes-sha2` / `m.megolm.v1.aes-sha2` keys) joined the group room, received **0** `m.room_key` / `m.forwarded_room_key` to-device events, observed only 2 post-join hybrid ciphertext events (`x.megolm.v1.aes-sha2.olm-mlkem768`, under `history_visibility: "joined"`), and when posting an unencrypted `m.room.message` into the encrypted group room, neither Alice nor Bob rendered the plaintext (both rendered `"A message was sent without encryption and isn't shown."`).
  - **Item 5 (Second-browser SAS emoji verification):** Passed. Second clean browser context for Alice on `home-a` landed on `"Approve this browser from another device of yours"`, initiated device verification, Alice's first browser accepted, Alice's second browser started emoji comparison, all 7 emoji matched on both browsers, both confirmed `"They match"`, clicked `"Done"`, and Alice's second browser unlocked and exchanged encrypted messages with Bob.
  - **Item 6 (Identity-change blocking):** Passed (`new masterKey=HsJkfEAHFz5H…`). Reset Bob's cross-signing identity on `home-b`; Alice's browser detected the identity change, displayed the paused banner + disabled composer, opened `"Details"` (`Security key changed`, `Previous safety code`, `New safety code`), acknowledged via `"Accept"`, re-enabled sending, and successfully delivered a new encrypted `m.room.encrypted` event to `db-a` (final DB sweep: 0 plaintext hits).

---

## 4. Browser Engine Report (Chromium / Firefox / WebKit)

| Engine | Command / Binary Status | Outcome | Exit Code | Notes |
| --- | --- | --- | --- | --- |
| Chromium | Installed (`chromium-1243`, `chromium_headless_shell-1243` in `~/Library/Caches/ms-playwright`) | Executed full 2-home suite — all 6 items + `.next/` guard passed | `0` | Verified real ES module Web Worker (`crypto.worker.ts`), WebAssembly (`hybrid-crypto-wasm`), Web Locks (`navigator.locks` in `withStoreLocks`), IndexedDB store & device secret persistence, and cross-origin requests across `:3100/:3101` (`home-a`) and `:3102/:3103` (`home-b`). |
| Firefox | Probe: `CHAT_E2E_BROWSER=firefox npx playwright test -c playwright.chat.config.ts` | Not installed locally (`Executable doesn't exist at .../firefox-1543/.../firefox`) | `1` | Playwright config project selection (`CHAT_E2E_BROWSER=firefox`) verified. Engine execution blocked locally by missing Playwright browser download. Design dependencies to validate in CI/Firefox: module worker instantiation (`new Worker(..., { type: "module" })`), `navigator.locks` persistence on loopback HTTP origins, and IndexedDB inside Worker scope. |
| WebKit | Probe: `CHAT_E2E_BROWSER=webkit npx playwright test -c playwright.chat.config.ts` | Not installed locally (`Executable doesn't exist at .../webkit-2359/pw_run.sh`) | `1` | Playwright config project selection (`CHAT_E2E_BROWSER=webkit`) verified. Engine execution blocked locally by missing Playwright browser download. Design dependencies to validate in CI/WebKit: WebAssembly SIMD/worker memory limits, strict CORS / preflight behavior across ports `:3100–:38009`, and IndexedDB/Web Locks eviction/lifetime inside module workers. |

---

## 5. Additional Verification Results

- `npm run typecheck:e2e`: exit `0`
- `npm run brand:check && npm run brand:test`: exit `0` (`brand:check` verified 12 generated surfaces; `brand:test` passed 28/28 tests)
- `npm test --prefix frontend -- src/app/components/directchat/VerificationModal.test.tsx src/app/components/directchat/useLiveChatGate.test.tsx src/app/lib/chat/trustActions.test.ts src/app/lib/chat/session/session.test.ts`: exit `0` (4 files, 123/123 tests)
- `npm test --prefix frontend -- src/app/lib/chat/session/browserDeps.test.ts src/app/lib/chat/session/deviceRecord.test.ts src/app/components/directchat/NewChatModal.test.tsx src/app/components/directchat/InviteMemberModal.test.tsx`: exit `0` (3/3, 3/3, and 10/10 tests)
- `npm run verify -- frontend`: exit `0` (`typecheck`, `lint`, `build`, `test`, `test:coverage` — all 5 checks passed in 290s; `browserDeps.ts` and `deviceRecord.ts` at 100% statements/branches/functions/lines)
