# E4 — Deployed staging consent -> publish -> index -> cite loop (2026-12-17)

- **Hypothesis:** a linked Scripta account can explicitly consent in deployed
  Scripta to publish one exact document version, and the deployed Choir receiver
  publishes, indexes and retrieves it with the same route, content hash and
  canonical span citation on the next query while keeping private computer
  files out of the corpus.
- **Expected reading that would change the next move:** if deployed publish
  failed on auth/owner/provenance, if the receipt were not stored, if search
  did not return the publication with matching citation identifiers, or if
  private markers appeared in the corpus, fix the boundary before any broader
  rollout.
- **Smallest real probe:** staging Scripta (`https://choir-ip.com`, commit
  `8e578682`) with migration-ledger applied `choir_identity_links` and
  `choir_corpus_publications`; a disposable Scripta test user linked to Choir
  test user `5885aafc-...` and computer `computer-6c50...`; a real uploaded
  Markdown document; and staging Choir (`https://choir.news`, deployed build
  commit `976fb46a6`).
- **Boundary / consent:** disposable staging user/document and test-account
  computer key; no owner/paper account used; no paid model or web-search
  provider call; temporary Choir key revoked and test Scripta user cleaned up
  after the probe.

## Deployment and live observations (evidence class: deployed probe)

- Scripta staging deployed `8e578682585514cc3b8c665a83d9b0e4b034347e`; both
  `20261217_01_choir_client_links.sql` and
  `20261217_02_choir_corpus_publications.sql` appeared in
  `public.schema_migrations`.
- Choir staging deployed `976fb46a6d9d269dbbcaca5cd4a583eb0d9a1a03`;
  `/health` returned `x-choir-build-commit: 976fb46a6...` and deploy receipt
  target matched.
- Initial Choir search for the test marker returned `results: []`.
- Live Scripta consent validation refused missing consent (`403
  corpus_consent_required`) and a wrong content hash (`409
  corpus_content_changed`) before calling Choir.
- A valid explicit consent request through the deployed authenticated
  `POST /choir/corpus/publications` returned `201` with:
  - `publication_id`: `pub-9dd4133d7987d822ef63fe364594d49a`
  - `publication_version_id`: `pub-9dd4133d7987d822ef63fe364594d49a-v1`
  - `route_path`: `/pub/texture/mission22-live-retention-note-pub9dd4133d7`
  - `content_hash`: `d23f836d...a4ef7`
  - `retrieval_source_id`: `source-bf6bec57-...`
  - `retrieval_span_ids`: `["obj:choir.retrieval_span:NTg4NWFhZmMt..."]`
  - `citation_ids`: `["cite-a400b772-..."]`
- The receipt row persisted in
  `public.choir_corpus_publications` with the Scripta document/version and
  exact content hash, Choir route/span/citation ids, and public/document
  consent scopes.
- Replaying the same consent request returned `201` with `replayed: true`
  and the same publication/version/source/span; no duplicate was created.
- The next query against deployed Choir search returned one result (score 1)
  with the same publication/version/route/content hash, retrieval source and
  canonical span id, plus the quoted snippet.
- Scripta's `searchWithCorpusFallback` against the deployed Choir endpoint
  returned `provider: "choir"`, `corpus: {checked: true, hit: true}`, matching
  citation metadata and a stored snapshot containing the sentence; no web
  provider fallback was called.
- Private markers (`private-unpublished-marker` and the E1 computer-file marker
  `mission22-agent-1797486904885-u8mswt9r`) returned 0 corpus results.
- Cleanup: temporary Choir computer-bound key `ak_7fc20628-...` was revoked
  (`DELETE /auth/api-keys/...` → 204; revoked key `/auth/whoami` → 401) and
  temp secret files removed. The disposable Scripta staging user was deleted
  (GoTrue admin delete → 200); `choir_identity_links`,
  `choir_computer_links`, `choir_corpus_publications`, documents and auth rows
  for that user all read 0 afterwards. The test publication remains in the
  staging Choir corpus for the recorded staging probe.

## Live-discovered fixes (both deployed)

1. The first staging publish returned 503 because Scripta sent its internal
   Scripta user id as `consent.granted_by`, while Choir requires the
   authenticated Choir owner. Scripta now sends the linked Choir account id in
   consent and retains the Scripta user id in `metadata.provenance.user_id`.
2. Choir's receiver initially required provenance user id to equal the Choir
   owner id. It now accepts a non-empty distinct Scripta provenance user id
   while still requiring consent `granted_by` to equal the authenticated Choir
   owner. Both fixes were landed, deployed and re-probed successfully.

## Interpretation

- The deployed E4 loop now works end to end across the real Scripta staging
  backend, Choir staging proxy/corpusd, PostgreSQL receipt table, publication
  graph and retrieval search: query miss -> explicit consent -> publish ->
  index -> citation -> next query hit, with replay idempotence and private
  exclusion.
- This is a model-free live loop: the consent was exercised through the
  authenticated API route the UI card calls, not by a browser click, and the
  next-query Scripta adapter call ran local Scripta search code against the
  deployed Choir endpoint rather than a deployed chat model turn.
- E1 browser cookie-session proof still needs a passkey/converted browser
  account; E2 real GitHub/Mac flow, E3 live capsule/Jev/driver swap, and E6
  local Mac realization remain unproved.

## Decision

- **Deepen / pivot / stop:** deepen E4; the deployed receive/publish/search/
  citation loop is proved locally and on staging. Next E4 evidence should add
  a real browser UI confirmation and repeated query cycles with cost/citation/
  consent-friction metrics.
- **Carry-forward:** evidence
  `docs/reports/mission-22/evidence/e4-staging-live-consent-loop.json`;
  staging deployments `8e578682` and `976fb46a6`.
- **Next probe:** obtain/provision a converted/passkey browser test account for
  E1 file-open on `choir.news` and repeat E4 consent through the browser card
  (optional chat model turn) while measuring provider calls avoided/citation
  correctness; request live guest environment + paid-round authorization for
  E3.
