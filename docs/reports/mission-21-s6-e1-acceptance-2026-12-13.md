# Mission 21 S6 — Package E1 Two-Home Agent Threads E2E Acceptance Report

- **Date:** 2026-12-13
- **Branch:** `feat/s6-e1-agent-threads-e2e` (branched from `fbeba943`)
- **Design reference:** `docs/reports/mission-21-s6-artifact-threads-design-2026-12-13.md` (§G.1 Checks 1–7)

---

## 1. Deliverables Implemented

- **Two-home agent-threads acceptance suite & runtime helpers (`e2e/chat/`):**
  - `e2e/chat/agent-threads-acceptance.spec.ts`: Executes all seven S6 §G.1 acceptance invariants in Chromium against federated Docker Synapses (`home-a.test` `:38008` and `home-b.test` `:38009`), GoTrue/Postgres, Express backends (`:3101` / `:3103`), production-built Next.js servers (`:3100` / `:3102`), and real `WasmCrypto` encryption/decryption (`.next/` scanned with 0 `chat_crypto_test_double` hits).
  - `e2e/chat/agentHelpers.ts`: Loads compiled `backend/dist` agent-threads services (`loadBackendRuntime`), instruments real `WasmCrypto` + `OlmMachine` (`createAgentWasmCryptoPort`, `listAgentInboundSessions`) without modifying `packages/chat-crypto/release/`, drains queued delivery jobs (`drainQueuedAgentDeliveries`), seeds HTML/PDF publications on Home A (`seedAlicePublication`), captures Alice's browser Matrix token for state/invite actions (`attachMatrixTokenCapture`), and supplies a local 1×1 PNG payload (`PNG_1X1_BYTES`).
  - `e2e/chat/helpers.ts`: Added shared `acceptChatTermsIfPrompted` inside `signInAndOpenChat` so both `chat-acceptance.spec.ts` (S5 C7b) and `agent-threads-acceptance.spec.ts` (S6 E1) clear the S8b chat terms gate cleanly while preserving secondary-device verification prompts.
  - `e2e/chat/chat-acceptance.spec.ts`: Narrowed the `"Security key changed"` modal heading locator in Item 6 to `getByRole("dialog").getByText("Security key changed", { exact: true })` to prevent strict-mode substring collisions with body prose.
- **Harness & workflow wiring:**
  - `scripts/chat-e2e.sh`: Uses fixed local-harness fallback secrets for `AGENT_DEVICE_SEAL_SECRET` and `PUBLICATION_SECRET` unless overridden via `CHAT_E2E_AGENT_SEAL_SECRET` / `CHAT_E2E_PUBLICATION_SECRET`, configures `CHAT_AGENTS_ENABLED=true`, `PUBLISHING=open`, subdomain `PUBLICATION_BASE_URL` (default `https://pub.chat-e2e.test`, overridable via `CHAT_E2E_PUBLICATION_BASE_URL`) / `PUBLICATION_URL_STYLE=subdomain`, and `FRONTEND_URL` for backends and Next.js frontends, and passes `CHAT_E2E_AGENT_SEAL_SECRET`, `CHAT_E2E_PUBLICATION_BASE_URL`, and `CHAT_E2E_PUBLICATION_SECRET` to Playwright.
  - `.github/workflows/chat-e2e.yml`: Remains strictly non-gating (never gates `CI` or `Deploy staging`) and runs both S5 C7b (`chat-acceptance.spec.ts`) and S6 E1 (`agent-threads-acceptance.spec.ts`); added `backend/src/modules/agent-threads/**` and `backend/src/modules/publications/**` path triggers.

---

## 2. Real S6 Bugs Found & Fixed During Live E2E Execution

Running the real two-home federated Synapse v1.167.0 + production Next.js stack caught three real bugs that mocked unit tests missed:

1. **Runtime `embedOriginConfig` wiring missing in `/chat` (`frontend/src/app/lib/chat/embedOriginConfig.ts`, `/chat/page.tsx`, `/chat/[roomId]/page.tsx`, `ChatRouteEntry.tsx`, `LiveChatGate.tsx`, `useLiveChatGate.ts`, `ChatShell.tsx`, `RoomView.tsx`, `types.ts`):**
   - `RoomView.tsx` never received `embedOriginConfig` from server route configuration, causing subdomain publication embeds (`interactive_code`, `document`) in real built Next.js renders to classify as external link-out URLs instead of click-to-load sandboxed iframes. Added per-request server reading via `readEmbedOriginConfig()` (100% statement/branch/function/line coverage in `embedOriginConfig.test.ts`) and passed it through `ChatRouteEntry` → `LiveChatGate` → `ChatShell` → `RoomView` → `MessageItem` → `ArtifactEmbedCard`.
