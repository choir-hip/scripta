# Mission 21, S3.7f F0: how the web app loads the crypto module (probe)

Date: 2026-12-12. Base: `origin/main` at `db01b5b4`. Next.js 16.4.5
(Turbopack), TypeScript 5.9.3 (web app) and 7.0.2 (`packages/chat-crypto`),
Node 22.19, Google Chrome 159 headless (Playwright 1.63 driving the
installed Chrome), Docker 28.0.1 on Apple silicon (arm64). The binding came
from the shared build folder and passed `bash packages/chat-crypto/binding.sh
--check`; no Rust was built. The probe code is commit `0d107e6f` on the
local lane branch `s37f-probe` (not pushed, not for `main`).

## Recommendation: variant (a), a checked prebuild copy

Copy the checked-in release into `frontend/src/vendor/chat-crypto/` before
every build, checking every file against a SHA-256 manifest. Keep the
`.wasm` beside the binding's JavaScript, and let Turbopack fingerprint it.
The design report's §E.4 (a) needs only small additions. It was the only
variant that builds with `turbopack.root` unchanged, and it ran end to end
in a production build, in dev and in the Docker image.

What a builder does:

1. **The release** (S3.7f's checked-in artefact):
   `packages/chat-crypto/release/` holds `binding/` (exactly the binding
   package's `files` list: `index.mjs`, `index.d.ts`, `package.json`,
   `LICENSE`, `NOTICE`, `BUILD-INFO`, `pkg/matrix_sdk_crypto_wasm_bg.js`,
   `pkg/matrix_sdk_crypto_wasm.d.ts`, `pkg/matrix_sdk_crypto_wasm_bg.wasm`,
   `pkg/matrix_sdk_crypto_wasm_bg.wasm.d.ts`; the browser needs only
   `index.mjs`, `pkg/*_bg.js` and the `.wasm`). It also holds `js/` (the
   `dist/` emit without `testing/`) and `release-manifest` (`shasum -a 256`
   lines, paths relative to `release/`). The probe's copy had 42 files and
   6.2 MB. Do not copy the shared build folder's `pkg/` with `cp -R`: it
   also holds `matrix_sdk_crypto_wasm_bg.debug.wasm` (8.5 MB) and
   `.symbols` (3.2 MB), which are not in the package's `files`. Do not name
   the folder `dist` or `build`: the root `.dockerignore` drops `**/dist`
   and `**/build` from the image's context.
2. **`frontend/scripts/copy-chat-crypto.mjs`** (43 lines in the probe). It
   reads the manifest and refuses (exit 1, naming each file) on a missing
   file, a file not listed, or a SHA-256 mismatch. Otherwise it replaces
   `src/vendor/chat-crypto/` with the listed files. Improvement over the
   probe: delete the old vendor folder before checking, so a failed check
   cannot leave a stale copy that `next dev` would serve.
3. **`frontend/package.json`**: run the script first in both `predev` and
   `prebuild`: `"prebuild": "node scripts/copy-chat-crypto.mjs && node
   scripts/copy-phonon-tts.mjs && node scripts/copy-voice-web.mjs"`.
4. **The worker**, `frontend/src/app/lib/chat/crypto.worker.ts`:
   ```ts
   import * as binding from "@/vendor/chat-crypto/binding/index.mjs";
   import { forbidTestDoubles } from "@/vendor/chat-crypto/js/index.js";
   import { WasmCrypto, type HybridBinding } from "@/vendor/chat-crypto/js/wasm/index.js";
   import { serveCryptoPort } from "@/vendor/chat-crypto/js/worker-protocol/index.js";
   forbidTestDoubles();
   await binding.initAsync();
   serveCryptoPort(self, (transport) =>
       new WasmCrypto({ binding: binding as unknown as HybridBinding, transport }));
   ```
   The cast is needed today (see "Found wrong", item 1). The page imports
   `CryptoWorkerClient` from `@/vendor/chat-crypto/js/worker-protocol/index.js`
   and spawns the worker with
   `new Worker(new URL("./crypto.worker.ts", import.meta.url), { type: "module" })`.
5. **Ignore lists.** Add `frontend/src/vendor/chat-crypto/` to `.gitignore`.
   Add it to the root `.dockerignore` too: not required, since prebuild
   copies again in the image, but it keeps the host's copy out of the
   context. Add `"src/vendor/**"` to `globalIgnores` in
   `frontend/eslint.config.mjs`: `eslint` on the vendored JS gives 2 errors
   (`no-this-alias` in `driver.js`, `no-array-constructor` in the binding)
   and 15 warnings.
6. **`frontend/Dockerfile`**: add
   `COPY packages/chat-crypto/release /packages/chat-crypto/release` after
   the `packages/brand` COPY, before `RUN npm run build`. In the image,
   `../packages` from `/app` is `/packages`, so the script's relative path
   works unchanged (observed).
7. **Architecture test**: it passes unchanged, because the imports stay
   inside `frontend/`. Add one rule: `src/vendor/chat-crypto` is
   git-ignored, the Dockerfile COPYs `packages/chat-crypto/release` to
   `/packages/chat-crypto/release`, and no production file imports a
   `testing` path.
8. **Coverage**: `vitest.config.mts` measures `src/app/lib/**`, so the
   worker file counts against the floor. Either exclude it or keep the
   worker file to the six lines above.

## Results by variant

"Chrome" means: the worker started, then `open` on a memory store, `health`,
`close`, `open` on an IndexedDB store with a passphrase, `health`, `close`
and `destroy` all returned `ok`, using the real binding.

| Variant | `next build` | Worker chunk | `.wasm` | Chrome | Docker image |
|---|---|---|---|---|---|
| (a) prebuild copy into `src/vendor/`, root unchanged | passes (1 min 52 s) | yes, its own chunks | emitted, fingerprinted, fetched from `/_next/static/media/` | passes in production and in dev | passes (build and run) |
| (b) `paths` alias `@chat-crypto/*` → `../packages/chat-crypto/release/*`, root unchanged | **fails**: 6 × `Module not found: Can't resolve '@chat-crypto/binding/index.mjs'`, "Import map: aliased to relative '../packages/chat-crypto/release/binding/index.mjs' inside of [project]/". `tsc` passes, so only the bundler catches it. | – | – | – | not built |
| (c) same alias, `turbopack.root: path.join(__dirname, "..")` | passes (1 min 46 s, the same within noise) | the same chunks as (a) | the same | passes in production | not built; see below |
| (d) `file:` dependencies (`chat-crypto` → `../packages/chat-crypto`, `hybrid-crypto-wasm` → `../packages/chat-crypto/release/binding`), root unchanged | **fails**: `Module not found: Can't resolve 'chat-crypto'` (npm links outside the root) | – | – | – | not built |
| (d) with the root widened as in (c) | passes | the same | the same | passes in production | not built |

The details for (a):

- **Worker chunks.** The page's `new Worker(new URL(...), { type: "module" })`
  becomes Turbopack's helper. That helper starts a shared bootstrap,
  `static/chunks/turbopack-worker-<hash>.js` (927 B), with the chunk list in
  the URL fragment (`#params=`). The bootstrap loads the worker's chunks
  with `importScripts`, so the running worker is a classic worker whatever
  `type` says [inferred from the emitted code; it ran]. Top-level `await`
  in the worker entry works: Turbopack wraps it as an async module. The
  worker's own chunks are 253,661 B (binding JS, driver, worker entry) and
  12,514 B. The page chunk is 12,585 B and includes `CryptoWorkerClient`.
- **A stray file.** Turbopack also emits the worker's TypeScript source,
  verbatim, as `static/media/crypto.worker.<hash>.ts`. Nothing fetches it.
  The voice workers already ship the same way:
  `browserModels.worker.<hash>.ts` and `vad.worker.<hash>.ts`. It is
  served publicly like any static file [inferred]. This is harmless for
  AGPL source, but builders should know it is there.
- **The `.wasm` in the build** is `.next/static/media/
  matrix_sdk_crypto_wasm_bg.2woth9zixgwf7.wasm`, with a SHA-256 equal to
  `BUILD-INFO`'s (`cd67a767…`). Turbopack rewrote the binding's
  `new URL("./pkg/…wasm", import.meta.url)` to that path.
- **The same output on host and in the image.** The Docker build
  (linux/arm64) produced chunks and a `.wasm` with the same names as the
  macOS host build, so the same content hashes.
- **Dev mode** loads the worker as `src_app_lib_chat_crypto_worker_ts_*.js`
  chunks. React Strict Mode starts the effect twice, so two workers are
  spawned in dev. The client must `terminate` the worker on unmount. (The
  dev server must also be opened as `localhost`: from `127.0.0.1`, Next
  blocks HMR and the page never hydrates. That is a quirk of the test
  setup only.)

**(c) and (d) widened.** These work on the host, but in the image `/app/..`
is `/`, so the Turbopack root would become the container's root folder
[inferred, not built]. The output file tracing listed no file under
`packages/`. Variant (d) also changes `package.json` and the lock file:
`npm ci` in the image would need the packages copied before it, which
breaks the layer cache on every release change [inferred]. And it makes
`chat-crypto/testing` importable by name from production code. Neither
gains anything over (a).

## 2. How the `.wasm` is loaded

The browser entry, `binding/index.mjs` (`import` → `default` in its
`exports`; the custom `matrix-org:wasm-esm` condition is not enabled, and
Turbopack picked `index.mjs` in (d)), sets
`defaultURL = new URL("./pkg/matrix_sdk_crypto_wasm_bg.wasm", import.meta.url)`
and loads it with `WebAssembly.instantiateStreaming(fetch(url), …)`.
`initAsync(url?)` accepts a `URL` or a string, never bytes. It remembers
its first promise, so a later `initAsync()` without arguments (which
`WasmCrypto` makes before opening) reuses the first one. So the app can
choose the URL (for example a file in `public/`), but there is no reason
to: with the default, Turbopack emits and fingerprints the file. A
`public/` copy would leave a second, unused 5.4 MB asset in the build
[inferred: not built].

`instantiateStreaming` needs `Content-Type: application/wasm`. Observed on
`next start`, on the host and in the image: `application/wasm`,
`Content-Encoding: gzip`, `Cache-Control: public, max-age=31536000,
immutable`. In dev, the type is the same, with `no-cache, must-revalidate`.
The staging Caddy (`infra/node-a/staging.nix:414`, `:459-466`) adds
`encode zstd gzip` and `X-Content-Type-Options nosniff`, and leaves
`Content-Type` alone [read, not run].

## 3. Headers

- **There is no CSP anywhere in the web app's path.** There is no
  `headers()` in `frontend/next.config.ts`, `frontend/src/proxy.ts` sets
  only `Cache-Control` on `/`, and the staging Caddy header block has
  none. (The backend's `PAGE_CSP` and `SITE_CSP` cover published pages
  only.) Nothing needs to change for the worker or the WASM to run today.
- **If a CSP is added later**, it needs:
  - `script-src 'self' 'wasm-unsafe-eval'`. The worker's chunks arrive by
    `importScripts`, which `script-src` governs.
  - `worker-src 'self'`. The bootstrap is a same-origin URL, with no
    `blob:`.
  - `connect-src 'self'` for the `.wasm` fetch.
  - On the page, the homeserver's origin in `connect-src`, because the
    client's transport, not the worker, calls the homeserver.

  All of this is inferred from the emitted code; no CSP was tried.
- **No cross-origin isolation is needed.** The binding's JavaScript and
  `index.mjs` contain no `SharedArrayBuffer` and no `Atomics.`. The
  module's `target_features` section has no `atomics` or `shared-mem`.
  The worker ran without COOP or COEP.

## 4. Size and loading

| File (as served) | Raw | gzip -9 | brotli 11 |
|---|---|---|---|
| `matrix_sdk_crypto_wasm_bg.<hash>.wasm` | 5,372,833 | 1,981,561 | 1,450,998 |
| worker chunk (binding JS, driver, entry) | 253,661 | 51,404 | 41,075 |
| worker chunk 2 | 12,514 | 4,061 | 3,608 |
| `/chat-probe` page chunk (incl. `CryptoWorkerClient`) | 12,585 | 4,303 | 3,821 |
| worker bootstrap (shared with the voice workers) | 927 | 632 | 488 |

- `next start` sends gzip, not brotli: about 2.0 MB over the wire for the
  module.
- **Only the probe route loads any of it.** In the chunk graph, only
  `/chat-probe`'s page chunk references the worker's chunks, and only the
  worker chunk references the `.wasm`. In a network trace, `/login` made
  no request for a worker, crypto or `.wasm` file (18 chunks loaded) in
  the production build, in dev and in the image.
- **Time to instantiate**, measured once per row: `performance.now()` in
  the worker around `binding.initAsync()`, which covers the fetch from
  localhost, the streaming compile and `__wbindgen_start`. Cold cache,
  fresh Chrome profile, Apple-silicon Mac, headless Chrome 159:

  | Server | Time |
  |---|---|
  | `next start` on the host | 146 ms |
  | (c) | 163 ms |
  | dev | 197 ms |
  | Docker image (two runs) | 289 ms, 215 ms |

  From page start to the first `open` answer took 233 ms on `next start`.
  A phone is unmeasured.

## 5. The test double cannot ship

- **The `testing` entry is absent from the bundle.** No chunk or media file
  of the (a) build contains `FakeCrypto`, `NOT_ENCRYPTED`, `testTransport`
  or `x.test-double`. The release's `js/` has no `testing/` at all, so
  production code cannot import it.
- **`forbidTestDoubles()` runs in the worker.** It is in the worker chunk
  (`Symbol.for("chat-crypto.forbid-test-doubles")`, called before
  `initAsync`).
- **The forced variant refuses.** A scratch build copied `dist/testing`
  into the vendor folder and constructed `FakeCrypto` in the worker, once
  before and once after `forbidTestDoubles()`. In the production bundle,
  both attempts threw "FakeCrypto is a test double with no encryption: it
  refuses to run in a production build". The first attempt, before the
  call, refused because `process.env.NODE_ENV` was inlined.

## 6. Architecture test and tsconfig

- `frontend/src/__tests__/architecture.test.ts` passes unchanged with (a)
  (3/3). Add the rule from step 7 above.
- **Type-checking.** `tsconfig.json` and `tsconfig.build.json` both see the
  vendored `.d.ts`, and `import "…/binding/index.mjs"` picks up
  `index.d.ts`. `npx tsc --noEmit -p tsconfig.build.json` passes with
  TypeScript 5.9.3, as does `next build`'s check. TypeScript 7.0.2
  (`packages/chat-crypto`'s) passes on the worker and the page. Both
  versions fail without the `HybridBinding` cast.
- **The Dockerfile** needs the one COPY in step 6. Nothing else.

## 7. Integrity

The probe changed one byte at offset 4096 of
`release/binding/pkg/matrix_sdk_crypto_wasm_bg.wasm`. `npm run build` then
stopped in `prebuild` with exit 1:

```
chat-crypto: the release does not match its manifest; refusing to copy:
  not in the manifest: binding/pkg/matrix_sdk_crypto_wasm_bg.wasm.orig
  sha256 mismatch: binding/pkg/matrix_sdk_crypto_wasm_bg.wasm (manifest cd67a7671350…, file cae775c4bb71…)
```

The `.orig` line is the probe's own backup of the original file, caught as
an unlisted file. After restoring the byte, the script copied 42 files.
Inside `docker build`, the same script printed
`chat-crypto: 42 files checked and copied to src/vendor/chat-crypto`.

## 8. Reproducibility, from the record only (not re-measured)

- `packages/matrix-crypto/README.md:1129-1137` ("S3.7f's entry
  criteria"): "The module is byte-reproducible only from the same absolute
  checkout path: cargo's hashes of path dependencies include the path, and
  `--remap-path-prefix` fixes strings, not symbol hashes. It also embeds
  the host C compiler in its `producers` section (Apple clang 21 on the
  macOS build; Ubuntu's clang 18 in CI, which also compiles ring's wasm32
  C differently). So the checked-in artefact must be built only in CI or a
  pinned container, from a fixed path with a pinned clang, never on a
  laptop, with CI rebuilding the same bytes."
- `packages/matrix-crypto/README.md:1107-1109` ("Sizes"): "The figures
  move by about ±1.6 KB with the checkout's absolute path … and with the
  host C compiler." The build used here is 5,372,833 B, against the
  README's 5,371,170: 1,663 B more, at the edge of that range.
- Same machine, same path, two builds byte-identical: no file in the
  repository records this explicitly. Only the design report says it, as
  "the brief's statement"
  (`docs/reports/mission-21-s5-web-client-design-2026-12-12.md:826`).
- Cross-host bytes from a pinned container: not measured (no container
  build in this probe). Variant (a) copies bytes without changing them, so
  the web build adds no variation of its own. The served `.wasm`'s SHA-256
  equalled `BUILD-INFO`'s on the host and in the image.

## What this probe could not check

- Safari and Firefox (Chrome only). Mobile CPUs.
- A real homeserver: the transport answered every request with a refusal,
  and `open`/`health` needed none.
- A CSP: none exists, so the directives above are inferred.
- Variants (c) and (d) in Docker, and the effect of `turbopack.root: "/"`
  in the image.
- Brotli from `next start` (only gzip seen). A CDN or Caddy in front was
  read, not run.

## Found wrong or worth fixing while reading

1. **The binding's types do not satisfy `HybridBinding`.**
   `new WasmCrypto({ binding })` with
   `import * as binding from "<binding>/index.mjs"` fails type-checking
   with TS2322 under both TypeScript 5.9.3 and 7.0.2.
   `OtherUserIdentity.requestVerification(room_id, request_event_id, methods?)`
   does not fit `BindingIdentity.requestVerification(methods?)`, through
   `OlmMachine.getIdentity`. `packages/chat-crypto/test/consumer/consumer.ts`
   takes a `binding: HybridBinding` parameter and never assigns the real
   module, so `verify.sh` cannot catch it. The README's worker example
   (`packages/chat-crypto/README.md`, "The worker protocol") is
   JavaScript, so it does not show the problem either. The fix belongs in
   `src/wasm/binding.ts` (narrow the identity type, or split the own and
   other identity), plus a consumer check that assigns the real module.
2. **The JS size estimate in the design report.**
   `docs/reports/mission-21-s5-web-client-design-2026-12-12.md` §E.6
   estimates "about 0.5 MB raw JS (est. 120–150 KB compressed)". Bundled
   and minified, the whole worker chunk is 254 KB raw, 51 KB gzip and
   41 KB brotli.
3. **Other corrections to the design report.** §B.1 says the app starts
   "module workers". Under Turbopack, the running worker is a classic
   worker started by a bootstrap that calls `importScripts` [inferred from
   the emitted code]. This matters only for a future CSP (§E.7's
   `worker-src 'self'` is not enough: `script-src` also applies). §E.4 (a)
   leaves out the ESLint ignore, and that the worker would sit under the
   coverage floor's `src/app/lib/**`.
4. **The shared build folder holds files the release must leave out.**
   Its `binding-pkg/release/pkg/` holds `*.debug.wasm` and `*.symbols`
   (11.7 MB) beside the package's files (see step 1 above).
5. **`frontend/.dockerignore` is probably dead.** `docker build -f
   frontend/Dockerfile .` reads only the context root's `.dockerignore`
   (or a `frontend/Dockerfile.dockerignore`), so this file has no effect
   on that build [inferred; it may serve another build that uses
   `frontend/` as its context].
