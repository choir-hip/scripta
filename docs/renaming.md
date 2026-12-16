# Renaming the product

The product's name is a setting, and the owner may change it more than once.
This page is the runbook: what the name is made of, the commands that change
it, what they change and what they never change, and the acts only the owner
can perform because they bind something outside this repository.

The short version:

```bash
npm run brand:rename -- --name "New Name" --slug new-name --dry-run   # read the plan
npm run brand:rename -- --name "New Name" --slug new-name             # apply it
npm run brand:check && npm run brand:test && npm run verify
```

Everything in the safe set (section 4) is done by those commands. Nothing in
the irreversible set is: each item there waits for an owner decision.

## 1. What the name is made of

`packages/brand/brand.json`, documented field by field in
[packages/brand/README.md](../packages/brand/README.md):

| Field | Kind | A rename |
| --- | --- | --- |
| `name` | Display name, everywhere a person reads it | Changes it |
| `slug` | Lowercase identifier (`[a-z][a-z0-9-]*`) | Changes it |
| `formerNames` | Every earlier name, sorted; the leak guards keep them out, and prose that still carries one fails `brand:check` | Adds the old name; renaming back to a former name takes that one off |
| `emailSenderName` | Sign-in email sender | Follows the name if it was the name; `--email-sender-name` sets it |
| `urlScheme` | The phone apps' `scheme://` | Only with `--url-scheme`; refused once `identifierStatus` is `"published"` |
| `identifierStatus` | `"placeholder"` until an app is published | Never |
| `mobile.appId`, `desktop.appId` | Bundle id / `applicationId` (placeholders until published) | Only with `--app-id` / `--desktop-app-id`; refused once `identifierStatus` is `"published"` (a new id is a new app) |
| `desktop.dataDirName` | The Mac app's data folder (holds its session) | Never |
| `title`, `description`, `website`, `sourceUrl`, `appUrl` | Facts said alongside the name | Never; edit by hand when the owner decides |

How the surfaces get the name:

- **Read at run or build time** (nothing to do): the web app
  (`frontend/src/app/lib/brand.ts` via `next.config.ts`), the Word add-in's
  code (`@brand`), the API (`backend/src/lib/brand.ts`), the phone app's
  configure scripts (`mobile/scripts/configure-ios.mjs`,
  `configure-android.mjs`: display name, URL scheme; iOS `NS*UsageDescription`
  permission prompts in `ios-project.mjs` `infoPlistBrand` stay free of any
  product name because iOS shows the app name in the dialog).
- **Generated** by `npm run brand:sync` (`packages/brand/surfaces.mjs`; each
  surface owns named spans, found by shape, not by the old name):
  `desktop/package.json` and both `electron-builder*.json` (productName,
  appId), `desktop/src/brand.json`, `desktop/src/pages/connect.html`,
  `mobile/www/offline.html` and `index.html` (titles),
  `mobile/capacitor.config.ts` (appName, appId), `word-addin/manifest.xml`
  (ProviderName, DisplayName, ribbon group and button labels), the add-in's
  `commands.html` and `taskpane/index.html` (titles), and
  `docker-compose.yml` (`GOTRUE_SMTP_SENDER_NAME`).
