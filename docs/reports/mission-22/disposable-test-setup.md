# Mission 22 disposable test setup

Status: prepared 2026-12-17; not yet provisioned. This keeps E1 from touching
the owner's real account, computer, or files.

## Preferred path: staging drill account/computer

The sibling repository already documents the owner-act path in
`go-choir/scripts/proofs/new-account-computer-deployed.sh` (unrun as of
2026-11-24). Its header is authoritative:

1. The owner registers a numbered drill address on `choir.news` through the
   normal mail-code + passkey sign-up in a browser. The agent cannot perform
   this ceremony.
2. The owner records the new account's user id and lets the first computer
   wake; the owner records the stable `ComputerID`. No owner/paper/delegate
   computer is reused.
3. Store only the non-secret identifiers and the host in the cycle record;
   never store the passkey, mailbox code, API key, or session cookie in docs.
4. For tests that need a headless token, mint a **computer-bound** disposable
   key from that drill account's session rather than using the owner's
   full-scope CLI key (`go-choir/internal/auth/handlers.go:1957`; keys can be
   created with a `computer_id` binding). Revoke it at the end of the cycle.
5. After the cycle, the owner deletes the drill account (owner act) and
   confirms it is gone.

Why this is blocked for the agent now: staging is reachable read-only
(`/health` 200; public pulse summary says sign-up is open with room
available), but registration and the first computer require the owner's
browser passkey and account-deletion act. No account, computer, file, or key
was mutated during E0.

## Local disposable path (not adopted yet)

`go-choir` has `nix develop -c ./start-services.sh` for local service
development, with a local `autoputer-dev` process (`AUTOPUTER_ID`) and
PostgreSQL/corpusd. Before using it as an E1 fixture, a separate cycle must
verify:

- vmctl role/control-DB bootstrap and the local route that serves the dev
  autoputer to the proxy;
- how a disposable local auth user/key is seeded without a browser passkey,
  and that it is isolated from `~/.config/choir` and staging;
- that any local proof is labeled **local test**, not deployed staging proof.

Until that is reviewed and run, the local path is a note, not a claimed test
account/computer.

## Cycle record fields to fill once provisioned

- environment: staging (or local test with exact refs)
- account kind: disposable drill account; user id (not secret)
- computer id and state/epoch at start and end
- files root path created for E1
- token/key label and binding (no secret value), revoked at end
- indexing check result (private file absent from shared corpus)
