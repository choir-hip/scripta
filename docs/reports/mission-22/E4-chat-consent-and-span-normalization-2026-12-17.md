# E4 — Chat/UI consent elicitation and canonical span-id contract (2026-12-17)

- **Hypothesis:** a Scripta owner can be asked in chat to publish one exact
  document version to the public Choir corpus, consent through an explicit UI
  confirmation bound to their session, and receive a verified publication
  receipt the assistant can use for the next citation; publish receipts and
  retrieval-search citations name the same canonical span.
- **Expected reading that would change the next move:** if consent could be
  granted without an explicit confirmation, if a client could spoof owner/time
  or feed an unverified receipt into the conversation, or if publish-time
  `retrieval_span_ids` still differed from `SearchPublished`'s `span_id`, fix
  those boundaries before any live deployment.
- **Smallest real probe:** local Vitest suites for the new chat tool, UI card,
  route consent binding, receipt verification, request validation and tool
  fencing; plus full go-choir `internal/platform` and `internal/proxy` tests
  (throwaway PostgreSQL) checking publish/replay/search span identity.
- **Boundary / consent:** local tests/fixtures only; no live deploy, no live
  publication, no spend. All consent text/test bodies are synthetic.

## Code changed (Scripta working tree)

- `backend/src/modules/choir/choir.corpus.ts`:
  - resolves the sealed linked Choir identity credential from
    `choir_identity_links` and attaches it as the Choir bearer token to the
    handoff request, refusing unlinked users or a credential for another host
    before any body is sent;
  - `prepareScriptaDocumentForCorpus` loads the exact version text/hash/title
    without contacting Choir;
  - `bindCorpusConsentToSession` binds explicit browser confirmation to the
    signed-in user and server time, ignoring client principal/timestamp;
  - `publishScriptaDocumentToCorpus` persists a receipt row through
    `choir_corpus_publications` and rejects receipts whose content hash differs;
  - `findCorpusPublicationReceipt` reads receipts through the choir facade.
- `backend/src/modules/choir/choir.routes.ts`: authenticated
  `POST /choir/corpus/publications` uses session-bound consent.
- `backend/migrations/20261217_02_choir_corpus_publications.sql` +
  `backend/schema.sql`: additive service-role-only receipt table for verified
  publication/route/retrieval/citation metadata (document/version/content hash
  consent binding).
- New chat tool `publish_to_corpus`
  (`backend/src/modules/chat/engine/tools/corpusPublishTools.ts`,
  `toolSchemas.ts`, `streaming.ts`, `toolDispatcher.ts`, guardrail/stub/step
  metadata): offered only for configured corpus publication in private,
  interactive, non-Auto-Mode turns; creates a `corpus_publish` ask_inputs item
  with document/version/title/filename/content SHA-256 and untrusted purpose.
- Contracts (`packages/contracts/index.d.ts`): `CorpusPublishRequestItem`,
  `corpus_publish` response variant, `CorpusPublicationRequest` and
  `CorpusPublicationReceipt`.
- Request/context handling (`requestValidation.ts`, `contextBuilders.ts`):
  validates `corpus_publish`, stores only the publication id from the client,
  verifies it against the owner's stored receipt, fills route/version/hash from
  the server record, and tells the model only verified outcomes.
- Frontend: `CorpusPublishRequestField.tsx` shows exact version/title/hash and
  requires an explicit consent checkbox before posting to
  `/choir/corpus/publications`; `AskInputPopup.tsx`, `EventBlocks.tsx`,
  `assistantTurnStream.ts` and `mikeApi.ts` render/handle the new card and
  sanitize live frames.
- Tests added/updated: `choir.corpus.test.ts`, `choir.routes.test.ts`,
  `corpusPublishRequests.test.ts`, `AskInputPopup.corpusPublish.test.tsx`,
  `streamingPersonalToolFence.test.ts`, `assistantTurnStream.test.ts`,
  request validation/python docs/architecture/migration-ledger checks.

## Code changed (go-choir working tree)

- `internal/platform/service.go`: `PublishTexture` now returns the canonical
  retrieval span object id in `retrieval_span_ids`; `replayedPublication`
  reads and returns the same canonical retrieval source/span ids.
- `internal/platform/scripta_corpus_handoff_test.go`: strengthened to require
  publish span == replay span == `SearchPublished` span id for the same
  handed-off publication.
- Choir proxy receiver from the previous slice still returns the receipt
  fields unchanged.

## Observations (evidence class: local test)

```text
backend targeted suites -> 11 files, 254 tests passed
frontend targeted suites -> 3 files, 131 tests passed
nix develop -c env GOFLAGS=-mod=mod go test ./internal/platform ./internal/proxy -count=1
-> ok internal/platform 510.905s
-> ok internal/proxy 11.241s
backend/frontend/contracts/test typechecks -> clean
gofmt -l changed Go files -> clean
git diff --check in both repos -> clean
```

What the tests proved locally:
- the consent card stays disabled until the checkbox is checked; declining
  sends no request; confirming sends the exact document/version/hash consent
  and only the publication id back into the chat response;
- route consent binding ignores spoofed `granted_by`/`granted_at` and stamps
  the signed-in user and current time;
- a corpus receipt is accepted into the transcript only when the stored
  receipt matches owner, document, version and content hash; otherwise it is
  recorded as not published;
- `publish_to_corpus` is offered only when configured for private interactive
  turns and withheld in shared/guest/Auto Mode/non-interactive turns;
- the go-choir real-platform-store flow returns the same canonical span id
  from publish, replay and retrieval search.

## Interpretation

1. The E4 publication loop now has an explicit in-chat consent path and a
   server-verifiable receipt trail, plus one canonical span-id form across
   publication and retrieval citation.
2. Remaining distance to the mission's end-to-end claim is deployment and real
   measurement, not local contract shape: no live Choir receiver call, browser
   session, corpus ranking/citation metrics or staging migration was run.
3. The receipt table is additive/service-role-only and was not applied to any
   live database; applying it requires owner/deploy authorization.

## Decision

- **Deepen / pivot / stop:** deepen E4 toward a disposable deployed
  publication/query with metrics, once owner authorizes a staging deploy and
  Choir auth/link credentials.
- **Goal/doc/contract change:** goal card updated with the consent-elicitation
  and span-normalization evidence; `CorpusPublishRequestItem` and corpus
  receipt API types added to contracts; publish and search span ids unified.
- **Carry-forward:** Scripta and go-choir working-tree changes plus evidence
  `docs/reports/mission-22/evidence/e4-chat-consent-and-span-normalization.json`.
- **Next probe:** deploy to a disposable/staging Choir environment with a test
  account, run a real chat `publish_to_corpus` confirmation, measure
  query -> publish -> index -> cite -> next query cost/privacy/citation
  readings, and separately request Choir auth review/deploy plus
  converted/passkey test account for E1 and live environment/authorization for
  the E3 capsule/Jev round.