- **Prose** rewritten by `npm run brand:rename`, and by `npm run brand:sync`
  for prose that arrives later (`packages/brand/prose.mjs`): every former
  name (the old one included), as a whole word, becomes the current name in
  the Markdown of the root documents, `docs/*.md` and the app READMEs, and in
  comments that begin a line in `frontend/src`, `backend/src`,
  `word-addin/src`, `desktop/src`, `mobile/scripts`, `mobile/plugins` and
  `scripts/`. `npm run brand:check` fails while any such prose remains, so a
  branch written before a rename cannot bring the old name back unnoticed.
  In Markdown it skips fenced code, quoted lines (`>`, the owner's words),
  inline code spans (also when they wrap across lines: quoted program output
  stays as the program prints it), URLs, link targets, HTML tags, and
  "upstream Mike" (the project this fork came from). In source files a
  conservative tokenizer finds the comments, so a line inside a string,
  template literal or regular expression that looks like a comment is never
  changed, nor is a comment after code on the same line. It never touches `goals/`, `docs/reports/`,
  `docs/test-evidence/`, `docs/incidents/`, any file with a date in its
  name, `reports/`, `research_notes/`,
  `docs/vpn-wireguard-research-2026-10-30.md`, this page,
  `docs/app-store-readiness.md`, `docs/upstream-watch.md`, `CREDITS.md`,
  `infra/`, `packages/brand`, `packages/pqolm`, `packages/matrix-crypto`,
  tests, fixtures, generated or vendored trees, or untracked files.

## 2. How to rename

From a clean branch off `main`:

```bash
git switch -c chore/rename-<new-slug>
npm run brand:rename -- --name "New Name" --slug new-name --dry-run
```

The dry run writes nothing and prints the plan (this is the 2026-12-11 run,
abridged):

```
Plan: "Mike" (mike) -> "Scripta" (scripta) — dry run, nothing written

brand.json: would change
  name: "Mike" -> "Scripta"
  slug: "mike" -> "scripta"
  urlScheme: "mike" -> "scripta"
  emailSenderName: "Mike" -> "Scripta"
  formerNames: [] -> ["Mike"]

B  generated surfaces would change: 12
  desktop/package.json
  ...
C  prose would change: 362 mentions in 103 files
  README.md (2)
  ...
Never touched: identifiers, env names, storage keys, database, infra, store and signing ids (docs/renaming.md, classes D, E, F).
```

Read the list of prose files. If a file should not change (it quotes
someone, or names the old project as history), add it to `PROSE_EXCLUDED`
in `packages/brand/prose.mjs` first, with the reason, and run the dry run
again. Then apply:

```bash
npm run brand:rename -- --name "New Name" --slug new-name
```

Options: `--url-scheme <scheme>` to change the phone apps' scheme (only
while `identifierStatus` is `"placeholder"`), `--email-sender-name <name>`
when the sender should differ from the name, and `--app-id <id>` /
`--desktop-app-id <id>` to set `mobile.appId` / `desktop.appId` (refused
once `identifierStatus` is `"published"`). `--name` and `--slug` default to
the current ones, so the id options also work alone:
`npm run brand:rename -- --app-id org.example.app`. Read section 8 before
changing an id: it says what happens to installed apps. The command refuses, changing
nothing, when a value is invalid (each problem is named), or when the
protocol code (`PROTOCOL_PATHS` in `packages/brand/rename.mjs`, a missing
path skipped) already contains the new name, slug or scheme anywhere, even
inside a word, in any casing: the same substring rule as the Rust guard
`packages/pqolm/tests/labels.rs`, so a short name such as "olm" is refused
here instead of failing that guard later (class F). It is idempotent:
running it again prints no changes.

**Undoing a rename.** A rename that never shipped (a trial, or one reverted
before merging) is undone exactly with git: `git revert` (or drop) the
rename commit. Running the rename back instead restores every generated file
and all prose, but leaves the trial name in `formerNames` (renaming back
only takes the restored name off the list): a name that was in the tree
stays guarded, because text carrying it may still arrive from other
branches. `brand:test` checks both halves of that.

After applying it prints what it left, grouped by class, for example:

```
Left as they are (mentions of "Mike" in any casing, after the rename):
  F  protocol code (must never carry a product name; guarded): ...
  records  goals/, dated reports and evidence (keep the name they were written with): ...
  E/D  infrastructure and deploy config (live units, paths, hosts; owner decision): ...
  brand  the brand package, runbook and checklist (talk about names): ...
  D  identifiers, keys, env names, package names, tests and operator text in code: ...
```

### Verify

```bash
npm run brand:check                 # every generated surface is in date (CI runs it)
npm run brand:test                  # rename/sync tests, the static-surface and protocol guards (CI runs it)
npm test --prefix frontend -- src/__tests__/brandName.test.ts   # no name in user-visible source text
npm run verify -- --workers 2       # what gates the staging deploy
npm run typecheck --prefix word-addin
npm test --prefix mobile            # configure scripts, server URL, Info.plist values (no Xcode needed)
(cd packages/pqolm && cargo test --test labels)   # protocol labels free of every name
npm run verify -- --full            # also the Docker images (Docker running)
```

Builds that need more than this machine's defaults:

- Phone app: `npm run sync --prefix mobile` needs the platform projects
  (`ios/`, `android/`, generated, not committed); then
  `npm run ios:configure --prefix mobile` (macOS, Xcode, PlistBuddy) and
  `npm run android:configure --prefix mobile` (Android SDK). Check the name
  under the icon and the permission prompts in the simulator or emulator.
