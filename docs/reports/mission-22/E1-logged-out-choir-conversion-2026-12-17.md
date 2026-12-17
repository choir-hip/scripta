# E1 — Logged-out Choir conversion and Scripta session issuance (2026-12-17)

- **Hypothesis:** a verified Choir email can be converted into a Scripta account
  link and a GoTrue-compatible Scripta session without bypassing MFA or
  recent-sign-in rules, using GoTrue's own admin-generated magic-link verify
  path on the request cookie client.
- **Probe:** isolated service tests with `scriptedDb` and mocked GoTrue
  admin/cookie client; migration rehearsal updated with `intent = 'sign_in'`
  and nullable Scripta user/email on `choir_handoff_states`; then the
  conversion flow against a disposable local GoTrue Compose stack (Postgres +
  GoTrue + Mailpit) via `scripts/mission-22/run-choir-conversion-stack.sh`.
- **Boundary:** disposable local Compose project only (fresh schema, torn down
  after the run, no staging/development data); the Choir side of the callback
  was a local HTTP stub serving `/auth/client/redeem`, since the Choir auth
  contract is still unreviewed/undeployed; no staging deploy or live account
  migration.

## Code changed

- Migration/schema `choir_handoff_states` gained `intent` (`link` | `sign_in`)
  and nullable `scripta_user_id`/`scripta_email` with a link-mode check.
- `choir.handoff.ts`:
  - `startChoirSignInHandoff(db, {nextPath})` creates an unauthenticated
    sign-in state (no Scripta user/email yet) and returns the Choir authorize
    URL.
  - `completeChoirHandoff` handles `intent = sign_in`: redeems at Choir,
    looks up the Scripta profile by verified Choir email (case-insensitive),
    refuses MFA-enrolled accounts (`choir_mfa_required`) before linking,
    inserts the verified-email `choir_identity_links` row, and returns
    `scripta_user_id` + `choir_email` for session issuance.
- `choir.routes.ts`:
  - `POST /auth/choir/convert/start` (unauthenticated, rate-limited) starts the
    logged-out flow.
  - `GET /auth/choir/callback` on `sign_in` creates the cookie-bound GoTrue
    client, calls `issueConvertedChoirSession`, clears cookies on failure, and
    redirects to the safe next path on success.
- `auth.choir.ts` + `auth.service.ts` facade:
  - `findScriptaAccountForChoirEmail(db, email)` checks `user_profiles` by
    lowercased email and returns `mfaOnLogin`.
  - `issueConvertedChoirSession(client, admin, {userId, verifiedEmail})` verifies
    the confirmed GoTrue user/email, calls admin `generateLink({type:
    "magiclink"})`, then `client.verifyOtp({type: "magiclink", token_hash})` on
    the request's cookie-bound client; no tokens are returned in JSON.
- Tests:
  - `choir.handoff.test.ts`: sign-in callback conversion, MFA refusal,
    missing Scripta account refusal, link-mode behavior retained.
  - `auth.choir.test.ts`: profile lookup, case-insensitive email, MFA mapping,
    confirmed-user check, magiclink verify, mismatch/unconfirmed/token failure.

## Observations

```text
npm test --prefix backend -- src/modules/choir/__tests__ \
  src/modules/auth/__tests__/auth.choir.test.ts \
  src/__tests__/architecture.test.ts src/__tests__/migrationLedger.test.ts
-> 6 passed | 2 skipped (8), 53 passed | 3 skipped (56)
npx tsc --noEmit -p backend/tsconfig.json -> clean

scripts/mission-22/rehearse-choir-links-postgres.sh
-> migration applied twice including updated choir_handoff_states (intent /
   nullable link fields); Postgres link rehearsal 1 passed

scripts/mission-22/run-choir-conversion-stack.sh
-> Compose project mission22-stack-test: db + auth (GoTrue) + mailpit healthy;
   backend/schema.sql loaded into fresh database;
   vitest src/__tests__/integration/choirConversion.stack.test.ts
-> Test Files 1 passed (1), Tests 2 passed (2)
```

Live GoTrue observations (evidence:
`docs/reports/mission-22/evidence/e1-logged-out-choir-conversion-stack.json`):

- POST `/auth/choir/convert/start` returned a Choir authorize URL with an S256
  code challenge and state.
- GET `/auth/choir/callback` with a valid state/code redeemed the stub Choir
  endpoint, matched the Scripta profile by verified email, inserted the
  `choir_identity_links` row (`proof: verified_email`), and returned 302 with
  `Set-Cookie` containing `mike-session`.
- With that cookie, GET `/auth/session` returned 200 and the Scripta user id;
  the response contained no `access_token`.
- With that same cookie, GET `/recent-probe` (`requireAuth`,
  `requireMfaIfEnrolled`, `requireRecentSignIn`) returned 403
  `recent_sign_in_required`: the converted session is genuinely authenticated
  but does not bypass fresh-sign-in gating.
- For an MFA-enrolled account the callback returned 409
  `choir_mfa_required`, set no cookies, and created no link row.

## Interpretation

1. The logged-out conversion path is now implemented and unit-tested at the
   service/route layer: Choir email -> existing Scripta profile by email ->
   link row -> GoTrue-admin magiclink verify on cookie client. MFA-enrolled
   accounts are explicitly refused rather than bypassed.
2. The live GoTrue run confirms the admin magic-link verify path on the
   cookie-bound client produces a working Scripta cookie session without
   leaking tokens to JSON, and that recent-sign-in treats emailed-link
   verification conservatively as `otp` (never a fresh first factor). So the
   converted session is real but cannot unlock destructive/recent-sign-in-gated
   routes; MFA accounts are refused conversion and must use normal Scripta
   sign-in.
3. The Choir `/auth/client/*` contract remains unreviewed/undeployed and no
   converted-account browser cookie-session E1 proof on `choir.news` exists
   yet; this run used a local stub for `/auth/client/redeem`.

## Decision

- **Deepen / pivot / stop:** deepen E1 only at the Choir side; the Scripta
  session conversion is now proved against real GoTrue. The remaining E1
  blocker is the unreviewed/undeployed Choir `/auth/client/*` contract and a
  converted/passkey test account for the browser cookie-session proof on
  `choir.news`.
- **Carry-forward:** logged-out handoff functions/routes/helpers/tests;
  updated migration/schema; `scripts/mission-22/run-choir-conversion-stack.sh`;
  stack test; evidence JSON.
- **Next probe:** while the Choir auth review/deploy gate waits, run a
  non-blocked E2/E3 probe (repo-agnostic coding-agent orchestration or the E3
  production desk host/reducer wiring gap); after the gate, run the converted-
  account browser open of a Scripta-created Workspace file on `choir.news`.
