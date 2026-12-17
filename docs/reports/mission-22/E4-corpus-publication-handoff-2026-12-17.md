# E4 — Consent-gated Scripta-document to Choir corpus handoff (2026-12-17)

- **Hypothesis:** a Scripta document version can be handed to the shared Choir
  corpus only with fresh explicit consent tied to the exact content hash, and
  the returned publication/retrieval provenance can be cited on the next
  Scripta query.
- **Expected reading that would change the next move:** if any missing/false/
  wrong-principal/stale consent or changed content can still reach the handoff
  endpoint, or a published work cannot be retrieved/cited next query, fix the
  handoff contract before building UI elicitation.
- **Smallest real probe:** Scripta's real `publishScriptaDocumentToCorpus`
  service and `searchWithCorpusFallback` against a local HTTP fixture that
  validates the handoff request, enforces explicit consent, assigns a route,
  indexes the content, and serves `/api/platform/retrieval/search` with
  citation provenance. No real Choir server or deployment was called.
- **Boundary / consent:** local test server and test document only; no
  staging, no spend, no real publication.

## Code changed

- New `backend/src/modules/choir/choir.corpus.ts`:
  - `publishScriptaDocumentToCorpus(db, input, deps)` loads document access
    (`access.manage` / owner required), active version bytes, extracts
    text/Markdown/HTML, computes SHA-256, requires fresh (`<= 1h`) explicit
    `consent` with `granted: true`, matching principal, public document scope,
    and matching `content_sha256`;
  - builds `choir.corpus_publication_handoff.v1` containing source doc/version
    ids, title, content, hash, consent, and provenance metadata;
  - posts to configured `CHOIR_CORPUS_PUBLISH_URL`; validates the receipt
    (`publication_id`, `publication_version_id`, `route_path`, `content_hash`,
    retrieval source/span/citation/consent ids) and returns source summary.
- `backend/src/modules/choir/choir.routes.ts`: authenticated
  `POST /choir/corpus/publications` (`choirCorpusRouter`, mounted at `/choir`
  in `backend/src/app.ts`) calling the service; no-store cache header.
- `backend/src/modules/choir/choir.service.ts`: named facade exports.
- `backend/.env.example`: documents `CHOIR_CORPUS_PUBLISH_URL`.
- Test: `backend/src/modules/choir/__tests__/choir.corpus.test.ts` — real
  local HTTP fixture validates consent/hash, indexes the test work, and feeds
  the existing `ChoirAdapter`/`searchWithCorpusFallback` citation loop.

## Observations (evidence class: local test)

```text
npm test --prefix backend -- src/modules/choir/__tests__ \
  src/lib/search/__tests__ \
  src/modules/chat/engine/__tests__/webSourceEvents.test.ts \
  src/__tests__/architecture.test.ts src/__tests__/migrationLedger.test.ts
-> 10 passed | 2 skipped (12), 67 passed | 3 skipped (70)

npx tsc --noEmit -p backend/tsconfig.json -> clean
npm run typecheck:test --prefix backend -> clean
npm run typecheck:contracts --prefix backend -> clean
npm run typecheck --prefix frontend -> clean
git diff --check -> clean
```

The probe proved:
- five invalid consent cases (missing, `granted:false`, wrong principal,
  stale, content hash mismatch) failed before any HTTP handoff (`publishBodies`
  stayed empty);
- valid publish sent the `choir.corpus_publication_handoff.v1` payload with
  provenance and received publication/retrieval/citation ids;
- the next Scripta `searchWithCorpusFallback("retention schedule")` hit the
  Choir corpus (no web fallback), returned the `/corpus/scripta/doc-1` route
  with publication/version/span/content citation metadata, and stored a
  snapshot containing the quoted sentence;
- an unpublished private marker was absent from the corpus and fell back as a
  corpus miss.

## Interpretation

1. The Scripta-side publication handoff is now explicit and fail-closed:
   ownership + fresh hash-bound consent are checked before any payload leaves
   Scripta, and the retrieval/citation metadata flows back into Scripta's
   corpus search result and snapshot.
2. The Choir-side receiving endpoint and indexing are still represented by the
   local fixture; the handoff schema/endpoint needs a Choir contract review
   and implementation (or an adapter to an existing Choir publication route)
   before a real corpus write. The authenticated API route is the handoff
   surface; chat/UI elicitation for the consent prompt is not wired yet.
3. No real corpus query or cost/privacy/citation metrics were collected.

## Decision

- **Deepen / pivot / stop:** deepen E4; the consent/content/provenance
  handoff and next-query citation loop work locally, so next is the Choir-side
  receiver contract/review and the chat consent-elicitation surface, then real
  corpus metrics.
- **Goal/doc/contract change:** E4 carrier/evidence updated in the goal card;
  `CHOIR_CORPUS_PUBLISH_URL` documented.
- **Carry-forward:** Scripta working tree files above;
  `docs/reports/mission-22/evidence/e4-corpus-publication-handoff.json`.
- **Next probe:** implement/review a Choir receiver (or map the handoff onto
  Choir's existing publication path) and elicit explicit corpus publication
  from a Scripta chat answer; in parallel request Choir auth review/deploy +
  converted test account for E1 and authorization/live environment for E3.