2. **Matrix room v12 ID validation in grant creation (`backend/src/modules/agent-threads/agentThreads.grants.ts`, `agentThreads.grants.test.ts`):**
   - Synapse v1.167.0 defaults new rooms to room v12 (MSC4291), producing server-less `!<opaque>` IDs (for example `!DXU5naBaoSdIJ3Ma7firiwfQkAonbn7WZDYwkJLYRNw`). `parseGrantRoomId` previously required `!<local>:<server>`, rejecting real rooms with `400 invalid_room_id`. Added `MATRIX_V12_ROOM_ID_PATTERN` alongside `!<local>:<server>` validation and regression unit test coverage.
3. **Sync retry loss after transient `429` rate limits (`backend/src/modules/agent-threads/agentThreads.sync.ts`, `agentThreads.gateway.test.ts`):**
   - Under real Synapse `rc_message` bursts, either `joinRoom` on an approved invite or `sendAgentPrincipalState` on a newly joined room can return `{ ok: false, retryable: true }` (`429 M_LIMIT_EXCEEDED`). Previously `runAgentSyncPass` still advanced `since`, so Synapse's delta sync omitted the invite/join on subsequent polls and left `pending` grants stranded. Added approved-invite retry tracking on `createAgentRoomStateStore` plus re-evaluation of cached-state `pending` grants in `runAgentSyncPass`, with unit tests covering both retry paths.

---

## 3. All 7 S6 §G.1 Acceptance Results (Chromium — Exit Code `0`)

Run via `npm run typecheck:e2e && CHAT_E2E_SKIP_BUILD=1 bash scripts/chat-e2e.sh` against fresh production builds (`next build` + `backend` `tsc` verified in the preceding full build run) and live Docker `infra/matrix-local` Synapses:

1. **Check 1 — Uniform attributed embeds of all 6 kinds (`[S6 E1 Check 1 & Check 7a]`):**
   - Alice (`@p...:home-a.test`) created an encrypted federated group room with Bob (`@p...:home-b.test`), provisioned an agent (`@a...:home-a.test`), set `x.agent.grant`, and created a standing grant.
   - Delivered `document`, `image`, `video`, `interactive_code` (subdomain publication URL `https://<token>.pub.chat-e2e.test/`), `audio`, and `external` HTTPS URLs via the gateway + `WasmCrypto`.
   - Asserted on both Alice's and Bob's pages that all 6 render uniformly inside `ArtifactEmbedCard`, attributed as `"Agent of Alice"`, with zero occurrences of the agent profile display sentinel or avatar.
2. **Check 2 — Agent prose refused at both layers (`[S6 E1 Check 2a]`, `[S6 E1 Check 2b]`):**
   - **Sender layer (2a):** `POST /api/agent-threads/deliver` returned `400` for 3 invalid/prose payloads (an `m.room.message` / `m.text` prose payload, an `external` `DeliverEmbed` payload with an extra `body` prose field, and an `external` payload with a non-HTTPS `http://localhost/private` URL), and `AgentMatrixClient` exposes zero plaintext/read/media/preview methods (`sendMessage`, `sendText`, `sendPlaintext`, `sendEvent`, `getMessages`, `readMessages`, `uploadMedia`, `previewUrl` are all absent).
   - **Receiver layer (2b):** A rogue-agent harness encrypted and sent 8 raw events directly into the room using the agent's real `WasmCrypto` keys (`m.room.message` `m.text`, `m.notice`, `m.emote`, `m.reaction`, `m.room.redaction`, `m.replace`, `m.mentions`, and custom `x.custom.rogue.note`). Both Alice's and Bob's browsers displayed **only** 8 instances of `"An agent sent something this app doesn't show."` and zero characters of any rogue prose sentinel.
3. **Check 3 — `@agent` and `@bot` inert in composer (`[S6 E1 Check 3]`):**
   - Typing `@agent` and `@bot` in the room composer opened zero mention/autocomplete pickers (`role="listbox"` / `role="option"` count `0`), rendered zero agent mentions, and delivered them strictly as inert plain human messages between Alice and Bob.
