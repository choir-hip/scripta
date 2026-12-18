# What the last two days proved about Scripta on Choir

December seventeenth, two thousand twenty-six. This letter covers December sixteenth and seventeenth, and replaces the earlier partial notes on this work.

We proved on deployed staging that a Scripta document can be published to Choir's shared corpus with explicit consent, that the next search finds and cites it with the same route, content hash and retrieval span, and that a real browser can open a Scripta-created Workspace file through the choir.news Files app using secure session cookies. The corpus loop and the cookie-session file path work in live staging. The remaining big gaps are the real passkey conversion ceremony, a real coding pull request on GitHub, a live capsule and judge round, and the local Mac computer.

That matters because the mission is not to keep adding local mocks. It is to make Scripta a real client of Choir, with Choir accounts, a Choir computer whose files open on choir.news, and a shared corpus where consented work is indexed and cited. I built the local slices for those pieces and then took the corpus loop through a real staging deployment. The probe caught two identity mistakes that local tests had missed, so the live reading changed the code rather than just confirming it. If you are listening on the phone, the next useful action is to get a passkey or converted browser account in place so we can finish the browser proof and repeat the consent card in a real browser.

## The client slices took shape

Across Wednesday and Thursday I built the first Scripta client pieces. The files gateway now speaks Choir's computer files route and can create a Workspace file that opens on choir.news. The code module discovers repositories in the workstation and turns a committed feature branch into a reviewed pull request proposal. The desk work added a host-served MCP socket, a capsule completion gate with checks and a bounded change read, and guest packaging for the desk server. The corpus work added Choir-first search with a web fallback, a consent-gated Scripta document handoff, a stored receipt table, a chat consent card, and one canonical span identifier shared by publication and search.

Local tests were green, and both repositories passed their pull-request checks and merged. I deployed the merged Scripta and Choir commits to staging, applied the two Scripta migrations to the staging database, and linked a disposable Scripta account to the existing Choir test account and computer. Then I uploaded one Markdown document as that account.

## The live loop worked, after two real fixes

The first live consent attempt was refused for missing consent, and a deliberately wrong content hash was refused as stale. Both were the behavior we wanted. The first valid publish failed with a server error. The staging logs showed that Scripta had sent its own internal user identifier as the consent owner, while Choir correctly required the authenticated Choir account. Choir also required the provenance user identifier to equal its own owner, which would erase the Scripta provenance.

I fixed both sides. Scripta now sends the linked Choir account identifier as the consent owner and keeps the Scripta user identifier in provenance. Choir now accepts that distinct Scripta provenance while still checking the consent owner against the Choir credential. I landed both fixes, redeployed staging, and retried.

The retry returned success. Choir created a publication with a public route, a retrieval source, a canonical span and a citation. Scripta stored the receipt row with the exact document version and content hash. Replaying the same consent was idempotent. The next Choir search returned one result with the same publication, route, content hash, source and span. Scripta's own search adapter against deployed Choir returned the corpus hit and kept the quoted sentence in its snapshot, with no web search fallback. Queries for a private marker and an older computer file marker returned nothing from the corpus.

## A real browser opened the Workspace file

After the corpus probe I tested the browser file path. I created a short lived test account session, checked that the live auth service accepted it, and loaded the secure cookies into a fresh Chromium browser for choir.news. The inline file address returned the Scripta test marker with status two hundred. The desktop showed the Files icon and opened the Files app. I clicked through Workspace, then out, then the Scripta test file, and the marker text appeared in the browser with no page errors. I deleted the temporary refresh session row and removed the cookie files afterward.

This proves the cookie-session Files app path for the disposable Choir test account. It does not prove the real passkey sign-in ceremony or the Scripta logged-out conversion browser flow, because I minted the test session on the host for this probe.

## What the reading changes

The useful lesson is that the account boundary between Scripta and Choir is real, and it only shows up when two deployed systems talk to each other. A local fixture that uses one identifier for both sides hides that problem. The handoff contract now keeps two identities separate: the Scripta user who owns the document, and the linked Choir owner who authenticates and grants publication consent.

