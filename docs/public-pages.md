# Public pages

The pages a visitor can read without signing in, which the App Store and
Google Play require ([app-store-readiness.md](app-store-readiness.md),
section 1): a landing page, a Privacy Policy, Terms of Use, a contact page,
and an account deletion page. Mission 21, station S8.

Each install is run by an organisation on its own server, so the pages name
that organisation (the **operator**) as the party responsible, from
configuration. Nothing in them names the people who make the software as a
service provider.

## The pages

| Route | What it is | Source |
| --- | --- | --- |
| `/` | For a visitor without a session, when turned on: what the product is, that this server is run by the operator for its own people and clients (and, only when sign-up is closed, that accounts come from the operator), and a sign-in link. Otherwise a 307 to the app. | `frontend/src/proxy.ts`, `frontend/src/app/page.tsx`, `frontend/src/app/components/public/LandingPage.tsx` |
| `/privacy` | Privacy Policy (draft), written from [privacy-inventory.md](privacy-inventory.md) and [deletion-policy.md](deletion-policy.md) | `frontend/src/app/(public)/privacy/page.tsx` |
| `/terms` | Terms of Use (draft), with the acceptable-use and reporting terms the stores require for user-generated content | `frontend/src/app/(public)/terms/page.tsx` |
| `/contact` | The operator's name and contact address | `frontend/src/app/(public)/contact/page.tsx` |
| `/delete-account` | How to delete an account in the app (Settings, Delete account) and by email without it, what is erased, and what is not (draft) | `frontend/src/app/(public)/delete-account/page.tsx` |

They are server-rendered at request time, need no session, and call no API;
`frontend/src/__tests__/publicPagesWording.test.ts` holds their imports to an
allow-list, so no session hook, context or API client can creep in. Like every page, they sit inside the app's providers,
so the browser still asks the API whether it has a session, as the sign-in
page does; the page content does not depend on the answer.

The sign-up page's "Terms of Use" and "Privacy Policy" links point at
`/terms` and `/privacy`.

The existing `/support` route is unchanged: it is a signed-in feedback form
(it sends a signed-out visitor away), and it posts to `/api/support`, which
no backend route answers today. `/contact` is the public support URL for the
stores.

## Settings

All are read by the Next server at request time, so changing one needs a
restart of the frontend container, not a rebuild. Compose passes them from
the root `.env` (`docker-compose.yml`, the `frontend` service).

| Variable | Default | Effect |
| --- | --- | --- |
| `PUBLIC_SITE_ENABLED` | off | `true` shows the landing page at `/` to visitors without a session and lets search engines index the public pages. Any other value, or none, sends every visitor at `/` into the app with a `307`, which then sends a signed-out visitor to sign in (see "How the root decides"). |
| `PUBLIC_SITE_LEGAL_DRAFT` | on | The "Draft — not yet reviewed" line on the Privacy Policy, Terms of Use and deletion pages. Only `false` removes it. |
| `PUBLIC_SITE_OPERATOR_NAME` | none | The organisation that runs the server, as it should appear in the policy (for example its registered legal name). |
| `PUBLIC_SITE_CONTACT_EMAIL` | none | The address for support, privacy requests, reports and deletion requests. A value that is not a plain email address is ignored. |
| `PUBLIC_SITE_JURISDICTION` | none | Whose law governs the terms, for example `England and Wales`. |
| `PUBLIC_SITE_POSTAL_ADDRESS` | none | Optional. |
| `PUBLIC_SITE_RETENTION` | none | How long backups and logs keep data after an account is deleted, in the operator's words; printed on `/delete-account`. |
| `PUBLIC_SITE_URL` | none | The public pages' own address (an `http(s)` origin). It becomes their canonical and link-preview URL. Unset, they name no address at all: the root layout's link previews point at the brand's `website`, which is not this install's, so the public pages replace them. Other pages are unchanged. |
| `GOTRUE_DISABLE_SIGNUP` | `false` | Not a new setting: the auth service's own. Compose hands the same value to the frontend (`docker-compose.yml`), so the landing page says "Accounts are given out by" the operator only when it is `true`. A frontend run outside Compose must be given it too, or the pages treat sign-up as open. The frontend reads only `true` (any case) as closed, while the auth service also accepts `1`, `t` and `T`; a mismatch errs safe, because the pages then describe sign-up as open. |