4. **Check 4 — Zero human inbound Megolm sessions in agent store (`[S6 E1 Check 4]`):**
   - Following 4 human-to-human encrypted messages sent after the agent joined (asserting `>= 4` encrypted human events, plus an earlier pre-invite human message) with restricted sync polling active, inspected the agent's real `OlmMachine.roomKeyCounts()` and `listAgentInboundSessions(agentMachine)` (via `OlmMachine.exportRoomKeys`); both totaled `0` keys/sessions while outbound delivery encrypted strictly for joined human recipients.
5. **Check 5 — Unmodified stock Matrix client shut out (`[S6 E1 Check 5]`):**
   - Standard Matrix client (`@stock_...:home-a.test` with `m.olm.v1.curve25519-aes-sha2` / `m.megolm.v1.aes-sha2`) joined the room, received `0` `m.room_key` / `m.forwarded_room_key` to-device events, observed only `x.agent.grant`, `x.agent.principal`, and `x.megolm.v1.aes-sha2.olm-mlkem768` ciphertext events, and saw zero plaintext embed titles/URLs or human prose.
6. **Check 6 — Revocation on owner leave and offboarding (`[S6 E1 Check 6]`):**
   - **Owner leave:** Alice clicked `"Leave room"`; `gateway.sync()` detected owner departure, revoked the DB grant with `revoke_reason: "owner-left"`, and left the room; further credential and owner deliveries returned `403`.
   - **Offboarding:** Activated a second room grant, called `revokeGrantsForOwner(..., { reason: "offboarding" })`, verified `{ revokedGrants: 1, deactivatedPrincipals: 1 }`, grant `revoke_reason: "offboarding"`, bearer delivery refused (`401`), owner delivery refused (`403`), and `mintAgentLoginToken` refused (`ok: false`).
7. **Check 7 — Zero arrival requests & click-to-load isolation (`[S6 E1 Check 1 & Check 7a]`, `[S6 E1 Check 7b]`):**
   - Playwright `page.on("request")` telemetry recorded **0** HTTP requests to any embed URL/origin/host while all 6 collapsed embed cards rendered on arrival.
   - Clicking `"Load"` on the `image` embed triggered the expected request with `referrerpolicy="no-referrer"`; clicking `"Load"` on the `interactive_code` embed mounted a sandboxed `<iframe>` (`sandbox` without `allow-same-origin` and `referrerpolicy="no-referrer"`) and triggered its document request.

---

## 4. Verification Summary

- `npm run typecheck:e2e && CHAT_E2E_SKIP_BUILD=1 bash scripts/chat-e2e.sh`: **exit `0`** (`2 passed` in `2.5m` — both `agent-threads-acceptance.spec.ts` and `chat-acceptance.spec.ts` against `.next/` and `backend/dist` freshly built cleanly with 0 `chat_crypto_test_double` hits in `1989` scanned files).
- `npm test --prefix frontend -- --coverage --coverage.include='src/app/lib/chat/embedOriginConfig.ts' src/app/lib/chat/embedOriginConfig.test.ts`: **exit `0`** (`2/2` tests passed; `100%` statements, `100%` branches, `100%` functions, `100%` lines).
- `npm test --prefix frontend -- src/app/lib/chat/embedOriginConfig.test.ts src/app/components/directchat/RoomView.test.tsx src/app/components/directchat/useLiveChatGate.test.tsx 'src/app/(pages)/chat/chatRoute.test.tsx' src/__tests__/architecture.test.ts`: **exit `0`** (5 files, all tests passed).
- `npm test --prefix backend -- src/modules/agent-threads/ src/__tests__/integration/agentThreads.routes.test.ts src/__tests__/architecture.test.ts`: **exit `0`** (`12` test files, `200` tests passed).
- `npm run lint --prefix frontend && npm run typecheck --prefix frontend`: **exit `0`** (0 ESLint errors, clean `tsc --noEmit`).
- `npm run build --prefix backend`: **exit `0`**.
- `npm run brand:check && npm run brand:test`: **exit `0`** (`12` generated surfaces, `28/28` tests passed).
- `gitleaks detect --no-banner --redact --log-opts="fbeba943..HEAD"` and `git diff --check fbeba943..HEAD`: **exit `0`**.