The second lesson is that a safe consent path must be tested for refusal as well as success. The live probe exercised missing consent, wrong hash, valid consent, replay and private exclusion. The browser consent card itself is covered by component tests and calls the same authenticated route, but a real browser click is still not proved.

I cleaned up the disposable staging objects. The temporary computer-bound Choir key was revoked and confirmed unusable, its secret files were deleted, and the disposable Scripta staging user was deleted; its link, document and receipt rows are gone. One test publication remains in the staging corpus as the record of the probe.

## What remains open

The end-to-end outcomes outside the corpus and cookie-session file probes are still unproved. The browser cookie-session file path works with a minted test-account session, but the real passkey sign-in ceremony and the Scripta logged-out conversion browser flow still need a human passkey or converted account. The coding work has local repository and pull-request evidence but no real GitHub pull request or Mac and iPhone flow. The desk work has local host and completion-gate evidence but no live claude-mode capsule, paid judge round or second-driver swap. The local Mac computer remains unimplemented and waits on the Choir guest work.

The corpus loop also still needs a browser consent click, an optional chat-model turn and several cycles of cost, privacy and citation-friction readings. The staging probe was model-free, so it proves the mechanical loop, not the economics or the user experience over time.

## One thing to remember

The deployed corpus loop and the browser file-open path are real now, and the live deployment found the identity bug that local tests could not. If I were holding the phone, I would finish the real passkey conversion ceremony and the browser consent card next, then run repeated corpus cycles to measure whether Choir answers really save web searches and improve citations.

## Names and receipts

- Report date: December 17, 2026; reported work span: December 16–17, 2026.
- Scripta live staging commit: `8e578682585514cc3b8c665a83d9b0e4b034347e` on `https://choir-ip.com`.
- Choir live staging commit: `976fb46a6d9d269dbbcaca5cd4a583eb0d9a1a03` on `https://choir.news`.
- Scripta merge for the main client slice: PR `choir-hip/scripta#13`; owner/provenance fix: PR `#14`.
- Choir merge for the client slice: PR `choir-hip/go-choir#112`; owner/provenance fix: PR `#113`.
- Live probe evidence: `docs/reports/mission-22/E4-deployed-staging-consent-loop-2026-12-17.md` and `docs/reports/mission-22/evidence/e4-staging-live-consent-loop.json`.
- Mission file: `goals/mission-22-scripta-choir-client.md`.
- Publication: `pub-9dd4133d7987d822ef63fe364594d49a`, version `pub-9dd4133d7987d822ef63fe364594d49a-v1`, route `/pub/texture/mission22-live-retention-note-pub9dd4133d7`.
- Canonical span: `obj:choir.retrieval_span:NTg4NWFhZmMtZWI4NS00MjU1LTk4MTgtZDUyMTAyMGJkY2Uy:key-0c26b63487be00c4763b9a167cf2531985c164960be37add16b69bd2eae3fb3a`.
- Document `71d69b76-adfc-41d2-99a6-17f2b194feba`, version `f5996388-a593-46ea-942f-6facfb17d637`, content SHA-256 `d23f836d4db7fc3772a80c6e7cd0413035bd847ac5ffa71daf35905a1e8a4ef7`.
- Temporary Choir key `ak_7fc20628-c095-40fb-957b-c2ce488b5af9` revoked; disposable Scripta staging user `eb4bd06b-05d7-4c74-9186-ad007551bfc1` deleted.
- E1 browser evidence: `docs/reports/mission-22/E1-browser-cookie-session-file-open-2026-12-17.md`, `docs/reports/mission-22/evidence/e1-browser-cookie-session-open.json`, screenshot `docs/reports/mission-22/evidence/e1-browser-file-open.png`.
- Test account `5885aafc-eb85-4255-9818-d521020bdce2` and computer `computer-6c50d6e566143ae32cdb660faa60e24d` used for the browser file-open probe; temporary refresh session deleted.
- Docs evidence PR: `choir-hip/scripta#15` branch `docs/mission-22-live-e4-evidence`.