When an operator fact is missing, the pages say so in plain words ("not
configured on this server yet") and describe the operator as "the
organisation that runs this server"; they never invent a name or address.

The legal pages show "Last updated" from `LEGAL_TEXT_UPDATED` in
`frontend/src/app/lib/publicSite.ts`, a date changed by hand with the text,
not the build time.

### With the setting off

`/privacy`, `/terms`, `/contact` and `/delete-account` answer at their own
URLs even with `PUBLIC_SITE_ENABLED` off: they hold no data and sit behind
whatever already guards the site, so they weaken nothing, and the sign-up
page links to them. They carry `noindex` until the setting is on. The root
changes only when the setting is on.

## Error reports: what the pages can know

The Privacy Policy says reports go to the software makers' Sentry account
"unless" the operator turned them off or chose its own service; it does not
state the case for this server. The frontend cannot know it: the browser
bundle's setting is fixed when the image is built, the backend reads its own
`SENTRY_DISABLED` and `SENTRY_DSN`, and the Word add-in is built and
configured separately. The Next server's own environment describes only the
Next server. An operator who has turned reporting off everywhere can say so
by editing the text.

### Clearing the draft marker

The legal text is a draft until the owner approves it and counsel has
reviewed it. Once both have, set `PUBLIC_SITE_LEGAL_DRAFT=false` and restart
the frontend. Change the text first if review asks for changes; the pages'
sources are listed above.

## How the root decides

`frontend/src/proxy.ts` acts on `/` only, before anything renders. Next
compiles a `"/"` matcher to also match `/index` and its data variants and has
no exact form, so the function itself passes every other path through
untouched (`/index` still answers 404, as before). With the
setting off it answers `307` with `Location: /assistant` for every visitor,
signed in or not; the app then sends a signed-out visitor to sign in. On
`main` before this change the root page was prerendered at build time and
redirected from inside the page; once the page had to read the setting per
request, a redirect from inside the page came after the layout had started
streaming and turned into a one-second `<meta http-equiv="refresh">`. The
proxy's plain `307` avoids that and is right for both kinds of visitor,
because the old root sent everyone to `/assistant` too. The `Location` is
relative, so a reverse proxy's internal address never leaks.

With the setting on, the proxy checks only whether the request carries the
API's session cookie (`mike-session`, or `__Host-mike-session` over HTTPS,
possibly split into numbered parts; `backend/src/lib/authSession.ts`). With
one, it sends a `307` to the app, which checks the session as before; a stale
cookie therefore ends at the sign-in page. Without one, the landing page
renders (`app/page.tsx` repeats the check). It never asks whether an account
exists. `frontend/src/proxy.test.ts` pins both cases.

## A site password in front of everything

On this repository's staging (`choir-ip.com`) the whole site sits behind a
shared password enforced outside the app: Caddy asks a small gate service
before every request (`infra/node-a/gate.nix`, `infra/node-a/gate/gate.py`),
and only `/__gate`, `/robots.txt`, `/api/health` and `/gotrue/health` are let
through (`infra/node-a/staging.nix`, the `@gated` matcher). Staging's
`/robots.txt` also disallows everything. Turning `PUBLIC_SITE_ENABLED` on does
not change that: visitors still see the password page first.

To expose the public pages there, the operator would have to, in
`infra/node-a/staging.nix`:

1. add `/` (exactly), `/privacy`, `/terms`, `/contact`, `/delete-account`,
   and what those pages load (`/_next/*`, `/icon.svg`, `/favicon.ico`) to
   the paths the `@gated` matcher excludes;
