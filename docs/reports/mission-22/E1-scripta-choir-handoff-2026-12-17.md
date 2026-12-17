# E1 — Scripta Choir handoff start/callback endpoints (2026-12-17)

- **Hypothesis:** Scripta can implement its side of the Choir registered-client
  PKCE handoff with short-lived server-side state, server-side redeem, verified
  email matching, and a `choir_identity_links` insert, without handling Choir
  cookies or tokens.
- **Probe:** isolated service tests with `scriptedDb` and a fake Choir redeem
  endpoint; migration/schema updated with `choir_handoff_states` and re-run on
  the isolated Postgres rehearsal.
- **Boundary:** no staging deploy, no Choir auth deploy, no converted account.
  Start requires an already signed-in Scripta user (linking), not logged-out
  sign-in conversion.

## Code changed

- `backend/migrations/20261217_01_choir_client_links.sql` + `backend/schema.sql`:
  added `public.choir_handoff_states` (hashed state, sealed PKCE verifier,
  Scripta user/verified email, choir host/client/redirect, next path, one-time
  consumption and expiry), RLS/service-role-only.
- `backend/src/modules/choir/choir.handoff.ts`:
  - `choirHandoffSettings()` reads `CHOIR_PLATFORM_URL`, `CHOIR_CLIENT_ID`
    (default `scripta`), `CHOIR_CLIENT_REDIRECT_URI`.
  - `startChoirHandoff`: refuses unconfigured, unconfirmed Scripta email, and
    unsafe return paths; generates state + PKCE S256 verifier, seals verifier,
    stores state hash + 10-minute expiry, returns the Choir
    `/auth/client/authorize?...` URL.
  - `completeChoirHandoff`: atomically consumes unexpired/unconsumed state,
    opens the sealed verifier, POSTs redeem to Choir
    `/auth/client/redeem`, requires `authenticated` + verified email equal to
    the Scripta user's verified email, inserts `choir_identity_links`
    (`proof: verified_email`, no credential yet), returns the safe next path.
- `backend/src/modules/choir/choir.routes.ts` + `app.ts`: mounted
  `/auth/choir/start` (POST, `requireAuth`) and `/auth/choir/callback`
  (GET, redirects to next path on success), with auth flow rate limit entry.
- `backend/.env.example`: CHOIR_PLATFORM_URL / CHOIR_CLIENT_ID /
  CHOIR_CLIENT_REDIRECT_URI documentation.
- `backend/src/modules/choir/__tests__/choir.handoff.test.ts`: start URL/state/
  sealed verifier, config/email/next-path refusals, successful PKCE redeem +
  link insert, email mismatch refusal, expired/unknown state with no fetch,
  duplicate link conflict and failed redeem mapping.

## Observations

```text
npm test --prefix backend -- src/modules/choir/__tests__ \
  src/__tests__/architecture.test.ts src/__tests__/migrationLedger.test.ts
-> 5 passed | 2 skipped (7), 47 passed | 3 skipped (50)
npx tsc --noEmit -p backend/tsconfig.json -> clean

scripts/mission-22/rehearse-choir-links-postgres.sh
-> migration 20261217_01_choir_client_links.sql applied twice (including
   choir_handoff_states; second run skips existing relations)
-> Postgres link rehearsal test 1 passed
```

## Interpretation

1. Scripta now has the start/callback side of the PKCE handoff contract with
   isolated tests: it stores only a state hash + sealed verifier, redeems
   server-side, rejects mismatched emails, and records a verified-email link.
2. This is linking while signed in. Turning the handoff into full sign-in
   conversion (logged-out start, GoTrue session issuance for the linked internal
   user, MFA/recent-sign-in policy) is not implemented yet; and the Choir
   `/auth/client/*` contract remains unreviewed/undeployed.
3. Browser cookie-session E1 proof on `choir.news` still needs the Choir auth
   deploy/review gate and a converted/passkey test account.

## Decision

- **Deepen / pivot / stop:** deepen E1; next is sign-in conversion/session
  issuance + review/deploy gate, or advance non-blocked E2/E3 while those gates
  wait.
- **Carry-forward:** handoff service/routes/migration/tests.
- **Next probe:** define logged-out conversion + Scripta session issuance for a
  linked internal user, with `requireAuth`/MFA compatibility; or isolated E3
  host/reducer probe.
