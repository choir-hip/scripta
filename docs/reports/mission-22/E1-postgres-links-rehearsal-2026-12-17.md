# E1 — real Postgres migration and link-row rehearsal (2026-12-17)

- **Hypothesis:** the durable `choir_identity_links` / `choir_computer_links`
  migration applies safely to a clean Postgres database, real link rows insert
  and resolve through Scripta's `DbClient`, and a revoked link is refused.
- **Probe:** a temporary local PostgreSQL 14.10 cluster
  (`scripts/mission-22/rehearse-choir-links-postgres.sh`) with the repo roles,
  a minimal `auth.users` row, and
  `backend/migrations/20261217_01_choir_client_links.sql` applied twice
  (idempotency). The Vitest integration test inserts rows through `DbClient`,
  calls `resolveChoirGatewayForUser`, verifies the gateway URL, then revokes the
  link and verifies resolution returns null.
- **Boundary:** temporary loopback cluster only; no staging/production
  database, no deploy, no account conversion. The test uses a synthetic
  encryption secret and disposable computer id; the cluster is stopped and
  removed by the script's trap.

## Observations

```text
scripts/mission-22/rehearse-choir-links-postgres.sh
-> migration applied twice; second run reports existing relations (safe re-run)
-> Vitest: 1 passed
```

[e1-postgres-link-rehearsal.json](evidence/e1-postgres-link-rehearsal.json):

- environment: isolated local Postgres, migration file applied twice
- database_version: PostgreSQL 14.10 (Postgres.app local cluster)
- identity_link_state: `linked`
- computer_link: `{ state: active, choir_computer_id: computer-pg-rehearsal }`
- resolver_computer_id: `computer-pg-rehearsal`
- resolver_url: `https://choir.example/api/files/Workspace/out/pg.txt?disposition=inline`
- revoked_link_refused: `true`

## Interpretation

1. The additive migration is valid, idempotent on re-run, and its service-role
   grants/RLS shape load on a clean Postgres database.
2. Scripta's real `DbClient` selects the link rows, decrypts the sealed
   credential, builds the gateway, and refuses revoked state. This is no longer
   only in-memory link-shaped rows.
3. Still not a converted-account browser session. That requires the Choir-side
   registered-client sign-in handoff (red auth work, review/deploy gate) plus a
   converted/passkey test account; neither exists yet. No live migration was
   applied to staging/production.

## Decision

- **Deepen / pivot / stop:** deepen E1; proceed to the sign-in handoff contract
  work when Choir-side auth changes can be reviewed/deployed, or advance
  non-blocked E2/E3 work meanwhile.
- **Carry-forward:** reusable rehearsal script + evidence; migration/resolver
  proven against real Postgres 14.
- **Next probe:** implement and test the Choir registered-client auth handoff
  on an isolated stack, then a browser cookie-session open of a Scripta-created
  Workspace file on `choir.news`; blocked on owner/Choir auth approval for the
  staging piece.
