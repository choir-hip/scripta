# E1 — Real browser cookie-session open of a Scripta Workspace file on choir.news (2026-12-17)

- **Hypothesis:** the deployed choir.news Files app opens a Scripta-created
  Workspace file through a real browser session cookie, not an API key, and
  without exposing the file to the corpus.
- **Expected reading that would change the next move:** if the browser Files
  app could not list `Workspace/out` or open the file through the cookie
  session, or if the content failed to match the file created by the Scripta
  gateway, fix the Choir session/files path before claiming E1 browser access.
- **Smallest real probe:** staging Choir (`https://choir.news`, commit
  `976fb46a6`) with the existing disposable Choir test account
  (`5885aafc-...`) and its test computer (`computer-6c50...`); a short-lived
  browser cookie session (`choir_access` + `choir_refresh`) verified against
  `GET /auth/session`; Playwright Chromium on the local Mac opening the inline
  file URL and the Files app, navigating `Workspace/out`, and clicking
  `mission22-agent-1797486904885-u8mswt9r.txt`.
- **Boundary / consent:** disposable staging test account/computer only; no
  owner, paper, or delegate account; temporary refresh-session row deleted and
  browser/cookie temp files removed after the probe.

## Observations (evidence class: deployed browser probe)

- The browser inline request returned `200`, 64 bytes, SHA-256
  `8d5c4bb15d...22be4f30f`, with exact text:
  `Scripta agent-turn marker mission22-agent-1797486904885-u8mswt9r`.
- The choir.news desktop showed the Files icon and opened the Files app. The
  app listed `Workspace`, then `out`, then the target file.
- Clicking the target file opened the content in the browser; the marker text
  was present and there were no page errors.
- A page-context `fetch('/api/files/Workspace/out')` returned `200` and
  contained the target filename.
- Screenshot: `docs/reports/mission-22/evidence/e1-browser-file-open.png`.
- Cleanup: the temporary refresh-session row was deleted (changes `1`,
  remaining `0`), and local cookie/temp artifacts were removed. The test
  account/computer were left intact for the staging test fixture.

## Interpretation

The cookie-session browser path works: a real Chromium browser on choir.news
can use secure HttpOnly Choir cookies to list the Workspace subtree and open a
Scripta-created file through the Files app and inline file route. This closes
the browser cookie-session file-open gap for the disposable test account.

It does not prove the real WebAuthn passkey ceremony or the Scripta logged-out
conversion browser flow; the test-account session was minted operator-side for
this disposable probe. Those ceremony/conversion steps remain to be exercised
when a passkey browser account is available.

## Decision

- **Deepen / pivot / stop:** deepen E1; the browser cookie-session Files path
  is observed on staging. Next is the real passkey/conversion ceremony and a
  fresh file created through the deployed Scripta user path.
- **Carry-forward:** evidence
  `docs/reports/mission-22/evidence/e1-browser-cookie-session-open.json` and
  screenshot `e1-browser-file-open.png`.
- **Next probe:** run the real browser conversion/sign-in ceremony with a
  disposable passkey account, then create a fresh file via the deployed
  Scripta computer link and open it in the choir.news Files app.
