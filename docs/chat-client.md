# The web app's chat client: the crypto module

Mission 21, station S3.7f, package F2: the web app consumes the checked-in
browser crypto release (`packages/chat-crypto/release/`, see
`packages/chat-crypto/README.md`, "The release"). This page says how the
release reaches the build, what is served, what is checked, and what the
packages that start the worker must do. The design is
`docs/reports/mission-21-s5-web-client-design-2026-12-12.md` (sections E and
G); the probe that chose the approach is
`docs/reports/mission-21-s37f-delivery-probe-2026-12-12.md`.

**Nothing loads it yet.** No route, component or provider starts the crypto
worker, and a production build contains none of it: `postbuild` fails the
build if one does (below).

## The setting

| Variable | Default | Effect |
| --- | --- | --- |
| `CHAT_CLIENT_ENABLED` | off | The web app's half of the chat's switch; the backend's `MATRIX_IDENTITY_ENABLED` (reported by `GET /matrix/account`) is the other, and the chat shows only when both are on. It is on only for the value `true`, in any letter case, with whitespace around it ignored (`TRUE` and ` True ` are on; `1`, `yes` or `true1` are off), the same rule as `PUBLIC_SITE_ENABLED`. It is read by a computed key, so Next does not inline it into the build; nothing marks the module server-only, because the `server-only` package is not a dependency of the web app (in a browser bundle the key is absent, so it reads off). Read by the Next server at request time, like the public pages' settings (`docs/public-pages.md`), so switching it needs a restart, not a rebuild; a page that reads it calls `connection()` first. Compose passes it to the frontend (`docker-compose.yml`). **Nothing reads it yet**: the reader is `chatClientEnabled()` in `frontend/src/app/lib/chat/clientFlag.ts`, for the package that adds the chat's route. |

## The copy step

`frontend/scripts/copy-chat-crypto.mjs` runs first in `predev`, `prebuild`,
`pretypecheck`, `pretest` and `pretest:coverage` (the worker entry's types
and its test read the copy; lint ignores it, so `lint` does not need it). It
reads `packages/chat-crypto/release/release-manifest.json` and refuses (exit
1, naming each file) when:

- a listed file is missing, or differs in size or sha256;
- the release holds a file the manifest does not list;
- a manifest path is not a plain relative path inside the release (`..`,
  absolute, empty or `.` segments, a backslash);
- anything in the release is a symbolic link, or not a regular file (a FIFO,
  a device), the release folder and the manifest included;
- the manifest is larger than 1 MiB or lists more than 2,000 files (the
  real one is about 10 KB and 48 files), has a key twice in one object
  (`JSON.parse` would keep only the last), lists one file twice under
  names differing only in letter case or Unicode form (one file on macOS),
  lists itself, is not format 2, does not record a clean build, lists a
  test double (`js/testing/`, in any case), or does not list the three
  notices.

It writes only inside the web app's folder (`frontend/`): a target outside
it, or reached through a symbolic link at or below it (the target or any
folder on the way), is refused before anything is written, and containment
is checked on real paths, so the release reached through a link still
counts as the release. Links above `frontend/` (macOS's `/var`, a linked
home folder) are allowed.

Before checking, it removes its earlier copy, so a release that fails leaves
nothing for `next dev` to serve. It then writes, from the bytes it hashed:

| Where (in `frontend/`) | What | Served as |
| --- | --- | --- |
| `src/vendor/chat-crypto/` | every file of the release and its manifest | bundled by Turbopack (below), never served from this folder |
| `public/licences/chat-crypto/` | `THIRD-PARTY-NOTICES.txt`, and the binding's `LICENSE` and `NOTICE` as `LICENSE.txt` and `NOTICE.txt` | `/licences/chat-crypto/<name>`, as text |

Both folders are ignored by git (`.gitignore`; the architecture test fails
if one is tracked or stops being ignored) and by the Docker context. When
the copy already matches the release byte for byte, it is left alone, so a
running `next dev` does not reload. The script reads the release and writes
only those two folders; it never modifies the release.

