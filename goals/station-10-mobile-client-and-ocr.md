---
definition_version: 4
readiness: intent
---

# Station 10: Ingestion OCR/Retrieval & Native Mobile Client

> **Incomplete — retained intent, not implementation authorization.** This file
> holds two distinct outcomes: the original Phase 6 ingestion/OCR/retrieval
> half, and original Phase 7 native mobile. Neither is established as accepted in
> the reviewed record. Invalid mobile-build/retrieval recipes have been removed;
> source behavior is distinguished from missing product acceptance below. See
> [`TRIAGE.md`](TRIAGE.md) §3. [`STATUS.md`](STATUS.md) is the authoritative
> agenda; promotion is an owner course decision, not an assistant default.

## Retained goals (desired)

1. **Ingestion/OCR/retrieval** (original Phase 6): scanned-PDF OCR fallback so
   legacy scans are readable, extracted text chunked into `document_chunks`
   and retrieved through hybrid search (trigram + keyword today; pgvector only
   when infrastructure supports it), with extraction provenance and no silent
   blank pages.
2. **Native mobile** (original Phase 7, superseded on store posture by
   `goals/mission-21-group-chat.md` Station S7/S10 and `docs/app-store-readiness.md`):
   a bundled signed iOS/Android Capacitor client for organisation-hosted
   servers (with optional enterprise MDM single-server override via
   `APP_SERVER_URL`). By default `mobile/capacitor.config.ts` omits `server.url`
   so the app boots from its signed local `webDir: "www"` bundle, presents an
   organisation server-selection screen (`mobile/www/server-select.mjs`), uses
   one shared native SQLite crypto store via `@mike/chat-crypto`
   (`D-MOBILE-STORE`, zero WASM in the mobile WebView), enforces
   `event_id_only` push notifications with iOS NSE / Android data-only local
   decryption and harmless `"New message"` fallback, declares
   `ITSAppUsesNonExemptEncryption = true`, and keeps `news.choir.scripta` as a
   placeholder identifier until S10 owner sign-off. Phone-browser/Tailscale
   access remains a separate usability track.

## Constraints to preserve

- No confidential matter text in push payloads; detail appears only behind the
  biometric gate.
- The app window blurs immediately on backgrounding (a native cover is needed
  for the app-switcher snapshot race).
- Matter content does not live on the device; the shell caches session material
  and non-secret settings only. Session tokens belong in Keychain/Keystore,
  never in `@capacitor/preferences`.
- OCR must never contact a CDN (vendored language data ships in-repo); a page
  that cannot be read keeps an explicit pending marker, never a silent empty
  page.

## Source implemented (inspected 2026-10-07)

Ingestion/OCR/retrieval:

- `lib/pdfText.ts` runs real tesseract.js OCR with vendored `tessdata` (no
  CDN), conservative scan detection, per-page markers (" — OCR", " — scanned
  image, OCR pending"), a 30 s per-page timeout with worker suspension, and
  `needsOcr` surfaced to the `document.precompute_text` job.
- `modules/retrieval/` implements chunking, `indexVersionChunks`
  (delete/insert of `document_chunks`) and `searchChunks` (trigram + keyword
  RPCs with reciprocal-rank fusion in-module).

Native mobile:

- Mobile (`mobile/`):
  - `mobile/capacitor.config.ts` omits `server.url` by default to boot the signed
    local `www/` bundle (with optional `APP_SERVER_URL` / `MIKE_SERVER_URL` MDM
    override); `mobile/www/index.html`, `mobile/www/server-select.mjs`, and
    `mobile/www/offline.html` implement organisation server selection without
    defaulting to `choir-ip.com`.
  - `mobile/plugins/chat-crypto/` (`@mike/chat-crypto`) provides the native
    SQLite hybrid crypto plugin interface (App Group shared store with
    `isExcludedFromBackup = true` on iOS; `noBackupFilesDir` on Android; fails
    closed until `HybridCryptoFFI` is linked) and `buildEventIdOnlyPusherConfig`.
  - `mobile/ios-extensions/NotificationService/` (`NotificationService.swift`,
    `Info.plist`) and `ContentFreePushHandler.java` provide decrypt-only
    `event_id_only` push handling with `"New message"` fallback;
    `mobile/scripts/ios-project.mjs` and `configure-ios.mjs` write
    `ITSAppUsesNonExemptEncryption = true` and `remote-notification` background
    mode; `configure-android.mjs` adds `POST_NOTIFICATIONS`.
  - Unit tests in `mobile/scripts/*.test.mjs` verify URL normalization,
    bundle/no-WASM invariants, plugin fail-closed/reset-refusal guarantees,
    and iOS/Android native project configuration. Biometric gate, real-device
    signing, `HybridCryptoFFI` binary linking, and S10 store credentials remain
    open until S10 owner sign-off.

## Observed limits (dated audit observations, not runtime claims)

- OCR stops after 10 pages per document (`OCR_MAX_PAGES_PER_DOCUMENT = 10`);
  further scanned pages keep the pending marker.
- The retrieval module has no production callers: nothing in the ingestion path
  calls `indexVersionChunks`, chat wiring is explicitly deferred in the module,
  and no pgvector implementation exists. Dormant, not deleted.
- Unit tests exist (`lib/pdfText.test.ts`, `pdfText.integration.test.ts`,
  `modules/retrieval/__tests__/hybridRetrieval.test.ts`); they pin module
  behavior, not ingestion/retrieval acceptance.
- The export-vs-server-origin decision is settled for chat by `D-MOBILE-STORE`
  and Mission 21 S7: `mobile/` boots from a signed local `www/` bundle with
  native SQLite hybrid crypto (`@mike/chat-crypto`), never server-delivered
  WebView crypto. Optional `APP_SERVER_URL` remains available only for
  enterprise MDM single-server builds.

## Unresolved acceptance outcomes

- Ingestion/OCR: full-scan coverage beyond the 10-page cap (or an explicit
  product decision); real scanned legacy PDFs accepted; OCR text indexed into
  `document_chunks` from the real ingestion path and retrieved from chat with
  provenance retained; pgvector only when infrastructure supports it.
- Mobile: the export-vs-server-origin decision; generated native projects;
  device security proof (biometric lock, blur/native cover, backup exclusion,
  neutral push payloads); MDM/VPN distribution and a real-device run.

## Mapping

- Original Phase 6 ingestion half + original Phase 7 → this station
  (`TRIAGE.md` crosswalk). STATUS: "Original Phase 7: native mobile/MDM
  remains a scaffold/later track. Immediate phone-browser/Tailscale usability
  is separate and not deferred with it."
- TRIAGE outcomes: "OCR/chunk ingestion/retrieval" and "Native mobile".
- Proposed course D: scaled ingestion/retrieval and native mobile as separate
  later outcomes.
