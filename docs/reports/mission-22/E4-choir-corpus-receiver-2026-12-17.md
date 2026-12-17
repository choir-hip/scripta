# E4 — Choir corpus receiver maps Scripta handoff onto publication/index (2026-12-17)

- **Hypothesis:** the Choir side can receive
  `choir.corpus_publication_handoff.v1`, validate its consent/content/provenance,
  and map it onto the existing `PublishTexture` path so route, retrieval spans,
  citations and graph indexing work without a second corpus stack.
- **Expected reading that would change the next move:** if Choir accepted a
  handoff without valid consent/owner/hash, or the published work did not
  appear in `SearchPublished` with the expected route/source/span provenance,
  fix the receiver mapping before wiring the public route/UI.
- **Smallest real probe:** GPT/Choir local platform service against a real
  throwaway PostgreSQL store (dbxtest), posting through the internal receiver
  and querying the existing `SearchPublished`; plus a local proxy handler test
  for authenticated `/api/platform/corpus/publications` owner binding.
- **Boundary / consent:** local test database and httptest servers only; no
  staging, no real publication, no spend.

## Code changed (go-choir working tree)

- New `internal/platform/scripta_corpus_handoff.go`:
  - `ScriptaCorpusHandoffRequest` and `PublishScriptaCorpusHandoff` validate
    schema, bounds, content SHA-256, fresh (`<= 1h`) explicit public document
    consent bound to the authenticated owner, and Scripta document/version
    provenance;
  - maps the handoff into `PublishTextureRequest` metadata/provenance and
    calls the existing `Service.PublishTexture`, keeping publication identity,
    public route, retrieval spans, citations and object-graph indexing in one
    Choir path;
  - `Handler.HandleInternalScriptaCorpusHandoff` serves
    `POST /internal/platform/publications/scripta-corpus?owner_id=...` for a
    trusted internal caller.
- `internal/platform/guest_reach.go`: registers the internal receiver route.
- New `internal/proxy/platform_scripta_corpus.go` + route entry in
  `internal/proxy/handlers.go`:
  - authenticated `POST /api/platform/corpus/publications`; derives `owner_id`
    from the Choir credential (never the body) and forwards to corpusd's
    internal receiver with host-internal auth.
- Scripta `backend/.env.example`: `CHOIR_CORPUS_PUBLISH_URL` now names
  `https://choir.news/api/platform/corpus/publications`.
- Tests:
  - `internal/platform/scripta_corpus_handoff_test.go` — real PostgreSQL
    platform store + `PublishTexture` + `SearchPublished` flow;
  - `internal/proxy/platform_scripta_corpus_test.go` — auth/owner binding and
    forwarding.

## Observations (evidence class: local test)

```text
nix develop -c env GOFLAGS=-mod=mod go test ./internal/platform \
  -run TestScriptaCorpusHandoffPublishesAndIndexesForRetrieval -count=1
-> ok (2.315s)

nix develop -c env GOFLAGS=-mod=mod go test ./internal/proxy \
  -run TestScriptaCorpusPublicationRequiresAuthAndBindsOwnerFromCredential -count=1
-> ok (0.519s)

gofmt -l on changed Go files -> clean
git diff --check in both repos -> clean
```

The receiver test proved:
- a missing internal caller was refused (403);
- missing/false consent, non-public audience, wrong owner, wrong consent hash,
  changed content, and wrong schema were all refused (400) before publication;
- a valid handoff returned 201 with publication/version/route/content hash,
  retrieval source/span IDs and citation IDs;
- replaying the same revision returned `Replayed: true` with the same
  publication/version;
- `SearchPublished("retention schedule")` found the new work with matching
  publication/version/title/route/content hash/source ID, a non-empty span ID
  and the quoted snippet.

The proxy test proved anonymous access is refused before corpusd is reached,
and an authenticated Choir session binds `owner_id=user-1` while forwarding the
handoff body unchanged.

## Interpretation

1. The Choir-side receiver now exists and reuses the one platform publication
   and retrieval-index path; Scripta's handoff schema validates fail-closed and
   the public proxy route binds the Choir owner from authentication.
2. The test surfaced one provenance detail: the publish response's
   `retrieval_span_ids` and the later search result's canonical `span_id` are
   different identifier forms for the same retrieval span; Scripta's citation
   metadata currently takes the search result's span ID, while the handoff
   response carries the publish-time ID. This should be normalized or
   documented in the final contract.
3. Chat/UI consent elicitation and real deployment/corpus metrics are not
   proven; no staging deploy or live Scripta-to-Choir call was made.

## Decision

- **Deepen / pivot / stop:** deepen E4; the receiver/index path works locally
  against the real platform store, so next is chat/UI consent elicitation and
  deployment/owner-auth wiring, then real corpus metrics.
- **Goal/doc/contract change:** E4 receiver/evidence recorded; Scripta env
  example endpoint aligned to the Choir.news proxy route.
- **Carry-forward:** go-choir working tree files above; Scripta env change;
  `docs/reports/mission-22/evidence/e4-choir-corpus-receiver.json`.
- **Next probe:** wire explicit consent elicitation into Scripta chat/UI for a
  grounded document and run a disposable end-to-end publication/query against
  a deployed Choir if auth/deploy allows; request Choir auth review/deploy and
  converted test account for E1 and live environment/authorization for E3.