2. decide whether `/login` and the API's session check (`/api/auth/*`) are
   also opened, so that the landing page's sign-in link works for someone
   without the gate cookie; otherwise the link leads to the password page;
3. serve a `/robots.txt` that allows the public pages, if they should be
   found by search engines;
4. set `PUBLIC_SITE_ENABLED=true` and the operator facts in the staging
   secrets, and restart the frontend.

None of this is done; each step is the owner's decision. Opening the root and
the sign-in page removes the shared password as a layer in front of the app
for those paths, so the app's own sign-in becomes the only gate there.

## Before turning it on

### What the text promises on the operator's behalf

The drafts commit the operator to the following. Each is a practice, not
something the code does; the operator must be willing to do it before the
pages go live (also listed as owner acts in
[app-store-readiness.md](app-store-readiness.md)):

1. Review reports sent to the contact address (Terms, "Reporting content and
   people").
2. Remove reported content it can reach, and warn, suspend or close the
   account that posted it (Terms).
3. Possibly pass a report about another server's user to that server, and
   stop this server talking to a server that does not act on reports (Terms;
   blocking a server is not built).
4. Close accounts it did not intend to create, and suspend or close accounts
   that break the terms or whose access has ended (Terms, "Accounts").
5. Announce changes to the terms and the policy on the page before they
   apply, and keep the "Last updated" date true (Terms, Privacy).
6. Answer privacy requests (access, correction, export, deletion, objection)
   and deletion requests by email, after confirming the requester (Privacy,
   Delete your account).
7. Not knowingly hold children's data (Privacy, "Children").
8. Say which model, search, speech and mail providers are used and what
   transfer safeguards apply, when asked (Privacy, "Transfers").
9. Make true that the server is run "for its own people and the clients it
   works with" (landing page, Terms intro): while sign-up is open anyone can
   create an account, so only the operator, by closing sign-up or closing
   unintended accounts, can keep that sentence true.

### For counsel

The Privacy Policy draft now has: who is responsible; what is kept and why
(the purpose of each use); browser, phone and cookie storage; who else
receives data, including the default error reports to the United States and
the CDN and font loads; international transfers; chat between people (what
servers can and cannot see, conditional on chat being turned on); security
in plain terms; retention and deletion; children; rights; and changes. Points
for review:

- the lawful basis for each purpose, which the draft does not state;
- whether "the operator" as controller fits each organisation, and how the
  software makers' role in error reports should be described;
- transfer mechanisms for the United States error reports and for providers
  the operator chooses;
- the retention periods the operator sets (`PUBLIC_SITE_RETENTION`);
- the security paragraph, which says connections are encrypted in transit
  only "where" the operator serves HTTPS (the app requires HTTPS public URLs
  with `NODE_ENV=production`);
- the error-report address sentence (`SENTRY_ADDRESS_SENTENCE`), which is
  true for the software makers' hosted Sentry account; an operator who sets
  a self-hosted Sentry should reword it, because the browser then posts to
  that service directly;
- the age statement in "Children";
- the Terms' governing law (`PUBLIC_SITE_JURISDICTION`), warranty and
  liability wording.

- The owner approves the copy and counsel reviews the legal text, then the
  draft marker is cleared.
- The operator facts are set.
- **Sign-up.** GoTrue's sign-up is open by default (`GOTRUE_DISABLE_SIGNUP=false`
  in `docker-compose.yml` and on staging) and `/signup` is reachable. While it
  is open the landing page does not say accounts come from the operator, and
  the Terms say accounts are for the people the operator serves and that it
  may close accounts it did not intend to create. Set
  `GOTRUE_DISABLE_SIGNUP=true` once the operator's own accounts exist.
- **Error reports.** Reports go to the software makers' Sentry unless
  `SENTRY_DISABLED=true` or the operator's own DSN is set
  ([observability.md](observability.md)). Decide which applies; the policy
  states the default.
- **`PUBLIC_SITE_URL`**, so link previews and the canonical address name this
  install.
- The final domain ([app-store-readiness.md](app-store-readiness.md)).
