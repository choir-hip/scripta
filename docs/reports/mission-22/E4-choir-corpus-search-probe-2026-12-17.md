# E4 — Choir corpus search-first / fallback / citation probe (2026-12-17)

- **Hypothesis:** a Scripta `web_search` can try the shared Choir corpus of
  published works first, fall back to a configured web provider on a miss or
  corpus error, and cite a published test work with a stored snapshot while
  keeping private computer files out of the corpus.
- **Expected reading that would change the next move:** if corpus hits are not
  preferred, fallback does not happen on a miss, or a citation cannot be
  verified from the returned snippet/route, fix the provider/loop before
  building the publish handoff.
- **Smallest real probe:** Scripta's real `ChoirAdapter` and
  `searchWithCorpusFallback` against an in-test HTTP Choir retrieval-search
  fixture using the `RetrievalSearchResponse` shape; Keenable fetch stubbed for
  the fallback; a consent-gated local `/test/publish` fixture stands in for
  the not-yet-built Scripta-to-Choir publication/index bridge.
- **Boundary / consent:** local test server and test data only; no staging,
  no real publication, no spend.

## Code changed

- `backend/src/lib/search/types.ts`: `SearchProvider` gains `choir`;
  `SearchResult` gains `source` and Choir `citation` metadata.
- `backend/src/lib/search/providers.ts`:
  - `ChoirAdapter` calls `GET ${CHOIR_PLATFORM_URL}/api/platform/retrieval/search?q=...`,
    maps route paths to absolute Choir URLs, carries publication/span/content
    citation metadata, and bounds to `limit`;
  - `choirCorpusConfigured()` and `searchProviderName()` helpers;
    `getProviderAdapter("choir")` resolves the adapter.
- `backend/src/lib/search/engine.ts`:
  - `searchWithCorpusFallback(query, options)` tries Choir first when no
    explicit provider is named and `CHOIR_PLATFORM_URL` is configured; returns
    `{results, provider, corpus:{checked,hit,fallback_provider?,error?}}`;
  - fallback searches the configured provider; every provider's results are
    still stored as citation snapshots via the existing search snapshot path
    (extracted `rememberSearchResults`).
- `backend/src/modules/chat/engine/tools/toolSchemas.ts`,
  `toolDispatcher.ts`: `web_search` uses the corpus-first/fallback function,
  exposes `choir` as an explicit provider override, and includes `provider`
  and `corpus` metadata in the tool result and `web_search` event.
- `packages/contracts/index.d.ts`: `WebSearchEvent` gains optional `corpus`
  metadata and result `source`.
- Tests: new `backend/src/lib/search/__tests__/choirCorpus.test.ts` (real local
  HTTP fixture); updated `webSourceEvents.test.ts` for the new search path.
- `.env.example` continues to document `CHOIR_PLATFORM_URL` as the Choir base.

## Observations (evidence class: local test)

```text
npm test --prefix backend -- src/lib/search/__tests__/choirCorpus.test.ts \
  src/lib/search/__tests__/search.test.ts \
  src/modules/chat/engine/__tests__/webSourceEvents.test.ts \
  src/modules/chat/engine/__tests__/fetchWebPageDispatch.test.ts \
  src/modules/choir/__tests__ src/__tests__/architecture.test.ts
-> 8 passed | 2 skipped (10), 45 passed | 3 skipped (48)

npx tsc --noEmit -p backend/tsconfig.json -> clean
npm run typecheck:test --prefix backend -> clean
npm run typecheck:contracts --prefix backend -> clean
npm run typecheck --prefix frontend -> clean
```

The E4 fixture test showed:
- query 1 (`retrieval loop`) checked Choir, found no publication, fell back to
  Keenable, and stored the web result snapshot;
- the local consent-gated publish endpoint refused a write without
  `consent: true` (400) and accepted a test publication with consent (201);
- query 2 hit the Choir corpus, did not call the web provider, returned the
  Choir route URL and citation metadata, and stored a snapshot whose content
  verified the published snippet;
- a private computer marker was never in the published index; querying it fell
  back as a corpus miss.

## Interpretation

1. The search-first and fallback half of the E4 loop is now implemented in
   Scripta and probed locally: Choir hits win, misses fall back without losing
   the corpus-gap signal, and Choir results become verifiable citation
   snapshots with provenance metadata.
2. The publication/index half is still a local fixture: no Scripta-to-Choir
   publication/index endpoint was called because the current Choir publication
   API expects Choir-side Texture docs/revisions and owner/computer authority.
   The next E4 contract decision is how a grounded Scripta document (or
   extracted excerpt) is explicitly published with consent, provenance, and
   source/citation indexing.
3. No real Choir corpus was queried and no ranking/elicitation was tuned from
   private/public metrics yet; E4 remains an experiment in progress.

## Decision

- **Deepen / pivot / stop:** deepen E4; the search/citation substrate works,
  so next is the explicit Scripta-document → Choir publication/index handoff
  and cost/privacy/citation feedback metrics.
- **Goal/doc/contract change:** E4 station moved to working with this carrier;
  evidence path recorded in the goal card.
- **Carry-forward:** Scripta working tree files above; evidence
  `docs/reports/mission-22/evidence/e4-choir-corpus-search-probe.json`.
- **Next probe:** define and test a consent-gated publication bridge (with
  provenance + retrieval span/citation return) against a local Choir fixture
  or the Choir publication contract once reviewed; in parallel request Choir
  auth review/deploy + converted test account for E1 and authorization/live
  environment for E3.