The step checks the **files**, not whether the release is current for this
checkout's sources: that is `node packages/matrix-crypto/wasm-binding/
release-manifest.mjs check` (`packages/chat-crypto/verify.sh`, and CI's
`chat-crypto-release.yml`, job `stale`), which needs the package's sources.

**In the image** (`frontend/Dockerfile`), `COPY packages/chat-crypto/release
/packages/chat-crypto/release` puts the release where the script looks from
`/app` (`../packages/…`), and `npm run build`'s `prebuild` runs the same
check: a changed, missing or extra file fails the image build.

**In CI** (`ci.yml`), the frontend jobs run the step through the npm hooks:
`npm run typecheck`, `npm run test:coverage` and `npm run build` each check
the release first, so a tampered release fails all three. The Docker images
job checks it again inside the image.

The step trusts the manifest: a commit that changes a release file **and**
its manifest entry passes it. What stops such a commit from deploying is
`CI`'s job "Crypto release reproduces" (`docs/ci.md`): whenever the release
or anything it is built from changed since the last green commit on `main`,
it rebuilds the release from cold in the pinned container and fails unless
every byte is the same.

## When `packages/chat-crypto/src` changes

The release is regenerated, never edited (`packages/chat-crypto/README.md`,
"Regenerate it"): `packages/matrix-crypto/wasm-binding/build-release.sh`, in
Docker, and the result is committed on its own. Until then
`chat-crypto-release.yml`'s `stale` job and `npm run verify -- chat-crypto`
fail. The web app needs nothing more: its next build copies the new release,
checking it against the new manifest.

## What is served, and how

The worker entry is `frontend/src/app/lib/chat/crypto.worker.ts`: it calls
`forbidTestDoubles()`, loads the binding (`initAsync()` with the binding's
own URL for its `.wasm`) and serves `WasmCrypto` over the package's worker
protocol (version 6) with `serveCryptoPort`. It holds no logic of its own and
no owner lock (S3.7e is not landed). It imports the binding as
`@/vendor/chat-crypto/binding/index`, without the extension: with `.mjs`,
TypeScript looks for an `index.d.mts` the binding does not ship and types the
module from its JavaScript (`allowJs`), which `next build`'s TypeScript
(5.9.3) rejects as a `HybridBinding`; without the extension TypeScript reads
`index.d.ts` and Turbopack loads `index.mjs`. No cast.

Measured by the smoke script (below) on a production build (`next start`),
headless Chromium 1243:

| Asset (as served) | Raw | gzip -9 | Headers |
| --- | --- | --- | --- |
| `/_next/static/media/matrix_sdk_crypto_wasm_bg.<hash>.wasm` (the release's bytes: its sha256 equals the manifest's) | 5,378,121 B | 2,003,503 B | `Content-Type: application/wasm`, `Cache-Control: public, max-age=31536000, immutable`, sent gzip by `next start` |
| the worker's chunks (binding JavaScript, driver, protocol, entry) | 198,143 + 70,318 + 2,253 + 2,175 B | 35,399 + 20,572 + 1,262 + 956 B | JavaScript, the same caching, gzip |
| the worker bootstrap, shared with the voice workers | 927 B | 597 B | the same caching |

The file names carry content hashes, so a new release is a new URL. The
seven calls of the smoke run (memory store open, health, close; IndexedDB
store open, health, close, destroy) took 2.5 s from the first call, the
module's download and compile included, on a heavily loaded Apple-silicon
Mac; a phone is unmeasured. `/login` requested 27 files, none of them
crypto.

Turbopack starts the worker as a classic worker: a shared bootstrap
(`/_next/static/chunks/turbopack-worker-<hash>.js`) loads the worker's
chunks with `importScripts`. It also publishes the worker entry's
TypeScript source as `/_next/static/media/crypto.worker.<hash>.ts`, which
nothing fetches (the voice workers' sources are published the same way).

## Content-Security-Policy

The app sends none today, and this package adds none. A future policy must
allow, for the chat's pages:

- `script-src 'self' 'wasm-unsafe-eval'`: WebAssembly compilation, and the
  worker's chunks, which arrive by `importScripts` (so `script-src` governs
  them, not only `worker-src`);
- `worker-src 'self'`: the bootstrap is a same-origin URL, with no `blob:`;
- `connect-src 'self'` for the `.wasm` fetch, plus the homeserver's origin,
  which the page's transport (not the worker) calls.

No cross-origin isolation is needed: the module uses no shared memory or
threads.

## Proof that nothing loads it

- **`postbuild`** (`frontend/scripts/check-chat-crypto-unloaded.mjs`) runs
  after every `npm run build` (CI, `npm run verify`, the image) and fails
  when any browser asset of the build (`.next/static/`) carries the worker
  (`chat-crypto.forbid-test-doubles`, the realm flag `forbidTestDoubles()`
  sets), the binding (`matrix_sdk_crypto_wasm`) or the worker entry's name
  (`crypto.worker`) or the worker protocol (three of its own error
  messages, one shared and one from each of its two halves, since it
  carries none of the other markers), or when any file of the build,
  server files included,
  carries the test double (`chat_crypto_test_double`, `x.test-double`,
  `FakeCrypto`). On a finding it also removes the build (everything in
  `.next` but Next's cache), so `next start` cannot serve it. The smoke
  script's build is its control: with the harness route the worker is
  found.
- **The architecture test** (`frontend/src/__tests__/architecture.test.ts`,
  rule 4) fails when a production file other than the worker entry imports
  the vendored release at run time (a type-only import is allowed), names
  `crypto.worker` in an import or `new URL(...)`, imports
  `packages/chat-crypto` by a path or the package by name
  (`chat-crypto`, `hybrid-crypto-wasm`), imports or names a test double,
  or computes an `import()`, `require()` or `new URL()` argument (a
  template with substitutions, a concatenation) whose text names the
  release, the package or the worker. A split string
  (`"@/vendor/chat-" + "crypto/…"`) hides from that text check, and
  Turbopack still bundles it, so any `import()`, `require()` or
  `new URL(x, import.meta.url)` in production code under `src/` must name
  its module with one string literal, `import x = require()`,
  `module.require` and `createRequire` are refused by name, and `require`
  may be used only by calling it directly (Turbopack also bundled `const r = require; r("…")`
  and `(require)("…")` in a probe build). Two call sites that load a
  run-time URL on purpose are allowed, each as one `import()` with its
  exact argument and a `turbopackIgnore: true` comment
  (`browserModels.phonon.ts`, `vad.worker.ts`); any other computed load
  in those files fails. It also fails when the copy is tracked or not
  ignored; when the Dockerfile stops copying the release before the build;
  when the release, its manifest or its copy has a `testing` entry; and,
  once the release's worker-protocol entry exports `withStoreLocks` (or
  re-exports anything with `export *`), when the worker entry serves any
  port that is not wrapped: every call of the imported `serveCryptoPort`
  must take an inline factory whose returned expression is directly a call
  of the imported `withStoreLocks`. Every import specifier is resolved to
  its file in the release (a query, `./`, a missing extension or a
  folder's index land on the same file), every name bound to either export
  in any import statement counts, each is followed by symbol, and
  `serveCryptoPort` may not be used any other way. The protocol may be
  reached only by a static named import of its own file: a namespace,
  default or dynamic import of it fails, as does any value import (named,
  default, namespace, dynamic or for its effects) from another release
  module that loads it, through any chain of imports or re-exports, under
  any name (only types may come from such a module). The worker entry
  exports nothing and uses no `import x = require()`. A release module
  that loads by a computed name, or names a relative path with no file,
  counts as loading the protocol. At all times, the worker entry may not
  name `eval` or the `Function` constructor. Each rule has a
  sample in the test that must fail, and does.
- **At run time**, the smoke script records that `/login` requests no worker,
  crypto or `.wasm` file.

## What the next packages do to start the worker

The session lifecycle and the UI packages (C3, C4):

1. In a client module that only the chat's route loads, and only when
   `chatClientEnabled()` (read on the server, with `connection()`) and the
   bridge both say on:
   ```ts
   import { CryptoWorkerClient } from "@/vendor/chat-crypto/js/worker-protocol/index.js";
   const crypto = new CryptoWorkerClient({
       spawn: () => {
           const worker = new Worker(new URL("./crypto.worker.ts", import.meta.url), { type: "module" });
           return { endpoint: worker, terminate: () => worker.terminate() };
       },
       transport, // frontend/src/app/lib/chat/matrix/transport.ts
   });
   ```
   Call `forbidTestDoubles()` in the page's realm too (the README: per
   realm), and `terminate()` the client on unmount (React Strict Mode starts
   effects twice in dev, so two workers would otherwise run).
2. Widen rule 4 in the architecture test to allow that one module's value
   import of the worker protocol and its `new URL("…crypto.worker.ts")`,
   and nothing else.
3. Teach `check-chat-crypto-unloaded.mjs` the chat route's chunks from the
   build's manifests and allow the worker markers there only; do not drop
   the check. Keep the test-double markers banned everywhere.
4. Link the three notices from the chat's help (`/licences/chat-crypto/…`).
5. **The cross-tab owner lock.** When the lock (S3.7e, on a branch under
   review in `packages/chat-crypto`) lands and the release is regenerated
   with it, the worker entry must serve the port **through** the package's
   worker-side wrapper, `withStoreLocks` from the worker-protocol entry, in
   the package's documented shape,
   `serveCryptoPort(self, (transport) => withStoreLocks(new WasmCrypto({ binding, transport })))`,
   and never serve an unwrapped port: two tabs would otherwise both open
   one store in full mode. Rule 4 enforces it: the day the vendored
   worker-protocol entry exports `withStoreLocks`, the architecture test
   fails until every `serveCryptoPort` call in `crypto.worker.ts` has that
   shape. The package's lock will also refuse to open a persistent store
   through an unwrapped port, so this rule is the second guard. This
   package did not make the change because the wrapper is not on `main`
   yet.

## The browser smoke check (opt-in, local)

```bash
npm run smoke:chat-crypto --prefix frontend
```

Not part of CI: it runs a full `next build` with a temporary harness route
(a few minutes), and needs the repository's Playwright with its pinned
Chromium already in the cache (`npm ci` at the root; it downloads no
browser). It writes `frontend/src/app/chat-crypto-smoke/`, builds, starts
`next start` on a free port on 127.0.0.1, and in headless Chromium opens a
memory store, asks `health`, closes, then opens an IndexedDB store with a
passphrase, asks `health`, closes and destroys it, all through
`CryptoWorkerClient` and the real binding. It checks that
`testDoublesForbidden()` is true in the production bundle without a call (so
`FakeCrypto`'s constructor refuses: the release has no `testing` entry to
import it from at all) and that no file of the build carries the test
double. When it ends, fails, or is stopped with Ctrl-C or SIGTERM, it
removes the route and the build it made (`.next`, except Next's cache) and
stops the server it started, by its process group. Two limits: a signal
during `next build` is handled only once the build process has exited (the
script waits on it synchronously), and a SIGKILL removes nothing. A
leftover route is then caught three ways: the script refuses to start while
`src/app/chat-crypto-smoke/` exists, the architecture test fails on the
route's value import of the release and its `crypto.worker` URL, and
`postbuild` fails (and removes) any normal build that contains it. Run
`npm run build` again before `next start` afterwards. A browser
test of the real chat flow belongs to the acceptance package (C7), as a
separate non-gating workflow (design section F).