- Mac app: `npm run dist --prefix desktop` (macOS) and open
  `desktop/dist/mac-arm64/<New Name>.app`.
- Word add-in: `npm run build --prefix word-addin` writes the production
  manifest (`scripts/build-manifest.js`); `npx office-addin-manifest validate
  word-addin/manifest.xml` validates it (fetches Microsoft's schema; network).

Then commit the result as it came from the command, separately from any
hand edit, so the review can compare it with the dry run.

## 3. Inventory by class

Counted on 2026-12-11 before the rename: 967 tracked files mention `mike` in
some casing. Every group falls into one class.

**A. User-visible, already centralised** (verify only)

| Item | Where | Status |
| --- | --- | --- |
| Logo wordmark and alt text, page titles, agent prompt, generated files' author, authenticator entry, connectors' client name, workflows' author | web app via `@/app/lib/brand`; API via `backend/src/lib/brand.ts` | Reads `brand.json` |
| Word add-in's in-pane text | `word-addin/src` via `@brand` | Reads `brand.json` |
| Android app name | `configure-android.mjs` (strings.xml) | Reads `brand.json` |

**B. User-visible, wired or generated on 2026-12-11**

| Item | Where | Status |
| --- | --- | --- |
| iPhone app name (CFBundleDisplayName), URL scheme; permission prompts (`NS*UsageDescription`) | `mobile/scripts/configure-ios.mjs` + `ios-project.mjs` `infoPlistBrand` | Name and URL scheme read `brand.json`; permission prompts are name-free (guarded by `brand:check` / `brand:test`) |
| Android URL scheme | `configure-android.mjs` | Reads `brand.json` |
| Capacitor `appName` | `mobile/capacitor.config.ts` | Generated |
| Offline page | `mobile/www/*.html` | Title generated; heading reworded without the name |
| Mac app name, menu, error dialog, Help link | `desktop/package.json` productName; `desktop/src/main.js` uses `app.name` and `brand.json` `sourceUrl` | Generated |
| Mac connect page | `desktop/src/pages/connect.html` | Title generated; text reworded |
| Word add-in display name, provider, ribbon labels, page titles | `word-addin/manifest.xml`, `commands.html`, `taskpane/index.html` | Generated; tooltip reworded |
| Sign-in email sender name | `docker-compose.yml` `GOTRUE_SMTP_SENDER_NAME` | Generated from `emailSenderName` |
| Link-preview base URL (`metadataBase`, `openGraph.url`), the add-in's link to the web app (default and dev default), the support form's example link | `frontend/src/app/layout.tsx`, `support/page.tsx`; `word-addin/src/taskpane/auth/LoginPage.tsx`, `ApiKeyBanner.tsx`, `webpack.config.js`, `scripts/dev.sh` | Read `website` (2026-12-12) |
| Package descriptions (npm metadata) | `desktop/`, `mobile/`, `mobile/plugins/*` `package.json` | Reworded without the name |

Not centralised yet, and why:

| Item | Why it is left |
| --- | --- |
| The logo mark (the glass asterisk) and the Mac/phone icons | Images, not text; the mark carries no name. A new mark is a design task |
| The link-preview image `frontend/public/link-image.jpg` (and its copy `docs/assets/link-image.jpg`, the README banner) | The picture shows the old wordmark. An owner asset to replace; not generated here |
| The workstation path `~/mike` in the agent's tool descriptions (`toolSchemas.ts`) | A real path inside the workstation VMs (class D, below); the agent reads it, people rarely do |
| GoTrue email templates and subjects | GoTrue's built-in templates are used; they do not name the product. Custom templates would read `brand.json` the same way |
| Operator text not yet centralised: log lines naming the product in `backend/src/index.ts`, `worker.ts`, `processLifecycle.ts`, `privateMode.ts` and `jobs/syncWorkflows.ts` | Read by operators, not users; the leak guard allows these files. They can read `BRAND.name` when touched. (The Sentry boot line now reads it, the workflow-archive errors no longer name the product, and the export downloads are named from `slug`.) |
| Staging's `GOTRUE_SMTP_ADMIN_EMAIL` (`staging@choir-ip.com`) and local `admin@mike.local` | Sender addresses are domains (class E) or local-only |

**C. Internal, safe to rename by script** — prose in documentation and
comments (section 1, "Prose"). 362 mentions in 103 files on 2026-12-11.

**D. Internal identifiers that deployed state or other systems depend on**
(not renamed; most never need to match the product's name):

| Item | Examples | What a rename would take | Recommendation |
| --- | --- | --- | --- |
| Environment variables | `MIKE_MODEL_CONFIG_JSON`, `MIKE_SENTRY_DSN`, `MIKE_STT_*`, `MIKE_TTS_*`, `MIKE_VOICE_MODELS`, `MIKE_VAULT_URL`, `MIKE_WORKFLOWS_*`, `MIKE_SERVER_URL`, `MIKE_USER_DATA_DIR`, test and build markers (`MIKE_UI_TESTS`, `MIKE_BOUNCE`, …) | A neutral name read first, the old name kept as a fallback, both documented and tested; deploy configs move to the new name later, then the fallback can go. Done for the phone app: `APP_SERVER_URL`, then `MIKE_SERVER_URL` (`mobile/scripts/server-url.test.mjs`) | Leave the rest; rename one only when touching its code |
| Session cookies | `__Host-mike-session`, `mike-session.*`, `mike-session-code-verifier` | Accept both names on read, write the new one, for at least one session lifetime; otherwise everyone is signed out | Leave |
| Browser storage keys and events | `mike.composerQueue.v1`, `mike.composerDraft.v1`, `mike.voice.*`, `mike.word.*`, `mike:*` events, `mike-auth-state` channels | A one-time copy from the old key on load, then delete; drafts and preferences are lost otherwise | Leave |
| Database objects | `public.mike_workflows`, `mike_workflow_assets`, `mike_workflow_id`, `replace_mike_workflows`, their indexes and checks | A migration (rename tables, functions, constraints; RLS and grants preserved) plus code in the same deploy | Leave |
| Compose project, services, images, volumes | project `mike` (staging: `--project-name mike`, so volumes `mike_postgres_data`, …), image `mike-backend:local`, `mike-e2e` | A new project name starts with empty volumes: data must be moved | Leave |
| Live units, users and paths on node-a | `mike-staging`, `mike-staging-backup`, `mike-staging-health`, `mike-vault`, `mike-gate`, `mike-layer-ledger` units; `mike-deploy` user; `/var/lib/mike-staging`, `/var/lib/mike-vault`, `/run/mike-*` | A coordinated deploy moving data and the deploy key's forced command; owner sign-off | Leave |
| Object-store bucket | `R2_BUCKET_NAME` default `mike` | Copy objects to a new bucket, switch, keep the old until verified | Leave |
| Workstation path | `~/mike` in workstation VMs (the agent's view of a person's documents) | Visible to agents, not people; moving it breaks running VMs | Leave |
| HTTP headers, MIME types, CSS variables, bridges | `X-Mike-Audio-*`, `application/mike-doc`, `--mike-*`, `window.mikeDesktop`, IPC `mike:*`, `mikekeyboard` | Coordinated client and server change; no user sees them | Leave |
| Package names | npm scope `@mike/*` (`@mike/contracts`, add-in aliases), `mike`, `mike-mobile`, `mike-desktop` | Rename across imports, aliases, Dockerfiles and lockfiles | Leave |
| Code identifiers | `mikeApi.ts`, `MikeApiError`, `MikeIcon`, `MikeSpeechPlugin`, `MikeBridgeViewController` | Ordinary refactor | Leave unless refactoring anyway |
| Monitoring | Sentry organization `mike-xp` and its projects; release names | New projects lose history; DSNs are baked into builds | Leave |
| CI workflow names, ruleset | `CI`, `Deploy staging`, required checks | Ruleset update with the rename | Leave |
| Native markers | `MikeAppSwitcherPreview` Info.plist key, `MIKE_*` patch markers in generated projects | Configure scripts look for them to stay idempotent | Leave |

**E. External, irreversible or costly once created** (never changed by a
script; section 4).

**F. Must never carry a product name**: protocol labels, event types,
algorithm names and key contexts in `packages/pqolm` and
`packages/matrix-crypto`, and the identity bridge's claims, issuer and tables
(`backend/src/modules/matrix-identity`). Guarded by
`packages/pqolm/tests/labels.rs` (reads `name`, `slug`, `formerNames` and
the website's host), `packages/matrix-crypto/verify.sh` (reads `name`),
`backend/src/modules/matrix-identity/__tests__/shared.test.ts`, and
`packages/brand/test/repository.test.mjs` (the current, former and slug
names in all three). `brand:rename` refuses a name these already contain.

## 4. Safe and automated, versus irreversible or costly

**Safe and automated**: classes A, B and C. `brand:rename`, `brand:sync`,
`brand:check`. Undoing a shipped rename is another rename (every file
restored; the undone name stays in `formerNames`); undoing a trial is a git
revert (section 2).

**Irreversible or costly**: each needs an owner act, and none exists yet
unless stated.

| Item | What binds it | What breaks if it changes after launch | Owner act |
| --- | --- | --- | --- |
| App Store bundle identifier (`mobile.appId`, today `news.choir.scripta`, chosen but unregistered; UI tests `<id>.AppUITests`) | The App Store Connect record, provisioning profiles, Keychain and app-group data | Cannot change: a new bundle id is a new app; users reinstall and lose local data | Choose the final id, register it, set it in `brand.json`, set `identifierStatus` to `"published"` |
| Google Play `applicationId` (same field) | The Play listing, signing key, Android package directory | Cannot change: a new id is a new listing | Same, in Play Console |
| Mac bundle id (`desktop.appId`, today `com.yusefmosiah.mike`, the Electron app; the Catalyst app uses `mobile.appId`) | Notarization, sandbox container, Keychain | Sandbox data and sign-in lost | Must differ from `mobile.appId` while both Mac apps exist (section 8). The Electron app is to be retired; if it ships first, the owner chooses its own id |
| APNs topic | The bundle id | Push stops | Follows the bundle id |
| Associated domains, universal links | `apple-app-site-association` on the domain, entitlements | Links open the browser instead of the app | Choose the domain; publish the file |
| Custom URL scheme (`urlScheme`, today the placeholder `scripta`) | Links people hold | Old links stop opening the app | A scheme that contains the product's name has to change again at the next rename. Choose the permanent scheme with the final bundle id (station S10) and make it name-free; until then `scripta` is a placeholder. Once published, keep any old scheme registered beside a new one (both configure scripts would list two) |
| OAuth consent screens and redirect URIs (Google, Slack, Microsoft) | Provider consoles: app name, logo, verified domain | Consent shows the old name; a changed redirect URI fails sign-in until re-registered | Rename the consent screen; re-verify if Google requires |
| Domain names, TLS, pinned hostnames | DNS, certificates, Caddy, `allowNavigation` in the apps, GoTrue `SITE_URL` and allow lists | Sessions, links and email links break | Buy or choose; migrate with redirects |
| `website` (`https://choir-ip.com`) and `sourceUrl` (`https://github.com/choir-hip/scripta`, live as of 2026-12-16) | Public links; the AGPL offer of source | A dead link breaks the source offer | Transferred from `yusefmosiah/mike` to `choir-hip/scripta` on 2026-12-16; keep `sourceUrl` synced if the repository moves again (section 8) |
| Repository name | Clone URLs, CI, the ruleset, deploy keys, `gh api` paths in docs | GitHub redirects, but scripts with the old path need updating | Rename on GitHub; then update docs |
| Live systemd units, data directories, buckets holding production data | See class D | Data stranded or a failed boot | Planned migration with backups |
| Word add-in ids (`<Id>`, `MikeOSS.Group`, `MikeOSS.OpenMike`, `MikeTaskpane`) | A tenant's centralized deployment or AppSource | A new `<Id>` is a new add-in; ribbon customizations break | Keep the ids; only the display strings change |
| Code-signing identities | Apple Developer ID / distribution certificates, Android keystore | Updates must be signed with the same identity | Create once under the organization's name, not the product's |
| Email sending domain, SPF/DKIM/DMARC | DNS and the email provider | Mail goes to spam or bounces | Set up with the final domain |

## 5. Class D, if a rename is ever wanted

Most internal names never need to match the product: nobody sees them, and
changing them risks data and sessions for nothing. If one must change:

1. **Environment variables**: read the new name first and the old as a
   fallback; test both, and the precedence; document both. Change deploy
   configs later; remove the fallback only after every deploy has moved.
2. **Cookies and storage keys**: read old and new, write new, delete old,
   and keep that for longer than a session lasts. Test sign-in survives.
3. **Database objects**: a migration under `backend/migrations/` with
   `schema.sql` updated, rehearsed on a copy of staging.
4. **npm scope**: one refactor across imports, aliases, tsconfig paths,
   Dockerfiles and lockfiles; build every image (`npm run verify -- --full`).
5. **Infrastructure**: owner sign-off, backups, a maintenance window.

## 6. Rename again: checklist

- [ ] Owner has given the new display name (and casing) and slug.
- [ ] `--dry-run`, read the prose list, exclude anything that must stay.
- [ ] Apply; commit the command's output on its own.
- [ ] `brand:check`, `brand:test`, the leak guard, `npm run verify`, and the
      app builds this machine can run (section 2).
- [ ] The Mac app: a rename keeps its settings and session, because the
      data folder is `desktop.dataDirName` and its cookies are not
      encrypted (Electron's `cookie_encryption` fuse is off). If that fuse
      is ever turned on, Electron's keychain key is named after the app
      ("<name> Safe Storage"), and a rename would sign everyone out once
      unless `app.setName()` keeps the old name; check before renaming.
- [ ] Decide each class-E item that the new name affects (usually none
      until apps are published); never change a published identifier.
- [ ] App ids, only if the owner rules new ones and nothing is published:
      `--app-id` (and `--desktop-app-id`, keeping it different from
      `mobile.appId` while the Electron app exists); then the steps for
      existing installs in section 8.
- [ ] `website`, `sourceUrl`, `title`: change by hand in `brand.json` when
      the owner rules them, then `npm run brand:sync`. List every link that
      is dead until the new site or repository exists.
- [ ] Update the store listings, consent screens and email sender at the
      providers, if any exist.

## 7. Applied on 2026-12-11

The owner's ruling: "Rename it to "scripta" — but we may rename again so
more than the rename we should have scripts and runbook for renaming."

Applied with `npm run brand:rename -- --name Scripta --slug scripta
--url-scheme scripta`:

- `name` `Scripta` (capitalised for display; lowercase display is one field
  and `npm run brand:sync`), `slug` and `urlScheme` `scripta`,
  `emailSenderName` `Scripta`, `formerNames` `["Mike"]`.
- The twelve generated surfaces, and the class-C prose.

Deliberately not changed:

- `mobile.appId` `com.firm.mike` and `desktop.appId`
  `com.yusefmosiah.mike`. No build has been distributed (no TestFlight,
  store or MDM build; the Mac builds are signed ad hoc), and a bundle id is
  not shown to people. Changing the placeholder now would still install a
  second app beside the owner's development builds, strand the Mac
  Catalyst app's sandbox (signing it out), break the Android project's
  generated package directory until it is regenerated, and would have to
  happen again when the owner chooses the final id. So they stay until that
  decision, which is the owner's.
- `desktop.dataDirName` `Mike`: the Mac app's settings and session folder.
  Installed Mac builds keep their server and stay signed in: the folder is
  unchanged and Electron 44 stores the cookies unencrypted by default (its
  `cookie_encryption` fuse, which the release config does not enable); the
  app does not use `safeStorage`. Read from Electron v44.7.0's
  `electron_browser_main_parts.cc` and `build/fuses/fuses.json5`; not
  exercised on a packaged build.
- `title` (`private ai stack`), `description`, `website`
  (`https://mikeoss.com`) and `sourceUrl`
  (`https://github.com/yusefmosiah/mike`): no new site or repository exists.
- Every class D, E and F item above; `goals/`, dated reports, the owner's
  untracked research, `infra/`.

Open at the time: display casing, the website and domain, the repository
and `sourceUrl`, the bundle and application ids. Ruled on 2026-12-12
(section 8).

## 8. Applied on 2026-12-12

The owner's rulings: "Scripta capitalized as name in ui" and "domain
(currently): choir-ip.com github should be choir-hip/scripta. and bundle id
news.choir.scripta".

Applied:

- Casing: `name` was already `Scripta`; nothing to change.
- `website` `https://choir-ip.com` and `sourceUrl`
  `https://github.com/choir-hip/scripta`: edited in `brand.json` by hand,
  then `npm run brand:sync` (wrote `desktop/src/brand.json`). The places
  that hard-coded the old domain now read `website` (section 3, B).
- `mobile.appId` `news.choir.scripta`: `npm run brand:rename -- --app-id
  news.choir.scripta` (wrote `brand.json` and `mobile/capacitor.config.ts`).
  `identifierStatus` stays `"placeholder"`: nothing is registered. The iOS
  UI-test target follows as `news.choir.scripta.AppUITests` when
  `configure-ios.mjs` adds it.
- `urlScheme` stays `scripta`; `desktop.dataDirName` stays `Mike`.

**Not applied: `desktop.appId`.** The Mac Catalyst app's bundle id is
`mobile.appId` (`configure-ios.mjs` sets
`DERIVE_MACCATALYST_PRODUCT_BUNDLE_IDENTIFIER = NO`), so it is now
`news.choir.scripta`. Giving the Electron app the same id would put two
different apps on one Mac under one identity: Launch Services would pick
one of them for `open -b`, the Dock and Spotlight; privacy grants (TCC:
microphone, speech, files) are keyed by bundle id and signature, so each
app's signature would invalidate the other's grants; both would write the
`~/Library/Preferences/news.choir.scripta.plist` domain and share
notification settings. The Catalyst app is sandboxed and the Electron app is
not, so their data folders would not collide, but the rest does. So
`desktop.appId` stays the placeholder `com.yusefmosiah.mike`.
Recommendation: the Electron app is to be retired (owner ruling,
2026-10-25: "Use Mac Catalyst and retire the Electron"); never publish it
under `news.choir.scripta`. If it ships before it is retired, the owner
chooses a second id and it is set with `--desktop-app-id`.

**What changes for builds already installed** (none has been distributed;
these are development builds):

- iPhone, iPad and the iOS simulator: a new bundle id is a new app. The
  next build installs beside the `com.firm.mike` one, with its own
  container and Keychain entries: it starts signed out, with no saved
  drafts, downloaded speech models or settings. The old app keeps its data
  until deleted. An existing `mobile/ios/` project keeps the old id
  (`cap sync` does not change it): regenerate it (`rm -rf ios && npx cap
  add ios`, then `npm run ios:configure`), or set the id in Xcode.
- The Mac Catalyst app: the same; a new sandbox container
  (`~/Library/Containers/news.choir.scripta`), so the first launch is signed
  out and asks again for microphone and speech permission. The old
  container stays until the old app is deleted.
- Android: a new `applicationId` is a new app, installed beside the old
  one, with empty app data. `configure-android.mjs` finds `MainActivity`
  under the path made from `appId`, so an existing `mobile/android/`
  project must be regenerated (`rm -rf android && npx cap add android`,
  then `npm run android:configure`).
- The Electron Mac app: unchanged. Its id did not change, and its server
  setting and session live in `~/Library/Application Support/Mike`
  (`desktop.dataDirName`), which a rename or an id change never touches.

**Repository moved on 2026-12-16:** `yusefmosiah/mike` was transferred and
renamed to `https://github.com/choir-hip/scripta`, and `infra/node-a/staging.nix`,
`docs/ci.md`, and `README.md` now point to `choir-hip/scripta`. The `sourceUrl`
and AGPL source offer links are now live:

- The AGPL source offer the agent states (`OPEN_SOURCE_NOTE`,
  `backend/src/lib/agentIdentity.ts`): the agent tells people the source
  is at that URL.
- The Mac app's Help menu, "Source Code" (`desktop/src/main.js`, via the
  generated `desktop/src/brand.json`).
- No README or document links to `sourceUrl`; the README's links are to
  the upstream project. No check fetches the URL: `brand:check` validates
  only that it is an `https://` URL, and the Mac app's end-to-end test
  checks that the menu opens the value from `brand.json`.

**Still carrying the old domain, on purpose:** the sign-up page's Terms and
Privacy links (`mikeoss.com/terms`, `/privacy`: upstream's pages; ours are
not written yet, station S8), the workflow catalogue's credit to the
upstream site (`OpenSourceWorkflowModal.tsx`), and `SECURITY.md`'s note on
upstream's hosted service. **Still carrying the old ids:** the Android
plugin libraries' namespaces and Java packages (`com.firm.mike.files`,
`com.firm.mike.speech`: library namespaces, class D, not the app's id), the
configure scripts' test fixtures (any id serves), and the history in
section 7 and dated reports.

Ruled: display casing, website, `sourceUrl`, `mobile.appId`.

Open for the owner:

- The link-preview image (`frontend/public/link-image.jpg`) still shows the
  old wordmark.
- The URL scheme: `scripta` is a placeholder; a scheme without the product's
  name is recommended before anything is published (section 4).
- ~~Creating `github.com/choir-hip/scripta` and moving the source there.~~ *(Done 2026-12-16.)*
- The Terms and Privacy pages the sign-up page should link to.
- An id for the Electron Mac app, only if it ships before it is retired.
