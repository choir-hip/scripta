# Brand

`brand.json` is the product's name and the few facts said alongside it. Every
place a person sees the product's name reads it from here, or is generated
from here:

- the web app through `frontend/src/app/lib/brand.ts` (inlined at build time
  by `next.config.ts`), the Word add-in's code through its `@brand` webpack
  alias, and the API through `backend/src/lib/brand.ts`;
- the phone app's configure scripts (`mobile/scripts/configure-ios.mjs`,
  `configure-android.mjs`) read it when they run: the name under the icon and
  the URL scheme (iOS permission prompts stay free of any product name and are
  checked by `brand:check` / `brand:test`);
- everything that cannot read it at run time is written from it by
  `npm run brand:sync` (`surfaces.mjs` lists each file and the spans it owns):
  the Mac app's `productName` and packaging, its `src/brand.json`, the phone
  app's `appName`/`appId` in `capacitor.config.ts`, the offline and connect
  pages' titles, the Word add-in manifest's names and its pages' titles, and
  the sign-in email sender name in `docker-compose.yml`.

To rename the product, follow [docs/renaming.md](../../docs/renaming.md): it
is one command, `npm run brand:rename`, plus the checks and the owner's
decisions it lists.

| Field | Used for |
| --- | --- |
| `name` | The name people see: the logo, the agent's prompt, generated files' author, the authenticator-app entry, the name connectors see when you sign in to them, the built-in workflows' author, the phone and Mac apps' names, the Word add-in's name, page titles. At most 30 characters; no quotes, `<`, `>` or `&` |
| `slug` | The name as a lowercase identifier (`[a-z][a-z0-9-]*`). Today only the guards read it: the protocol packages must not contain it |
| `formerNames` | Every name the product had before, sorted. A rename adds the old name (renaming back to a former name takes it off); the leak guards keep all of them, and the current name, out of text people see and out of protocol code, and `brand:check` fails while allow-listed prose still carries one |
| `title` | The browser tab and link-preview title |
| `description` | The page description and link previews |
| `website` | Where the logo links in production; the link previews' base URL; the Word add-in's link to the web app when `REACT_APP_WEB_APP_URL` is not set |
| `appUrl` | Optional. Where to get the phone app (an App Store, Google Play or download page). When set, the phone-browser voice prompt offers it; when absent, the prompt offers only voice mode in the browser |
| `sourceUrl` | Where the source code is published. The AGPL requires an install to offer its users the source it runs, so a rebranded install keeps this pointing at its own published source. The Mac app's Help menu links to it |
| `emailSenderName` | The sender name on sign-in email (GoTrue's `GOTRUE_SMTP_SENDER_NAME` in `docker-compose.yml`). A rename changes it when it was the name |
| `identifierStatus` | `"placeholder"` while no app has been published; `"published"` once one has. A rename then refuses to change `urlScheme` and the app ids |
| `urlScheme` | The phone apps' URL scheme (`scheme://`). Placeholder until published: permanent after, because links in people's hands use it |
| `mobile.appId` | The iOS bundle identifier and Android `applicationId`. Also the Mac Catalyst app's. **Permanent once published; changing it after publication is a new app.** Only `brand:rename --app-id` changes it, refused once `identifierStatus` is `"published"` |
| `desktop.appId` | The Electron Mac app's bundle identifier. Same rule as `mobile.appId`, set with `--desktop-app-id`; must differ from `mobile.appId` while both Mac apps exist (docs/renaming.md, section 8) |
| `desktop.dataDirName` | The folder in `~/Library/Application Support` that holds the Mac app's settings and signed-in session. Not the product's name on purpose: changing it signs everyone out, so a rename leaves it |

`brand.mjs` validates the file (`npm run brand:check` fails on an invalid
one, naming each field). The scripts:

```bash
npm run brand:sync                    # write the generated surfaces; bring prose with a former name up to date
npm run brand:check                   # fail if a surface is out of date or prose carries a former name (CI runs this)
npm run brand:test                    # the scripts' tests and the brand guards (CI runs this)
npm run brand:rename -- --name "New" --slug new [--url-scheme new] [--app-id id] [--desktop-app-id id] [--dry-run]
```

Text that does not need the name should not use it: write "the document
couldn't be read", not "<name> couldn't read the document".
`frontend/src/__tests__/brandName.test.ts` fails when the name, or a former
one, appears in a string or JSX text in the web app, the add-in, the API, the
Mac app's main process or the phone app's scripts; `test/repository.test.mjs`
fails when one appears in a generated surface outside the spans the sync
writes, or in the protocol code.

Not read from here yet: the logo mark itself (an image, `desktop/assets/` and
the web app's icon component), the Word add-in's manifest ids (`<Id>` and the
ribbon control ids, class D/E in docs/renaming.md) and the Android project's
generated package directory. See docs/renaming.md.
