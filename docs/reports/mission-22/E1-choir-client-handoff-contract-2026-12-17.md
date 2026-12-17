# E1 — Choir registered-client sign-in handoff contract (2026-12-17)

- **Hypothesis:** Choir can issue a one-time, client-bound, PKCE-protected
  identity handoff after a normal Choir browser session, letting a Scripta
  backend link a Scripta account to a Choir account without storing Choir
  cookies/passkeys or receiving an owner-wide API key.
- **Probe:** isolated go-choir auth changes + tests using the real SQLite
  `auth.Store`, real session cookie issuer, and an exact registered
  client/redirect allowlist. No deploy, no staging auth change, no browser
  passkey account used.
- **Boundary:** working tree in `go-choir` only; red auth change has **not**
  been reviewed or deployed. Existing desktop/native handoff behavior is
  unchanged.

## Contract implemented in go-choir (working tree, unreviewed)

- `Config.ClientRedirects` (`AUTH_CLIENT_REDIRECTS`, JSON array of
  `{client_id, redirect_uri}`) in `internal/auth/config.go`; only http(s)
  localhost/127.0.0.1 or https redirects are accepted and duplicate client ids
  fail config load.
- `client_exchange_codes` SQLite table + `ClientExchangeCode` store methods
  (`CreateClientExchangeCode`, `ConsumeClientExchangeCode`,
  `CleanExpiredClientExchangeCodes`) in `internal/auth/store.go`: code stored
  as SHA-256 hash, bound to `(user_id, client_id, redirect_uri,
  code_challenge)`, expiry/`not_after`, single-use atomic consume, proved-user
  gate and deletion-pending protection.
- `internal/auth/client_handoff.go`:
  - `GET /auth/client/authorize?client_id=&redirect_uri=&state=&code_challenge=&code_challenge_method=S256`
    — requires a normal Choir access+refresh browser session, exact registered
    client/redirect pair, non-empty state, PKCE S256 challenge; creates a
    60-second code and redirects back with `code` + `state` (preserving existing
    query parameters).
  - `POST /auth/client/redeem` `{client_id, redirect_uri, code, code_verifier}`
    — consumes the code atomically, verifies exact client/redirect, PKCE
    verifier against challenge, proved user; returns only
    `{authenticated, choir_user_id, email, email_verified, auth_method}`. It
    never sets cookies and never returns access/refresh tokens or Choir
    credentials.
- Routes registered in `cmd/auth/main.go` with rate classes (`authorize`: act,
  `redeem`: ceremony).

## Observations

```text
cd go-choir
nix develop -c env GOFLAGS=-mod=mod go test ./internal/auth -run 'TestClientHandoff' -count=1
-> ok github.com/yusefmosiah/go-choir/internal/auth 0.305s

nix develop -c env GOFLAGS=-mod=mod go test ./internal/auth ./cmd/auth -count=1
-> ok internal/auth 16.411s
-> ok cmd/auth 0.621s
```

Tests in `internal/auth/client_handoff_test.go` cover:

- authorize requires signed-in browser cookies; unregistered redirect and
  missing PKCE challenge refused, with no code row created;
- redirect keeps the registered callback query (`next=/assistant`) and adds
  `code` + `state`;
- wrong PKCE verifier fails closed and consumes the code;
- valid redeem returns only identity fields, sets no cookies, exposes no
  tokens/code, and a replay is refused.

## Interpretation

1. The Choir side now has a concrete, isolated-tested contract for linking a
   Scripta-created account/session to a Choir identity. It does not mint a
   Choir session for Scripta and does not store any Choir secret in Scripta.
2. This is **not yet an end-to-end conversion**: Scripta's callback/route that
   starts this handoff, verifies the returned verified email against the
   Scripta account, writes `choir_identity_links`, and mints the Scripta session
   is not implemented; the Choir change is unreviewed red auth and has not been
   deployed. A browser cookie-session file open on `choir.news` still requires
   a converted/passkey test account and that deploy/owner gate.

## Decision

- **Deepen / pivot / stop:** deepen E1 sign-in contract; next is Scripta-side
  callback/link flow against this contract with isolated tests, then review and
  deploy gate for the Choir auth change.
- **Carry-forward:** go-choir auth contract + tests; no deployment.
- **Next probe:** implement Scripta `GET /auth/choir/start` + callback
  endpoints that generate PKCE/state, redirect to Choir authorize, redeem
  server-side, verify email, and create/reject link rows; test against an
  isolated fake/real auth server; then repeat browser cookie-session E1 proof
  once a converted test account exists.
