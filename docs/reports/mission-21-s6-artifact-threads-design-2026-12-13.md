# Mission 21, S6: addressable threads, artifact-only agent delivery, uniform URL embeds

Design and sizing, 2026-12-13, from `main` at `3e502b5f`. Research only:
nothing here is built, no product code is changed, and nothing was run for this
report except `grep`, `sed`, `wc` and `git`. The authority is
`goals/mission-21-group-chat.md`; where another document disagrees, the goal
file wins.

**Evidence marks.** A claim about this repository carries a file reference and
was read there. **[inferred]** marks a conclusion I drew but did not read or
run. **[external]** marks a fact about Matrix, browsers or a library that I did
not check against this repository. Every size is marked **(est.)**.

---

## Summary

**What S6 is.** Three things that fit together. (1) A *thread address*: a name
for a room that an agent can deliver to, plus a revocable, write-only *grant*
that says which agent may deliver there and for whom. (2) An *agent principal*:
the identity that delivers, which writes encrypted `x.artifact.embed` events
and nothing else, and which can never read the human conversation. (3) One
*embed renderer* in the chat client that shows a delivered URL the same way
whether it points at a publication, a Choir artifact or any other HTTPS
address.

**The decisions, in one paragraph each.**

1. **An agent is its own Matrix user, never a device of its owner.** This is
   the one choice the rest hangs on. The key-sharing code shares room keys with
   *every trusted device of every user it is given*, and a device is trusted
   only if its owner's cross-signing identity signs it
   (`packages/matrix-crypto/README.md:131-185`). An agent device signed by the
   owner would be trusted and would get human room keys, and signing it needs
   the owner's identity keys, which the goal forbids
   (`goals/mission-21-group-chat.md:155`). An agent that is a separate user
   (`@a…:home`, as the S4b design already sketches,
   `docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md:937-951`)
   is excluded by *not being in the member list the client passes*, which the
   port already documents as the mechanism (`packages/chat-crypto/README.md:1667-1670`).
2. **Excluding agents costs zero lines in the 2,000-line upstream budget.** The
   exclusion is a list filter in the client plus a refusal in the TypeScript
   driver (`packages/chat-crypto`, outside the counted trees). The patch series
   stays at 1,693 lines (`packages/matrix-crypto/README.md:2552`). I recommend
   against any crate-level deny-list (section C.4).
3. **The agent's keys live in the backend, in a durable native store of its
   own, one device per agent principal.** A server cannot use today's browser
   binding durably (it needs IndexedDB). A native crypto host is needed, and it
   is the largest unbuilt piece (section C.3). It shares its core with S3.8 and
   S7. Until it exists, everything else in S6 can be built and proven on the
   browser binding in Node, with the agent runtime switched off in production.
4. **A thread address names a room and carries no authority.** It is the Matrix
   room id written as a `matrix:roomid/…` URI. Authority is a separate **grant**
   (principal, room, owner), written down by the backend and **made visible to
   the room** as two plaintext state events that must agree, so every client can
   tell "agent of Alice" from "an agent that says it is Alice's"
   (section B.4). The owner mints it; the owner, any room admin (by removing the
   agent), the backend on offboarding, and the agent gateway on seeing the owner
   leave can revoke it.
5. **`x.artifact.embed` is a closed schema with one free-text field.** The only
   free text is `title`, at most 80 characters of one line, and for a
   publication the backend writes it, not the agent. The URL is shown as a host,
   never as text. An agent device that sends any other event type, or an embed
   that fails the schema, is refused by the backend before encryption, and again
   by every receiving client, with a closed-vocabulary placeholder that quotes
   nothing from the event (section D).
6. **One renderer, one fetch policy: nothing loads until the person clicks.**
   No preview from the homeserver, no unfurling by anyone, no request to any
   host on arrival. Iframes are used only for *this install's* content origin,
   only in subdomain style, only for public links, sandboxed without
   `allow-same-origin`. Every other URL is a link-out card, with native
   `<img>`, `<video>` and `<audio>` after a click (section E).
7. **S6's review class should be higher than the goal's `orange` for two
   packages.** The agent device runtime and the driver refusal carry the
   mission's central property (agents cannot read human chat). I recommend red,
   two seats, for those two (section H, owner question O2).

**What S6 needs from S5.** C2 (landed; one follow-up in flight) for the send and
decrypt seams. C4 (the UI shell, in flight) for the message renderer. C5 (rooms
and people, scheduled) for the member list, and **a small change to C1's
`createRoom`** that is better made before C5 builds on it (section B.4). C6
(trust) for the agent's identity-change wording. C7 (the browser acceptance
run) for the two-home proof.

**The first three packages** (section H):

- **A0: agent-principal probe.** Report only. Settles the four facts this
  design infers and does not know: a human machine accepts a room key from a
  user it never listed; a headless principal can bootstrap cross-signing; the
  hybrid core on a Node host; a stored outbound session can be thrown away
  between deliveries. **Start here.**
- **D1: the driver's refused recipients** (`packages/chat-crypto`, about 60 to
  100 lines of TypeScript, est.). No dependency.
- **V1: the embed schema, its vectors and the contract types.** No dependency.

---

## A. What exists, and the rules S6 must keep

### A.1 The seams S5 already left

| Seam | Where | What S6 does with it |
|---|---|---|
| Sender classifier, `(userId, deviceId) => human\|agent\|unknown`, with a fail-closed wrapper that never answers `human` for a null device | `frontend/src/app/lib/chat/eventKinds.ts:23-34`; option at `client.ts:52-53`, wired at `client.ts:297` | S6 supplies the real classifier (B.4, C.5) |
| Recipient filter on the send path: `filterRecipients(roomId, members)` is applied to the joined members before `prepareRoom` and again before `encryptRoomEvent` | option `client.ts:54-55`, use `client.ts:1308-1317` | S6 supplies the filter that removes agent users (C.4) |
| `recipients()` returns joined members only | `frontend/src/app/lib/chat/roomState.ts:599-601` | Unchanged. An invited agent is already not a recipient; a *joined* agent is, so the filter is needed |
| `claimsAgent`: any `x.artifact*` or `*embed*` type, any `agent_attribution` field, or `msgtype: m.notice` makes content `agent-content`, whoever the sender is | `eventKinds.ts:54-58`; `classify` at `:61-69` | Kept. S6 gives `agent-content` its renderer and its refusals |
| `ContentKind` has `text`, `agent-content`, `unsupported`; `SenderKind` is `human\|agent\|unknown` | `frontend/src/app/lib/chat/model.ts:80-90` | S6 adds `embed` and `agent-refused` (D.5) |
| The send path sends `m.text` with an empty `m.mentions` and nothing else; no state or plaintext room send exists | `client.ts:1317`; allowlist `matrix/endpoints.ts:1-43` (`room-send` is pinned to `m.room.encrypted`; no state send, no media) | S6 adds exactly one state-send endpoint, pinned (B.4) |
| Local unread counts only `text` from `human` senders | `client.ts:996` | Embeds do not count (E.6). The server's hint will count them (S5 design, `docs/reports/mission-21-s5-web-client-design-2026-12-12.md:1160-1164`) |
| The port shares with "exactly those users' trusted devices"; "keeping agents out is the client's member list, not the port's" | `packages/chat-crypto/README.md:1667-1670`; `prepareRoom` tracks `members` (`driver.ts:1884`) | The basis of C.4 |

### A.2 The rules that bind the design (goal file)

`must_preserve` (`goals/mission-21-group-chat.md:150-160`), as they bear on S6:
agents never post chat prose; embeds are attributed to the agent and are
structured URL-addressed artifacts; **human devices never share Megolm room
keys with agent devices**; **an agent never holds its owner's identity keys**; a
private agent thread stays private and **an embed URL never opens it without an
explicit owner grant**; protocol labels stay free of the product name; no
claims about the encryption's strength in user-facing wording before the audit; the design must not assume today's workstation VM.

Other decisions that bind:

- **D-AGENT-WIRE** default (a), a write-only outbound agent device that posts
  only `x.artifact.embed` (`goals/mission-21-group-chat.md:274-278`). This report
  designs (a) and shows (b), the client-relayed inbox, is not needed (C.1).
- **D-CONTAINMENT**: hold 2,000 upstream lines; keep binding surface outside the
  counted trees (`:315-319`). S6 adds none (C.4).
- **D-TRUST-RULE**: strict readings kept (`:325-329`). S6 relies on them: the
  agent's keys reach a human device only if the agent's *own* identity signs the
  device and the identity has no unacknowledged change.
- **D-INVITED-KEYS**: keys to joined members only (`:380-384`). S6 follows it in
  both directions: the agent shares only with joined human members.
- **D-ORG-POLICY**: no hidden escrow, no shared org agent, manual sharing to a
  private agent needs a visible notice (`:299-303`).
- **Owner ruling 2026-12-10, D-AGENT-EMBED** (`:399-402`), quoted there; read
  here as: threads have addresses; agents message them with artifact structured
  content only; artifacts are URL resources; external resources are treated
  identically; humans cannot `@tag` bots.

### A.3 Facts about the crypto that shape every choice

1. **The trust rule.** A device is sent to and accepted from only if its owner's
   self-signing key signs it and the identity is our own (verified) or another
   user's with no unacknowledged change; a device with no identity at all fails
   (`packages/matrix-crypto/README.md:131-185`, ambiguity 6 at `:205-206`).
2. **Sharing is per user.** The patched crate shares a room key with the trusted
   devices of the users it is handed (README `:161-172`; `prepareRoom(roomId,
   members)` in `packages/chat-crypto/src/port.ts:687`). There is no per-device
   exclusion in the port.
3. **A hybrid first message from a device that fails the rule is held, not
   taken.** It is held for 60 seconds, the sender's devices are asked for once,
   and after that it is dropped. "An identity change the user has not
   acknowledged within a minute loses what that user sent meanwhile, including
   room keys", and "the sender cannot know that a receiver dropped a key it sent"
   (`README:143-160`, `:182-183`). This matters for agents (C.7).
4. **One member's unacknowledged identity change stops the room key share for the
   whole room** (`README:225-233`). If an agent were in a human sender's list,
   an agent identity change would pause every human in the room. Another reason
   the agent is never in that list.
5. **No key backup, export, forwarding, request or dehydrated device**
   (`README:95-129`). The agent cannot be given a room key by any side channel,
   and nothing in this design uses one.
6. **Containment now.** 1,693 of 2,000 lines inside upstream, 1,647 in
   matrix-rust-sdk and 46 in the wasm binding (`README:2552-2554`); 307 lines of
   headroom. S3.8's native binding was estimated at 150 to 250 more
   (`README:2028-2029`); the goal's D-CONTAINMENT update puts the series' end
   near 1,735 (`goals/mission-21-group-chat.md:319`).

---

## B. Thread address and grant

### B.1 What an address names

**A thread address names one room, and nothing else.** It is not a user, not an
agent conversation, and not a Matrix "thread" in the reply-chain sense; the
product's word "thread" is a room, as in the goal file's S6 scope
(`goals/mission-21-group-chat.md:226`).

- **Format**: the Matrix URI for a room id, `matrix:roomid/<id without "!">`,
  with optional `?via=<server name>` hints [external: the `matrix:` URI scheme,
  MSC2312]. The room id is global across homes, so the address is routable on
  any federated home, and it needs nothing from today's workstation VM or from
  any one deployment's database.
- **It is not a secret and not authority.** Every member's client already knows
  the room id. Knowing it lets nobody deliver: delivery needs an active grant
  (B.2), checked on every request.
- **Where a person gets it**: the room's details panel shows "Thread address"
  with a copy action (F3). An agent runtime that runs inside the backend never
  handles the string: it holds a **grant handle** (an opaque backend id), and
  the model sees only the owner's label for it ("Team room"), never a Matrix id
  or the room's own name.

### B.2 The grant

A **grant** says: this agent principal may deliver `x.artifact.embed` events
into this room on behalf of this owner. It is a row in the backend and a pair of
state events in the room (B.4). It is the whole of the "scoped write-only
capability":

| Field | Meaning |
|---|---|
| `principal` | The agent principal (C.1) |
| `owner` | The human account that minted it and answers for it |
| `room` | The Matrix room id (the address) |
| `kinds` | Subset of the six embed kinds; default all six |
| `limits` | Deliveries per hour and per day for this room (default 10 and 40, est.; O13) |
| `standing` | Whether deliveries need a per-delivery approval from the owner (default: they do; O5) |
| `expires_at` | Default 90 days, renewable by the owner (est.) |
| `state` | `pending`, `active`, `revoked` |

It grants **write only**. There is no read endpoint anywhere in the delivery
API: a response carries `{ status, eventId }` and nothing the room said. The
agent's sync is restricted to state events and device-list changes (C.6).

**Who can mint.** Only the **owner**: a signed-in human whose chat account is
active and who is a joined member of the room. The backend checks the owner's
membership against the homeserver, not against the client's claim (the bridge
already reaches the homeserver's admin interface for provisioning,
`backend/src/modules/matrix-identity/matrixIdentity.homeserver.ts`; the
admin interface "must not be reachable from where clients connect",
`goals/mission-21-group-chat.md:334`). An agent cannot mint a grant for itself,
nor can another agent. A room admin cannot mint one for someone else's agent.

**Who can revoke**, each with a reason code stored with the row:

| Who | How | Reason |
|---|---|---|
| The owner | "Remove agent" in the room, or the grants screen | `owner` |
| A room admin or moderator | Removes the agent from the room (a kick or ban); the gateway sees the leave on its restricted sync | `removed` |
| The agent gateway | Sees the **owner** leave or be removed; revokes and leaves | `owner-left` |
| The backend, on offboarding | `revokeGrantsForOwner(db, { ownerUserId, orgId })`, called by the S9 single-act offboarding (B.5) | `offboarding` |
| The backend, on account deletion | The deletion flow (`docs/matrix-identity.md`, "Account deletion") also deactivates every principal the account owns | `account-deleted` |
| The gateway, on an agent identity problem | The agent's own store was lost or its identity was replaced (C.7) | `identity-changed` |
| Time | `expires_at` passes | `expired` |

Revocation takes effect on the **next request**: the gateway reads the grant
row on every delivery, so there is no cache to expire. Revocation does not
delete what was already delivered; history stays, as any message does. A link
the agent delivered is revoked in publications by its owner, separately
(`docs/publishing.md:51`).

### B.3 Storage and audit

New tables in a migration (`YYYYMMDD_NN_agent_threads.sql`, following AGENTS.md
"Database Migrations"; `backend/schema.sql` updated in the same change; RLS
enabled and rights revoked from `public, anon, authenticated` and granted to
`service_role` only, as `matrix_accounts` does,
`backend/migrations/20261211_01_matrix_accounts.sql:85-87`):

- **`matrix_accounts`** widened: `kind` gains `'agent'`
  (check at `backend/schema.sql:8323`), and the localpart check
  (`schema.sql:8326`, `^p[a-z2-7]{20}$`) becomes per kind: `p…` for a person,
  `a…` for an agent (S4b §1.1, §9).
- **`agent_principals`**: id, the `matrix_accounts` row, owner, runtime
  (`private-agent` or `computer`), device id, state, created and revoked times.
- **`agent_thread_grants`**: the fields above, plus a revoke reason.
- **`agent_delivery_credentials`**: only for runtimes outside the backend
  (a future Choir computer): principal, SHA-256 of a long random bearer secret,
  created, last used, revoked. The secret is shown once and never stored.
- **`agent_deliveries`**: grant, principal, kind, the URL's **host** and a
  SHA-256 of the whole URL, the event id, the state (`queued`, `sent`,
  `refused`, `failed`), a refusal code, a time. **No title, no URL, no content.**

Audit rows go through the existing audit writer (`backend/src/lib/audit.ts`;
publications use `publication.created` the same way,
`backend/src/modules/publications/publications.manage.ts:195`) as
`agent.grant.created`, `agent.grant.revoked`, `agent.delivery.refused`. The
deliveries table is kept for the life of the grant plus 90 days (est.; O13) and
deleted with the account.

### B.4 Making the grant visible to the room: two state events that must agree

A human client has to tell "this is Alice's agent" from "this account says it is
Alice's agent". The backend's row is invisible to it. Four ways to carry the
claim were weighed:

| Way | Verdict |
|---|---|
| The agent writes its owner in its profile or display name | Rejected. Free text, set by the agent, homeserver-asserted. Clients ignore every agent profile field (E.2) |
| The invite event's sender | Rejected. The join event replaces the membership state, so the inviter is not in the current state [inferred] |
| The agent's own embed carries `on_behalf_of` | Kept as a *claim* checked against the state below; an agent's own word is not proof of its owner |
| **Two plaintext state events, each written only by the party it names** | **Chosen** |

- **`x.agent.grant`**, state key = the **owner's** user id, content
  `{ "v": 1, "agents": ["@a…:home", …] }` (at most 8). Sent by the owner's
  client.
- **`x.agent.principal`**, state key = the **agent's** user id, content
  `{ "v": 1, "owner": "@p…:home", "runtime": "private-agent" | "computer" }`.
  Sent by the agent gateway only after it has joined and seen the owner's
  `x.agent.grant` naming it.

Matrix's room rules refuse a state event whose key starts with `@` and does not
equal the sender [external], so **only the owner can write the owner's grant and
only the agent can write its own principal record**. A client shows "agent of
<owner>" only when both exist, name each other, and the owner is a currently
joined member. Otherwise it shows "an agent (owner not confirmed)", and its
embeds are still shown but with that line. A forged grant by a third person
cannot name someone else's agent as theirs: the agent's own record and its
embeds name the true owner, so the two disagree and the embeds are refused.

Both events are plaintext, so the homeservers see "this owner authorised this
agent in this room". They already see the agent's membership, and its `a…`
localpart names it an agent; nothing new is disclosed.

**Who may add an agent is the room's power level for `x.agent.grant`**, not a
new policy event. In a room made by `createRoom` (C1's
`frontend/src/app/lib/chat/matrix/api.ts:169-198`, today with no power-level
override) S6 adds `power_level_content_override.events`:

| Room | `x.agent.grant` | `x.agent.principal` | Effect |
|---|---|---|---|
| 1:1 | 0 | 0 | Either person may add their own agent |
| Group | 50 | 0 | Moderators and admins may add their own agent; an admin can change the level |

(Defaults; O4.) Both changes ride a one-line edit to `createRoom` and a note
for C5. **This should land before C5 builds on `createRoom`**; rooms made
before it have the stock level (50) for custom state, which gives the group
default and leaves a 1:1 room's second person unable to add an agent until an
admin raises it.

The owner's client needs one new endpoint in the transport allowlist: a state
send **pinned to the type `x.agent.grant` and the sender's own state key**
(`matrix/endpoints.ts:1-43` has none today, by design). The invite uses the
existing `invite` endpoint. The agent gateway sends and reads these through its
own Matrix client (C.6), not the web client's.

### B.5 Offboarding (the S9 dependency)

S9's single-act offboarding "revokes org room membership and active agent
thread-address grants" (`goals/mission-21-group-chat.md:248-250`). S6 provides:

- **`revokeGrantsForOwner(db, { ownerUserId, orgId? })`** and
  **`revokeGrantsForRoom(db, { roomId })`**, named exports of the new module's
  facade, each audited, each returning the count revoked. S9 calls the first.
- An offboarded person's **agent principals are deactivated**, not only their
  grants: the principal leaves every room, its login stops being mintable
  (C.2), and its store is destroyed after a short retention (O11). A grant
  revoked while the principal lives is cheap to re-issue; an offboarded owner's
  principal is not meant to outlive them.
- **Org scope.** "Active grants of this org" needs the room-to-org link. Rooms
  have no org field today [inferred: no Matrix room table exists beyond
  `matrix_accounts`]. The default is that offboarding revokes **all** grants the
  person owns (the conservative reading); narrowing to one org needs a room
  registry that S9 would introduce (O15).
- **The agent leaves, the grant dies, the person is also removed from the
  rooms** by S9's own half. If S9's half fails, S6's half still holds: no grant,
  no delivery.

### B.6 Choir computers, later

Nothing here names the workstation VM. A future Choir computer is a
`runtime: "computer"` principal (its own `a…` user) with a delivery credential
(B.3) that lets it `POST` to the same delivery API; the gateway holds its Matrix
device, as for a private agent. Two later shapes fit without a change to the
wire: (i) a computer that holds **its own agent device** and delivers directly
over Matrix, in which case every *receiver-side* rule in this report is
unchanged and the sender-side rules move into its runtime; (ii) a computer on
another install, delivering to a room on this one through federation. Neither is
built. The binding rule is the one in section C.1: a computer is never a device
of a human.

---

## C. The agent principal

### C.1 Decision: its own user, not a device (D-AGENT-WIRE, option (a))

| | (1) Agent = a device of the owner | **(2) Agent = its own Matrix user** | (3) Client-relayed inbox (D-AGENT-WIRE option (b)) |
|---|---|---|---|
| Owner's identity keys | The owner's self-signing key must sign the device for it to be trusted: the agent's operator needs a signature from keys the agent must never hold | None involved. The agent has its own cross-signing identity | None |
| Does the human trust rule give it human room keys? | **Yes.** A trusted device of a listed user gets the key. Excluding one device of a user needs a per-device filter the port does not have (A.3 point 2) | **No**, if the user is not in the list (a client-side filter, plus the driver refusal, C.4) | No |
| Cost in upstream lines | Per-device exclusion inside the share path: est. 40 to 80 counted lines [inferred], against 307 of headroom | **Zero** | Zero |
| One member's change pausing the room (A.3 point 4) | An agent device change would pause the owner's own sends | The agent is not in the list, so no | n/a |
| Works with the owner's phone asleep | Yes | Yes | **No**, which is why the goal's default is (a) |
| Attribution | The device must be told apart from the owner's own devices, in code that today treats a user's devices alike | The user id says it | By metadata only; weakest |
| Matches the S4b sketch | No | **Yes** (`docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md:937-951`) | No |

**Two invariants follow, and tests in section G pin both:**

- **I1.** An agent is a user, never a device of a human user.
- **I2.** The list a human client hands the crypto port as "members" contains
  human users only.

The default stands as the goal states it, with this shape: *an agent principal
is a Matrix user whose single device writes `x.artifact.embed` events on its
own outbound session*. Option (3) is not needed and is not designed further.

### C.2 Identity: where it comes from, how it is named

- **Account.** A `matrix_accounts` row of `kind = 'agent'`, localpart `a` plus 20
  base32 characters, created by the same provisioning code as a person's
  (`backend/src/modules/matrix-identity/matrixIdentity.provision.ts`), with
  `owner_user_id` set. The `p…` and `a…` namespaces cannot collide
  (`docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md:79-91`).
- **Who may create `a…` names.** Only the bridge. S4b already forbids an
  application-service namespace over `@p…` and reserves `@a…`
  (`:948-951`). The namespace is as strong as the home's registration policy
  (open question D-SIGNUP, `goals/mission-21-group-chat.md:365-369`) plus the
  fact that Synapse creates an account for any unknown name at token login,
  which only the backend's signing key can request (D-SIGNIN,
  `:334`). **A person cannot become an `a…` user on this home.**
- **Login.** A separate minting function, `mintAgentLoginToken(principalId)`,
  usable only by the agent gateway inside the backend (or by a delivery runtime
  that holds a credential, B.3). The existing person token function is never
  used for an agent, and the agent function never takes a person's id.
- **Keys.** The agent's device keys and its three cross-signing keys are made by
  the gateway, with the same bootstrap a person's first login runs (the
  driver's `bootstrapCrossSigning`, `packages/chat-crypto/src/port.ts:700`). They are derived from
  nothing the owner holds. The owner never holds them either. **The owner's
  client does not sign the agent's identity in S6**: S4b's sketch has the owner
  sign the agent's master key so contacts see "verified by <Name>"
  (`:942-944`), but the port has no method to verify by master key (S5 design
  H12, `docs/reports/mission-21-s5-web-client-design-2026-12-12.md:1117`, and
  `packages/chat-crypto/src/port.ts:648-724`). Adding one is a crypto change.
  Until it exists an agent shows "not verified", as plain text (O14).
- **How many.** One `private-agent` principal per owner, made the first time
  they grant anything, and one `computer` principal per Choir computer, made on
  request. Not one per room: a room-specific identity would multiply
  cross-signing identities and one-time-key claims for no isolation gain, since
  the grant already scopes the room.

### C.3 Where the agent device's keys live

**In the backend, one device per principal, in a durable store of its own, sealed
with a server secret.** The alternatives:

| Option | What it is | Verdict |
|---|---|---|
| **R1. A native crypto host** | The patched crate built natively with its SQLite store, hosted next to the backend (a sidecar process of ours speaking a small RPC, or a Node addon), implementing the driver's `CryptoCore` (`packages/chat-crypto/src/core.ts`) so the **same driver, trust rules and refusals** run unchanged | **Recommended for production.** The series already runs this crate natively on SQLite with the feature on (`README:2422`, `:2472-2479`); a native core is what S3.8 and S7 need anyway (`packages/chat-crypto/README.md:1671-1680`) |
| R2. The browser binding in Node over an IndexedDB double | What the driver's Node tests do today (`packages/chat-crypto/README.md:926`; `test/idb-storage.test.ts`) | Fine for tests and for building the rest of S6 now. **Not durable**: the double holds data in memory. Making it durable by snapshotting the whole database is unsound: an outbound session's message index must be on disk *before* the ciphertext is sent, or a restart reuses an index and receivers hide the second message as a replay (`README` rules on replay; the driver's replay records) |
| R3. Persist only the identity, make every session fresh | Keep the device account and cross-signing keys; start new Olm and Megolm sessions after any restart | Sound for a *write-only* device: a lost session costs one new key share, not a message. Needs a hook to discard an outbound session (`invalidateGroupSession` exists in upstream's machine [external]; not exposed by the port today). **Useful as the fallback if R1 is late**, and as a cheap harness; I would not run it as the production design without A0's result |

**Shape of R1.** A binary of ours (outside the counted trees, like `glue/` and
`wasm-binding/`; the wasm binding needed only 10 upstream lines, `README:2555-2557`,
and a thin native host built on the crate's public API should need none
[inferred; A0 checks]). Size (est.): 900 to 1,400 lines of Rust for the host,
250 to 350 lines of TypeScript for the RPC `CryptoCore`, plus a release story
like S3.7f's: AGENTS.md's disk rules apply (one cargo build folder), and the
backend image would need either a Rust toolchain or a checked-in, hash-verified,
container-built artefact as `packages/chat-crypto/release/` is. **This is the
largest unbuilt piece of S6 and it should be designed with S3.8, not beside
it** (O3).

**Where the store sits and who may open it.**

- One store per principal, in a directory on a persistent volume outside the
  database, named by the principal id (not the owner's, not the room's), sealed
  with a key from a server secret (`AGENT_DEVICE_SEAL_SECRET`, like
  `PUBLICATION_SECRET` in `docs/publishing.md:71`; with none set, the agent
  runtime is off).
- **One writer at a time.** The crate requires one machine per store
  (`packages/matrix-crypto/README.md:674`, "One machine per store"). A Postgres advisory lock per principal is
  the lease; deliveries run as jobs on the existing durable queue
  (`backend/src/lib/dbq/`), so a second backend instance waits or retries and
  never opens the store.
- **Loss of the store is an identity loss.** The cross-signing private keys are
  in the store and nowhere else (D-S4-SSSS: no secret storage,
  `docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md:961`). A lost store means a new device and a new identity for that
  principal, and every human who had pinned the old one sees a change (C.7).
  This is accepted, and is why the volume needs a backup like any other
  application state; **the backup is the backend operator's, and it contains the
  agent's keys but, by construction, none of any human's room keys**.

### C.4 Keeping agents out of human room keys

Three layers, only the first two ours to build.

| Layer | What it does | Counted upstream lines |
|---|---|---|
| **1. The client's recipient filter** | `filterRecipients` (`client.ts:54-55`, `:1308`) drops every user the classifier says is an agent: namespace `a…`, or listed in an `x.agent.principal` event in this room, or listed in anyone's `x.agent.grant` (C.5). The list used for both `prepareRoom` and `encryptRoomEvent` is the filtered one | 0 |
| **2. The driver refuses** | A new option on the driver, `refuseUsers: (userId) => boolean`, with the same predicate. `prepareRoom` and `encryptRoomEvent` return a typed error (`recipient-refused`, no user ids in the message) if any member matches, before any claim or share; `userDevices` and `identityState` stay allowed (C.5 needs them). So a client bug or a new code path that forgets the filter **fails closed** at the port. About 60 to 100 lines of TypeScript with tests (est.), in `packages/chat-crypto/src/driver.ts` and the port types; a new error code is a worker-protocol change (the protocol is at 6 today per the goal's `now` card, `goals/mission-21-group-chat.md:438`) | 0 |
| 3. A crate-level deny-list | Refuse devices of listed users inside the share path | est. 40 to 80, **not recommended** |

**Why not layer 3.** It adds no guarantee that layer 2 lacks: the crate only
ever shares with the users it is handed, and layer 2 stops a bad list reaching
it. It would spend counted lines (307 of headroom, with S3.8's binding still to
come) on a defence in a place the audit would still have to read both of.
**Cost of S6 against the 2,000-line limit: zero; no S6 package may touch
`packages/matrix-crypto/patches/`.** `verify.sh`'s counter fails above 2,000
(`README:2403-2405`) and a review checklist item says no S6 diff goes there.

**What "cryptographically cannot read" rests on.** The agent holds no human
Megolm key because no human device ever sends it one. The property is **an
enforced list plus a refusal at the port, not a mathematical impossibility**,
and the report says so plainly: a modified human client that shares with an
agent can; a hostile build of the web app served by the backend can (the same
trust the whole web client has, which S7's bundled build removes on mobile). The
acceptance test (section G) therefore also proves the property from the
agent's side: **its key store contains zero inbound sessions from any human
sender** after a conversation, and its restricted sync (C.6) never carried a
room event or a to-device message into the crypto.

### C.5 Telling an agent from a human (`senderKind`)

The classifier is `(userId, deviceId) => human | agent | unknown`
(`eventKinds.ts:23`). It must never make an agent look human, so it is built to
fail in the other direction.

1. No device id: `unknown` (kept, `eventKinds.ts:28-34`).
2. Localpart matches `^a[a-z2-7]{20}$`, **on any home**: `agent`.
3. The user is named in an `x.agent.principal` event's state key, or in any
   `x.agent.grant`'s list, in this room's state: `agent`.
4. Otherwise `human`.

A human who somehow holds an `a…` name is shown as an agent and their prose is
refused: the failure is a refused message, never a human-looking agent. **The
residual, stated:** a person on a *foreign* home who runs modified software and
has a `p…`-style name is a human member as far as any client can tell. Only our
software holds room keys (a stock client gets none, `S5 design` acceptance item
4), so this is "a human who automates their own messages", not an agent device
that bypassed the exclusion. Consent before contact (S5 invite acceptance, S8
block and report) is the control for that, as for any person.

**What a person sees of an agent** (F2, F3), all derived from the above and never
from the agent's profile:

- A message from an agent is **never** drawn in a message bubble with a name.
  It is an artifact card whose header reads "Agent of <owner's display name>"
  (both state events agree, owner joined) or "An agent (owner not confirmed)".
  The agent's display name and avatar are never rendered.
- The member list has a separate **Agents** section: the owner, the runtime
  ("private agent" or "computer"), identity state as plain text.
- A one-line system entry when an agent joins or leaves ("<Owner> added an
  agent", "An agent was removed"), derived from membership and the two events.

**Trust of the agent's device** is read from the decrypt outcome's `trust`
(`eventKinds.ts:76-89`). Only `verified` or the pinned-and-valid case is shown as
an embed; `identity-changed`, `unsigned-device`, `unknown-device` and
`insecure-source` give `agent-refused` with that reason code (D.5). This is
the "attested" half of attribution: the device is signed by the agent's own
identity, which the human's device pinned the first time it saw it. It is not
"verified by the owner" (C.2).

### C.6 How the agent delivers: its own session, a restricted sync, a membership

**Joining.** Section B.4's flow, in order:

1. The owner's client sends `x.agent.grant` (its own key) and invites the agent's
   user id. The owner's client calls the backend to record the grant first
   (`pending`); no authority exists yet.
2. The gateway, syncing as the agent, sees the invite, finds a `pending` grant
   for that room **whose owner is the inviter**, and joins. An invite from anyone
   else, or for a room with no grant, is declined. No person can invite an agent
   into a room it has no grant for and make it deliver.
3. On joining it reads the room's state, checks the owner's grant names it and
   the owner is joined, sends `x.agent.principal`, and marks the grant `active`.

**It is a visible member, not invisible.** Matrix allows only members to send
into a room; "invisible" would need a homeserver of our own making. The agent
appears in membership and in the Agents section, and every member can see it.

**Restricted sync.** The agent gateway runs a sync with a server-side filter:
no room timelines (`timeline.limit` 0), room state limited to membership, power
levels, create, encryption, `x.agent.grant` and `x.agent.principal`, no account
data, presence or ephemeral events. `to_device` cannot be filtered out of a
sync [external], so the gateway **drops every to-device event before it reaches
the crypto** and feeds the port only the device-list changes, the one-time-key
counts and the unused-fallback-key status. Two consequences: the agent never
receives a room key even if a faulty human client sends one, and the homeserver
never gives the gateway an encrypted room event to try. The gateway therefore
never sees any room message, ciphertext or plaintext, only room state that every
member can see.

**Sharing its own key.** To deliver, the gateway calls the port with the room's
**joined human members** (agents excluded, as humans exclude them: an agent's
embed URL can be a bearer link and another owner's agent is not a recipient). The
port tracks them, claims their devices' one-time keys, creates
`x.olm-mlkem768.v3` sessions with those that pass the agent's trust rule (a
device signed by its owner's identity, an identity with no unacknowledged change),
shares the agent's outbound room key over those sessions, and encrypts. D-INVITED-KEYS
applies: joined members only. A device that the agent's rule refuses gets a
withheld notice and cannot read the embed: it shows "can't be read on this
device" (S5 design D.5). One new human device added later gets the key at the
next delivery, from there on (`README:173-183`).

**Session lifetime.** Because a receiver may silently drop a held key (A.3
point 3), the gateway **discards the room's outbound session after an idle
period (5 minutes, est.) and before any delivery that follows a human identity
acknowledgement it observes**, so a dropped key costs one delivery, not the
session's remainder. This needs the port to expose discarding an outbound
session (R3 above): a small driver addition in D1 (est. 20 to 40 lines) if A0
confirms it.

**One delivery, one job.** The delivery job is idempotent by transaction id,
sends through the existing durable queue, and records `queued` before the
request and `sent` or `failed` after, so a restart neither loses nor duplicates
an embed.

### C.7 Failure and edge behaviour

| Case | What happens | Default and why |
|---|---|---|
| A human's identity changed and has not been acknowledged **by the agent** | The agent's share fails for the whole room (`README:225-233`). The job fails with `identity-needs-acknowledgement`; the grant stays; the owner is told in the app, with which person | **No automatic acknowledgement** (O6). Acknowledging a changed identity is a person's decision, and an agent that always accepts would hand a substituted identity every future link. The owner can acknowledge on the agent's behalf through an explicit, audited backend action |
| The **agent's** identity changed (store lost, rebuilt) | Each human device sees "this agent's identity changed". Until a person accepts it (the port's `acknowledgeIdentityChange(agentId)`), the agent's keys are held 60 seconds and dropped (A.3 point 3). Humans' own sends are unaffected (the agent is not in their list). The grant is revoked with reason `identity-changed`; the owner re-grants | Fail closed, loudly. The cost is lost deliveries during the gap, never a leak |
| The agent's store is lost | As above | Backup of the volume (C.3) |
| The **owner leaves** or is removed | The gateway sees it, revokes (`owner-left`), clears the owner's `x.agent.grant` entry if it can, and leaves the room | An agent is an extension of one person; it does not stay for a person who is gone (O11) |
| The agent is kicked by an admin | Revoked (`removed`). A ban stops a later invite (S8's moderation) | |
| The owner's account is deleted | Every principal it owns is deactivated, its store destroyed after the retention (B.5) | |
| The room's encryption is not the hybrid algorithm | Refused before anything is sent (the port's `room-unsupported`) | Never a plaintext send |
| Two backend instances | The advisory lease (C.3). The loser retries | |
| A room admin raises the level for `x.agent.grant` after a grant exists | Existing grants stay valid (the server accepted them); new ones follow the new level | |

### C.8 What the agent device is not allowed to do

Stated once so tests can pin it: no plaintext send of any kind; no event type
but `x.artifact.embed` and its own `x.agent.principal` state; no message edit,
reaction, reply, redaction or read marker; no room creation; no join without a
pending grant from the inviter; no profile or display-name change to anything
but a fixed neutral string; no to-device processing; no media upload or
download; no `preview_url` or any other fetch of a delivered URL. The
backend's Matrix client for the agent is built with an allowlist like the web
client's (`matrix/endpoints.ts`), so the others do not exist to be called.

---

## D. `x.artifact.embed`

### D.1 The event

A decrypted room event, `type: "x.artifact.embed"`, whose `content` is exactly:

```json
{
  "v": 1,
  "kind": "document",
  "url": "https://…",
  "title": "…",
  "mime_type": "application/pdf",
  "version": { "n": 7, "living": true },
  "access": "open",
  "size_bytes": 482113,
  "agent_attribution": {
    "principal": "@a…:home",
    "on_behalf_of": "@p…:home",
    "runtime": "private-agent"
  }
}
```

The outer event is the usual `m.room.encrypted`; nothing about kind, URL or title
is visible to a server.

| Field | Rule |
|---|---|
| `v` | The integer `1`. Any other value: not shown (reason `unknown-version`), never guessed |
| `kind` | One of `document`, `image`, `video`, `audio`, `interactive_code`, `external` |
| `url` | Absolute `https:` URL, at most 2,048 bytes, **ASCII only** (hosts in punycode, other characters percent-encoded), no user info, no fragment, host is a DNS name (no IP literal, no single-label name, no `localhost`, `.local`, `.internal`, `.localhost`), port absent or 443. The renderer shows the host (decoded punycode shown beside the encoded form for an `xn--` host), never the path or query |
| `title` | See D.3. At most 80 code points, one line |
| `mime_type` | `null`, or one of the allowlist for the kind: `document` (`application/pdf`, `text/markdown`, `text/plain`, `text/html`); `image` (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/avif`; **no SVG**); `video` (`video/mp4`, `video/webm`, `video/quicktime`); `audio` (`audio/mpeg`, `audio/mp4`, `audio/wav`, `audio/ogg`); `interactive_code` (`text/html`); `external` (`null` or any of the above). A **hint only**: nothing is decided on it for safety |
| `version` | `{ n, living }`. `n` is an integer 1 to 2^31-1 or `null`; `living` a boolean. A publication that follows its document: `living: true`, `n` the version served at delivery. A frozen publication: `living: false`. An external URL: `{ n: null, living: false }` |
| `access` | `open`, `gated` or `null`. For a publication the backend sets it from the link's audience (`open`: anyone with the link; `gated`: a password or sign-in is needed, `docs/publishing.md:45-49`); `null` for any other URL. A **hint only**: it decides between an inline frame and a link-out card (E.3), and a wrong value can cost a blocked frame, never a looser sandbox |
| `size_bytes` | `null` or an integer up to 2^53-1. Display only |
| `agent_attribution.principal` | Must **equal the event's sender** (the decrypt outcome's sender, which the port ties to the sending device) |
| `agent_attribution.on_behalf_of` | A user id; must equal the owner the two state events confirm (B.4), or the embed is shown as "owner not confirmed" |
| `agent_attribution.runtime` | `private-agent` or `computer` |

**Strict validation, both ends.** A closed key set at every level (unknown or
missing key: reject, not ignore); correct JSON types; the whole serialised
content at most **4,096 bytes** (est.; far under the 65,536-byte content bound
the client already applies to messages, `eventKinds.ts:46`); nesting depth at
most 3; no `__proto__` or other inherited keys (the client uses an `own()`
accessor throughout, `eventKinds.ts:13`, `:56`); strings well-formed (lone
surrogates refused, `displayable` at `:49-51`). **There is no `body`,
`msgtype`, `formatted_body`, `m.relates_to`, `m.mentions` or any other
Matrix message field**: an embed that carries one is rejected as a whole.

### D.2 Refusal at both layers

| Layer | Where | What it refuses | What happens |
|---|---|---|---|
| **Sender: the delivery API** | The gateway (`modules/agent-threads/`) | A request that is not a typed `DeliverEmbed`; any `kind`, `mime_type`, `url` or `title` failing D.1; a URL on this app's own origin (D.4); a kind outside the grant; rate or quota exceeded; no active grant | A typed refusal, `agent_deliveries.state = refused` with a code; nothing is encrypted. **The gateway has no generic "send an event" function**: it builds the one event type from a validated value, so prose cannot be expressed |
| **Sender: the Matrix client** | The agent's own client | Anything but `m.room.encrypted` (the allowlist, C.8) | Does not exist as a call |
| **Receiver: classification** | `classify` in `eventKinds.ts` | A sender classified `agent` whose decrypted type is not exactly `x.artifact.embed` | `agent-refused`, reason `wrong-type` |
| **Receiver: schema** | The embed validator (V1) | Any D.1 failure; `principal` not equal to sender; a title that fails D.3 | `agent-refused` with the reason code |
| **Receiver: trust** | Decrypt outcome | Any trust other than the accepted ones (C.5) | `agent-refused`, reason = the trust code |
| **Receiver: human sender** | `classify` | A `human` sender sending `x.artifact.embed` or a claim of agency | `agent-refused`, reason `claims-agent` (the existing `claimsAgent` rule, `eventKinds.ts:54-62`). A human shares a link as text (O9) |

`agent-refused` renders as a fixed, localised line, "An agent sent something
this app doesn't show", with no text from the event, no sender name beyond the
card's "Agent of…" header, and a count when several arrive together. The reason
code is logged in the closed vocabulary the client already uses for logs
(`model.ts:259-266`: no identifiers, no content), and the report-an-embed action
(S8) is offered.

**Why an agent's prose cannot ride in a "refused" event.** The renderer never
reads a string out of a refused event. The only strings the renderer ever shows
from an agent are the validated `title` and the host of the validated `url`.

### D.3 Bounding the one free-text field

`title` is in the goal's schema (`goals/mission-21-group-chat.md:226`), so it
stays, but it is the only place an agent could write words, so it is narrowed.

- **Origin.** For a publication the **backend writes the title** from the
  publication's own row (`publications.title`,
  `publications.shared.ts:36`), which is the document's name, not from the agent's
  request. For `external` the agent supplies it, or none (then the host shows).
  O12 offers "no agent text at all: derive every title" as the strictest option.
- **Shape.** At most 80 code points; NFC; no control characters, no line or
  paragraph separators, no bidirectional controls (U+202A–202E, U+2066–2069), no
  zero-width characters (U+200B–200F, U+2060, U+FEFF); no leading or trailing
  space; **rejected, not repaired**, so the sender learns.
- **Display.** One line, fixed small type in the card header, truncated visually
  with the full text only in the card's accessible name; never a message bubble
  and never in a notification.
- **Rate.** The grant's limits (B.2) bound the bandwidth: 10 titles an hour per
  room is 800 characters an hour at the limit (est.).

**Stated residual.** Eighty characters of an agent's choosing, ten times an
hour, remain possible for an `external` embed. That is a covert channel
narrower than any chat, and the owner may close it entirely (O12). A URL's path
is the same channel; hence the renderer never shows it.

### D.4 The private agent thread is never a deliverable

The six kinds contain no "conversation" or "thread" kind, and the gateway and
the renderer both **refuse any URL whose origin is this app's own origin**
(`FRONTEND_URL`, `docs/publishing.md:70`; the content origin is separate and is
the intended target). A person's private agent thread stays behind the app's own
authorisation. Handing someone a thread is an existing human act (the chat
sharing feature, `backend/src/modules/chat/chat.sharing.ts`) and not an agent's.
The embed carries no conversation id, no turn id and no pointer back to the
thread; `agent_attribution` is closed (D.1), so it cannot be added.

---

## E. The uniform embed renderer

### E.1 One renderer

One component tree renders an `embed` timeline entry (the new `ContentKind`,
D.5). It is given a normalised resource, `{ kind, url, host, title, version,
access, attribution }`, and **never branches on where the URL came from for
what it draws**. A publication, a Choir artifact and an external address
produce the same card. They differ only in what a click may do (E.3), and that
is decided by one function, `originClass(url, config)`, from configuration:

| Class | Which URLs | How it is known |
|---|---|---|
| **content** | `https://<token>.<content host>/…` of **this install's** content origin, in `subdomain` style only | `GET /publications/config` already tells the web app whether publishing is on and its base URL and style (`publicationsRouter.get("/config")`, `backend/src/modules/publications/publications.routes.ts:86`; `publishingConfigView`, `publications.manage.ts:55`) |
| **trusted** | Origins an operator lists in a setting (default: none) | A server-read setting like `CHAT_CLIENT_ENABLED` (S5 design G.0), for example `CHAT_EMBED_TRUSTED_ORIGINS`. **This is where a Choir artifact origin goes when one exists.** No Choir artifact URL form exists in this repository today, so this is configuration, not code |
| **other** | Everything else that passes D.1 | Default |

A Choir artifact is therefore "an HTTPS URL whose host an operator trusts", with
no renderer of its own: the requirement that all three are "treated identically"
holds by construction. `trusted` currently gets the same powers as `other` plus
auto-load, if the owner enables it (O7); it never gets a frame.

### E.2 The card

A card is a block under the "Agent of <owner>" header (C.5), never a bubble:

- A kind icon (Lucide) with an accessible name, the validated `title` (or the
  host when there is none), the **host** (punycode beside its decoded form when
  the host is `xn--…`), the version sign (E.6), a fixed-height preview area.
- States, each with its loading counterpart (AGENTS.md "UI and Design"; skeleton
  helpers `SkeletonLine` and `SkeletonDot` in
  `frontend/src/app/components/shared/TablePrimitive.tsx`): *collapsed* (default),
  *loading*, *loaded*, *failed* ("Couldn't load this"), *refused* (the D.2
  placeholder), *owner not confirmed*, *waiting for key* (the S5 undecryptable
  states apply unchanged).
- **Informational text is plain text, not a pill** (AGENTS.md). Actions use the
  existing primitives: `PillButtonUI` ("Load"), `TextButtonUI` ("Open on
  <host>", "Copy link", "Hide agents"), `GlassCardUI` for the card
  (`frontend/src/shared/ui/`, S5 design D.2).
- **Agent profile fields are never rendered**: not the display name, not the
  avatar, not the topic of anything it sets. The header is built from the two
  state events (B.4) and the owner's own display name.
- Long hosts and long titles wrap; nothing is clipped without a way to read it
  (AGENTS.md content-fitting rules).

### E.3 What a click may do, by class and kind

| Kind | content class | trusted / other class |
|---|---|---|
| `interactive_code` | **Sandboxed frame** if `access` is `open` (E.5); else "Open on <host>" in a new tab | "Open on <host>" in a new tab. Never a frame |
| `document` | Frame for an `open` HTML or PDF page (the browser's own viewer inside the sandbox); else a new tab | A new tab |
| `image` | `<img>` after "Load" | `<img>` after "Load", with the line "Loads from <host>" |
| `video`, `audio` | `<video>` / `<audio>` with `controls`, `preload="none"`, after "Load" | The same, with the same line |
| `external` | A new tab | A new tab |

A new tab is `window.open` with `noopener,noreferrer`, or an anchor with
`rel="noopener noreferrer"` and no `href` until the person clicks. Where the
person's click leaves the app, the app says so by showing the host first.

### E.4 Fetch policy and privacy

- **Nothing is fetched on arrival.** Rendering a collapsed card makes no
  request: not the URL, not a favicon, not a `HEAD`, not a title scrape. "Load"
  is the only trigger, and it is an explicit click or key press.
- **Why.** An address the agent chose, shown to every member, tells that
  address's host the IP address, time and browser of every member who opens the
  room, and a bearer link tells it more. A homeserver-side preview would tell the
  *homeserver* the URL, which sits inside end-to-end encryption.
- **No homeserver `preview_url`, ever.** The transport has no media or preview
  endpoint and cannot be asked for one (`matrix/endpoints.ts:1-43`, "Deliberately
  absent: media"). A test pins it (section G): no source under
  `frontend/src/app/lib/chat/` contains `preview_url` or `/media/`, and the
  `Endpoint` union has no entry for either. The agent's own client has the same
  allowlist rule (C.8), and the gateway never fetches a delivered URL.
- **No server-side unfurling, no proxy.** Fetching for the person through the
  backend would make the backend an open fetcher (SSRF) and a log of what each
  person reads. Not built (O10). The cost is that `other`-class media shows the
  person's address to its host *after a click*; the line "Loads from <host>"
  says so.
- **`referrerpolicy="no-referrer"`** on every `<img>`, `<video>`, `<audio>` and
  frame; **`crossorigin` absent** (no credentialed request); `decoding="async"`,
  `loading="lazy"`; media `preload="none"`.
- **`content` class auto-load** is off by default (O7). Even for this install's
  own origin, auto-load would tell the content host which person looked at which
  room at what time, and the operator may not be the room's other members' operator.
- **Size and type are the browser's decision.** The renderer never trusts
  `mime_type` or `size_bytes` to decide anything safe. It does cap the displayed
  box, and an `<img>` that decodes larger than 8,192 pixels a side is dropped
  (est.).

### E.5 Frames: sandbox, origin, and the CSP the publications need

**When a frame is allowed**, all of: the URL is `content` class; the install's
publication URL style is `subdomain` (in `path` style all publications share one
origin, "acceptable only while one person publishes", `docs/publishing.md:68`);
the embed's `access` is `open` and the click happened; the kind is
`interactive_code` or `document`. Anything else is a link-out.

**The frame's attributes**, fixed in one place and pinned by a test:

```
sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
referrerpolicy="no-referrer"   allow=""   loading="lazy"   title="<card title>"
```

- **No `allow-same-origin`.** The page runs in an opaque origin, as the app's
  existing viewer for generated HTML does
  (`frontend/src/app/components/shared/views/HtmlView.tsx:19-21`, `:63`). A
  published page that needs its own storage degrades; opening it in a tab is the
  full experience (O8). **No `allow-top-navigation`, `allow-forms`,
  `allow-modals`, `allow-downloads`.** `allow=""` withholds camera, microphone,
  geolocation, clipboard and the rest.
- **No `postMessage` channel.** The renderer attaches no `message` listener.
  Nothing the page does reaches the chat.
- **The content origin is the isolation.** `docs/publishing.md:57-62` says that
  separation, not a sandbox, is what makes scripts safe there. The frame adds a
  second boundary; it does not replace the first.

**What has to change in publications** (a protected surface,
`goals/mission-21-group-chat.md:171`): published pages carry `SITE_CSP`, whose
last directive is `frame-ancestors 'none'`
(`backend/src/modules/publications/publications.shared.ts:484-497`), so **no
publication can be framed today, by anyone, including this app**. The goal's
"sandboxed separate-origin iframes" cannot work as written. The change, small and
tested:

- `SITE_CSP`'s `frame-ancestors` becomes **the app's own origin**
  (`FRONTEND_URL`, `docs/publishing.md:70`) instead of `'none'`, on site pages
  only.
- **`PAGE_CSP` keeps `frame-ancestors 'none'`** (`publications.shared.ts:500-501`):
  the password page and the "page not found" page are never framed, so a gated or
  revoked link cannot be shown inside the chat.
- A test compares the two policies directive by directive: only `frame-ancestors`
  differs from today's, and a framing origin other than the app's is refused.
- Everything else in `docs/publishing.md:105-118` stays.

**Gated links open in a tab.** The unlock cookie and the sign-in member cookie
are set on the link's own origin (`docs/publishing.md:47-49`); inside a
cross-site frame a browser may drop them, and the sign-in grant redirects the top
window. `access: "gated"` therefore never frames.

**The app's own CSP.** None exists (`frontend/next.config.ts` has no `headers()`;
`frontend/src/proxy.ts` sets only `Cache-Control`; S5 design E.7,
`docs/reports/mission-21-s5-web-client-design-2026-12-12.md:954-960`). S6 adds
none. If one is added, the embed renderer needs: `frame-src` the install's
content host pattern only (the one place it lists a pattern, never `https:`);
`img-src https: data: blob:` and `media-src https:` for `other`-class media
(without these, external inline media must degrade to link-out, O10);
`connect-src` unchanged for S6 (the renderer makes no `fetch`). Recorded here so
the CSP's author finds it.

### E.6 Living versions, pinned replies, unread and notifications

- **Version sign.** Static text from the embed: "Living link: shows the
  document's current version (version 7 when sent)" for `living: true`; "Fixed:
  version 7" for `living: false`; nothing for an external URL. **No polling and
  no "updated since" check in S6**: a check needs a new endpoint on the content
  server (a CORS-readable metadata response), which widens a protected surface
  for a convenience. It is an optional later package, B3b (O13). So a living link changing costs **zero events**: the agent
  does not re-deliver, nothing is sent when the document is edited, and
  re-opening the card loads whatever the link now serves.
- **What a living link means for the audience.** A living link shows later edits
  to everyone who holds it. At the approval card (F) the owner is told so, and
  the card offers "freeze it first" (the existing publish form already has
  `followDocument: false`, `publications.manage.ts:74-84`).
- **Version-pinned replies.** A person's reply to an embed is an ordinary human
  text message (so it renders as one) whose content carries a relation to the
  embed and a pin of two integers: `m.relates_to: { "m.in_reply_to": { "event_id"
  }, "x.artifact.pin": { "n": 7 } }`. `n` is the embed's `version.n` at the time
  of the reply, copied by the client, never typed. The receiving client shows
  "Re: <title of the embed in this window>, version 7"; if the embed is not in
  the loaded window it shows "Re: an artifact". No text of the reply's own is
  taken for the label. Replies do not exist in S5 (S5 design D.6, "No reactions,
  edits, replies or threads in S5") and `classify` treats `m.replace` as
  unsupported (`eventKinds.ts:64-65`); package F4 adds the reply send path and
  its renderer.
- **Unread.** An embed does not raise the local unread count (the count is for
  human `text` only, `client.ts:996`, kept). The server's hint will include
  embeds; S5 already treats it as a hint (S5 design "Found wrong", item 9).
- **Grouping.** Three or more embeds from one agent within ten minutes fold
  under one header with a count (est.), after the gateway's own rate limit (B.2)
  has already capped the stream.
- **Push (S7).** A homeserver cannot tell an agent embed from a message in an
  encrypted room, so an embed can trigger the same content-free push as a human
  message. S7's notification extension decrypts on the device and can see it is an
  agent embed; whether it may suppress the notification (iOS needs an entitlement
  for that [external]) is an S7 decision, listed in the risks.

### E.7 Where the code lives (AGENTS.md search order)

- **Logic**: `frontend/src/app/lib/chat/embeds/` (the validator, the
  `originClass` function, the `EmbedModel` mapper, the classifier), each with a
  colocated test.
- **UI**: `frontend/src/app/components/directchat/embeds/` (the card, the frame
  host, the media host, the refused line, the Agents section), using the
  primitives in E.2. Nothing is added to `components/ui/`: the card is
  feature-specific, as AGENTS.md asks for a one-off.
- **Shared with the add-in?** No. The Word add-in has no chat. Nothing goes to
  `frontend/src/shared/ui/`.
- **Mobile (S7)** bundles the same React code, so the frame host must not assume
  a browser feature the bundled web view lacks; S7 revisits E.5 (O8).
- **Calls to the backend** (grants, list of the owner's agents) go in the web
  app's API module in `frontend/src/app/lib/` with types from the contracts
  package (AGENTS.md "Frontend Structure"); homeserver calls stay in the chat's
  own HTTP layer.

---

## F. The engine side: how a private agent asks to deliver

A private agent delivers through one tool, `deliver_to_thread`, modelled on
`publish_document` (`backend/src/modules/chat/engine/tools/publishTools.ts:1-6`:
"It only proposes"). Facts and rules:

- **Advertised only to the owner, in a turn that can pause.** The same gates as
  publishing: `includeAskInputs && !autoMode && !isGuest`
  (`backend/src/modules/chat/engine/streaming.ts:703`) **and not
  `personalToolsFenced`** (`:656`, shared-audience or guest turn): a delivery is
  an action as the person, so it joins the fence S1 built. The second half of the
  gate is the call-time filter (`isPersonalTool`, `:1614-1615`), extended with
  the delivery tool name and tested with the S1 fence's tests
  (`streamingPersonalToolFence.test.ts`).
- **Never for a subagent.** Child agents inherit "every tool the parent has" and
  may not list `delegate` or `ask_inputs`
  (`docs/backend-architecture.md:308-316`). A
  child cannot answer a card, so `deliver_to_thread` is added to that exclusion.
- **Arguments**: a grant handle, a kind, and either a document in the
  conversation (resolved to its **existing live publication** by the same lookup
  `describeOwnPublication` uses for the publish tool,
  `publications.manage.ts:557-575`) or, for `external`, a URL and an optional
  title. **The tool never creates a publication**: publishing stays the owner's
  act on its own card. A new function in the publications facade resolves "a URL
  of this install's content origin that the user owns and is live" to its row
  (token hash lookup, as `findLivePublication` does, `publications.serve.ts`);
  the gateway uses it to fill `title`, `mime_type`, `version` and `access` from
  the row, so the model's words for those never go on the wire.
- **The card.** The turn pauses on a card showing the target's label (the
  owner's own, B.2), the kind, the title, the host (or "your published link"), a
  living-link warning (E.6) and Allow or Decline. With `standing` on the grant
  the card is skipped and the delivery runs (O5); standing never applies in a
  turn the person cannot see (Auto Mode, background agents) unless the owner set
  it for that grant.
- **What the model learns.** Only "sent", "declined" or a fixed refusal
  sentence per code (the publish tool's `REFUSAL` table is the pattern,
  `publishTools.ts:17-23`). It is never given a Matrix id, a room name, a member
  list or an event id.

---

## G. Testing strategy

| Layer | What it covers | Where it runs |
|---|---|---|
| **Shared vectors** | One JSON file of accepted and refused embeds and titles (every D.1 rule, bidi and zero-width titles, 2,049-byte URLs, IP hosts, `xn--` hosts, userinfo, an extra key, a missing key, prototype keys, 4,097 bytes). **Both** the backend validator and the frontend validator run it. Two small implementations plus shared vectors, not one shared runtime module: the frontend may import nothing outside `frontend/` at runtime except through a `paths` alias the image copies (AGENTS.md "Frontend Structure"), and the S5 design found Turbopack resolves nothing outside it (S5 design "Found wrong", item 3). Test files may import shared fixtures (AGENTS.md) | Gating `CI` (backend and frontend vitest) |
| Backend unit | Grant mint needs the owner's membership; every revoke path and its reason; offboarding revokes all and deactivates principals; idempotent delivery; rate and quota; own-origin URL refused; publication lookup fills title, version and access from the row; **the agent's Matrix client has no function but encrypted send** (type and runtime); delivery tool is fenced in shared and guest turns and absent for subagents | Gating `CI` |
| Driver (`packages/chat-crypto`) | `refuseUsers`: with an agent in the list, `prepareRoom` and `encryptRoomEvent` fail with `recipient-refused` and the transport spy records no claim, no share | `packages/chat-crypto` Node tests |
| Client unit, on `FakeCrypto` | Classifier table (A.3 and C.5); filter drops agents; **every** decrypted event type from an agent (`m.room.message`, `m.notice`, `m.emote`, `m.reaction`, a redaction, an edit, `m.relates_to`, `m.mentions`, a custom type) becomes `agent-refused` and shows no text; a human sending `x.artifact.embed` is refused; trust codes refuse; owner-not-confirmed header; **render makes no request**; Load makes exactly one; the frame's attributes; the class by kind matrix (E.3); no `preview_url` in source and not in `Endpoint`; `@` still opens nothing; embeds do not raise unread; replies pin `n` | Gating `CI` |
| Node, on the real binding | Two machines and an agent principal: the agent bootstraps cross-signing; the human excludes it; the agent shares its key and delivers; the human decrypts; **the agent store has zero inbound group sessions from a human**; a faulty human client that does send the agent a room key: the gateway drops the to-device event and the agent still holds none; the agent's identity replaced: human sees the change, holds and drops (A.3 point 3), then reads after acknowledging and a new session | Opt-in locally and `matrix-crypto.yml` (not gating), like S5 design F |
| Publications | CSP diff: only `frame-ancestors` on site pages changes, `PAGE_CSP` unchanged, a foreign framing origin is refused | Gating `CI` (backend) |
| Browser, two homes (C7's harness) | Section G.1 | Opt-in script and the non-gating workflow, as S5 |

### G.1 The acceptance evidence (goal `finish.acceptance`, fourth row, `goals/mission-21-group-chat.md:89-91`)

1. **Embeds of every kind, attributed, rendered identically.** From the agent on
   home A, into a room with a human on home B: a document, an image, a video
   and interactive HTML (publications on the harness's content origin, subdomain
   style) and an external HTTPS URL. All render with the same card component;
   the owner header reads "Agent of …".
2. **Agent prose is refused at both layers.** (a) The delivery API refuses a
   request that is not a `DeliverEmbed`, and the agent client cannot make any
   other call. (b) A **test-only rogue agent**, which has the agent's keys and
   can encrypt arbitrary content, sends a prose message and every other event
   type of G's client row; the client shows the refused line and no text.
3. **`@agent` and `@bot` in the composer do nothing.** The S5 test stays
   (`S5 design D.7`).
4. **The agent's key store holds no human room key**: after a multi-message
   human conversation, the store is opened and its inbound group sessions listed.
   Zero from human senders.
5. **Unmodified stock client** in the room: it holds no keys and sees the two
   plaintext state events and nothing else.
6. **Revocation.** The owner leaves: the gateway revokes and leaves, a further
   delivery is refused. The offboarding call revokes every grant.
7. **No request on arrival**, captured at the network layer in the browser run.

---

## H. Work packages

Mutation class and review follow the goal (S6 is `orange`, one seat,
`goals/mission-21-group-chat.md:227-228`) except where marked **raise**: I
recommend red and two seats (one Claude-class and one Gemini-class reviewer, per
the 2026-12-13 routing ruling, `:431-434`) for the two packages that carry the
"agents cannot read human chat" property, and for the acceptance run. Sizes are
non-test lines (est.).

| # | Scope | Files | Depends on | Class / review | Tests | Size (est.) | Must not |
|---|---|---|---|---|---|---|---|
| **A0** | **Probe, report only.** On the in-memory homeserver of `packages/matrix-crypto/test-support/`: (1) a human machine **accepts and pins** a room key sent by a user it never listed in `prepareRoom` (the held-message path asks for the sender's devices once, `README:143-160`), so the agent's key is not dropped for want of an identity; (2) a headless principal bootstraps cross-signing and shows `verified` for itself; (3) the hybrid core runs on Node: which of R1 (native), R2 (binding + IndexedDB double) or R3 (identity only) is feasible, with timings; (4) an outbound session can be discarded between deliveries and the next share makes a new key; (5) a native host over the crate's public API needs no upstream line | Scratch in a lane (no checkout copy in `/private/tmp`); a short report under `docs/reports/` | none | green (report) | n/a | report | Add a line to `packages/matrix-crypto/patches/`; build outside the shared cargo folder |
| **V1** | The embed schema (D.1), the shared vectors, the contract types, the closed reason-code vocabulary | `packages/contracts/` (types), a vectors JSON beside it, `backend/src/modules/agent-threads/` and `frontend/src/app/lib/chat/embeds/` validators | none | orange / one | Both validators pass every vector; mutation: each rule's removal fails a vector | 150–250 plus vectors | Share a runtime module across `frontend/` and `backend/`; put a free-text field in |
| **D1** | The driver's `refuseUsers` option and the `recipient-refused` error; and, if A0 confirms, a method that discards a room's outbound session | `packages/chat-crypto/src/driver.ts`, `port.ts`, `worker-protocol/`, README rules row | none (coordinate with the open driver follow-up) | **raise** red / two | Agent in the list fails before any claim; transport spy sees nothing; the worker protocol version changes and its mirror test fails until updated | 80–140 | Touch `packages/matrix-crypto/patches/`; add a deny-list inside the crate |
| **P1** | `createRoom` gets `power_level_content_override.events` for `x.agent.grant` and `x.agent.principal` (B.4); one new endpoint pinned to the `x.agent.grant` state type and the sender's own key | `frontend/src/app/lib/chat/matrix/api.ts`, `endpoints.ts`, tests | C1 (landed) | red / two (it widens the transport allowlist) | A room made has the levels; the endpoint refuses any other type or key; no state send of anything else exists | 80–150 | Send any plaintext event; make the level lower than the default for groups |
| **B1** | The `agent-threads` module: migration (tables of B.3, `matrix_accounts` widened), grant service (mint with a live membership check, list, revoke with reasons), `revokeGrantsForOwner`, `revokeGrantsForRoom`, audit rows, routes, facade, architecture-test compliance | `backend/migrations/`, `backend/schema.sql`, `backend/src/modules/agent-threads/`, `app.ts` mount | S4b backend (landed) | orange / one | Mint refused without membership; each revoke reason; offboarding; ownership and RLS; the schema-drift workflow | 700–950 | Mint a grant for another person's agent; store a title, URL or content |
| **B2** | Agent principals in the identity bridge: provisioning `kind='agent'`, `mintAgentLoginToken`, deactivation with the owner, the `a…` namespace guard | `backend/src/modules/matrix-identity/` | B1 | orange / one | Person and agent localparts cannot cross; a person's token function refuses an agent id and the reverse; deactivation cascades | 150–250 | Create an application-service namespace over `p…`; mint with a person's id |
| **B3** | Publications: `SITE_CSP`'s `frame-ancestors` to the app origin; `PAGE_CSP` unchanged; a facade function resolving a content-origin URL to the user's own live publication (title, version, audience) | `backend/src/modules/publications/publications.shared.ts`, `publications.manage.ts` or `.serve.ts`, facade | none | orange / one, **with the protected-surface checklist** (`goals/mission-21-group-chat.md:171`) | CSP diff test; the lookup refuses another person's, revoked and expired links | 150–250 | Widen any directive but `frame-ancestors`; add an endpoint to the content server; return the token |
| **N1** | **Native crypto host** for the backend: the crate with SQLite, hosted as a sidecar or addon, plus the RPC `CryptoCore`. Design with S3.8's native binding so both share one Rust core | A new package of ours outside the upstream trees, `packages/chat-crypto/` (the `CryptoCore` implementation), a release step like S3.7f | A0, S3.8 | **raise** red / two | The driver's rules table on the native core; crash and restart keep the index; one writer | 1,150–1,750 | Add upstream lines beyond 10; build outside the shared cargo folder; bundle a toolchain in the image without a hash-checked release |
| **G1** | **Gateway runtime**: the agent's Matrix client (allowlist: login, keys, to-device send, restricted sync, join, leave, state send of `x.agent.principal`, encrypted room send), the restricted sync and its to-device drop, the invite and join flow, session lifetime, the advisory lease, the sealed store | `backend/src/modules/agent-threads/` topic files | B1, B2, V1, D1, a `CryptoCore` (N1, or R2/R3 for the first runs) | **raise** red / two | Section G's Node rows; the agent store has no human sessions; to-device dropped; invite from a non-owner declined | 700–1,000 | Process any to-device event; call a room-read endpoint; hold the owner's login or keys |
| **G2** | **Delivery API and job**: the typed `DeliverEmbed`, validation, limits, idempotency by transaction id, the durable-queue job and its failure hook, the credential endpoint for external runtimes | `backend/src/modules/agent-threads/`, `backend/src/jobs/registry.ts` (via the facade) | G1, B3 | orange / one | Every D.2 sender row; limits; restart does not duplicate; a credential cannot deliver where the principal has no grant | 450–650 | Offer any "send an event" call; read the room; fetch the URL |
| **T1** | The engine tool: schema, runner, approval card, fence in `streaming.ts`, exclusion for subagents, contracts for the card item | `backend/src/modules/chat/engine/tools/`, `streaming.ts`, `packages/contracts/`, the card in the assistant UI | G2, B3 | orange / one (`streaming.ts` is a protected surface) | Fence tests as S1's; never in shared, guest, Auto Mode or child turns; the model never sees a Matrix id | 250–400 | Create a publication; expose a room name or id to the model |
| **F1** | Client rules: the real classifier, the embed validator, `embed` and `agent-refused` kinds, the agent recipient filter, unread rule, `x.agent.*` state reducer | `frontend/src/app/lib/chat/eventKinds.ts`, `model.ts`, `roomState.ts`, `embeds/`, tests | V1, C2 | **raise** red / two | Section G client row | 350–500 | Render any string from a refused event; let `unknown` or a null device be `human` |
| **F2** | The renderer: card, frame host, media host, refused line, states and skeletons, the fetch policy, the origin class | `frontend/src/app/components/directchat/embeds/`, `lib/chat/embeds/` | F1, C4 | orange / one | Component tests per state; render makes no request; the frame attributes; class by kind matrix; long hosts and titles at narrow widths | 1,000–1,400 | Fetch on arrival; add `allow-same-origin`; call `preview_url`; draw an agent's profile |
| **F3** | Agent presence and grants UI: Agents section in the member list, "Add my agent" and "Remove", the thread address copy, the grants screen, system lines, "Hide agents", the owner-not-confirmed wording, the agent identity-change line | `components/directchat/`, the web app's API module, tests | F1, C4, C5, C6, B1 | orange / one | Each state; keyboard and accessible names; no pills for status | 700–1,000 | Offer to verify an agent as a person; auto-acknowledge an identity |
| **F4** | Pinned replies: the reply send path (human text with the relation and the pin), its renderer, "Re:" label | `lib/chat/client.ts` (send path), `eventKinds.ts`, `components/directchat/` | F2, C2, C4 | orange / one | The pin equals the embed's `n`; no pin when `n` is null; the label never uses reply text | 300–450 | Take a label from the reply's text; let a reply set a version |
| **E1** | Acceptance: the two-home run of G.1 with the rogue agent, the stock client, revocation and the network capture | `e2e/chat/` (with C7's), a non-gating workflow | C7, B1, B2, B3, G1, G2, F1–F3, P1 | **raise** red / two | G.1, all seven | 400–600 | Gate CI on it before it is stable |

**Total for S6**: about 6,600 to 9,700 lines of non-test code (est.), in fifteen
packages (one report only), with tests of about the same size (est.). **N1 is
about 17 to 18 percent of it and is shared with S3.8**, so S6's own share is smaller.

### H.1 What can run in parallel

```
now ──► A0 ──► (settles N1, or R3 for G1)
now ──► V1 ──► F1 ──► F2 ──► F4
now ──► D1
now ──► P1            (before C5 builds on createRoom)
now ──► B3
now ──► B1 ──► B2 ──► G1 ──► G2 ──► T1
                       ▲
        N1 (with S3.8) ┘      G1 may start on R2 or R3 first
F1 ──► F3                      (also needs C5, C6 and B1)
all of the above ──► E1        (also needs C7)
```

- **Start now, independently: A0, V1, D1, P1, B1, B3.** None waits on S5's
  unfinished packages. P1 is time-sensitive: it should land before C5 builds on
  `createRoom`.
- **Depend on S5**: F1 needs C2 (landed, with a follow-up in flight); F2, F4 need
  C4; F3 needs C4, C5 and C6; E1 needs C7. G1, G2, T1, B1, B2, B3, N1 and D1 need
  nothing from C3 to C7.
- **G1 can start before N1** on the browser binding in Node (R2) or the
  identity-only variant (R3), the way S5 develops against `FakeCrypto`. **No
  production switch turns on until N1 exists** and the agent runtime stays off
  unless `AGENT_DEVICE_SEAL_SECRET` and the chat flags are set.
- **The feature flag.** The agent features are off unless the bridge is on, the
  chat client flag is on, publishing's state allows the content class, and a new
  server-read setting (for example `CHAT_AGENTS_ENABLED`, default off) is on. A
  test covers each off state, as S5 does (S5 design G.0).
- **First package to start: A0.** It is small and its five answers decide N1's
  shape and G1's session design. V1 and D1 are the next, and both are
  dependency-free.

---

## I. Open decisions for the owner

Each with options and a conservative default. None is decided here.

| # | Question | Options | Conservative default |
|---|---|---|---|
| O1 | An agent is its own user, never a device of its owner (C.1) | Own user; a device of the owner (needs a per-device exclusion in the crate and the owner's identity keys); client-relayed inbox | **Own user.** It is the only option that costs zero upstream lines and keeps owner keys out of the agent |
| O2 | Review class of the key-isolation packages (D1, N1, G1, F1, E1) | The goal's orange, one seat; red, two seats | **Red, two seats.** The mission's central property rests on them |
| O3 | The native crypto host for the agent device (C.3) | Design with S3.8 so one Rust core serves mobile and the backend; the identity-only variant R3 as the first release; the browser binding with an IndexedDB double (not durable) | **Shared with S3.8; R3 only as a stopgap with A0's evidence; never R2 in production** |
| O4 | Who may add an agent to a room (B.4) | 1:1 either person, group moderators and admins (default); group any member; nobody | **1:1 either, group moderators and admins**, set in the power level, changeable by an admin |
| O5 | Does each delivery need the owner's approval (F) | Ask each time; ask until the owner sets a standing grant; never ask | **Ask each time**; standing per grant, never in Auto Mode unless set |
| O6 | A human's identity change the agent has not acknowledged | Fail and tell the owner, who may acknowledge for the agent through an audited action; the agent acknowledges by itself | **Fail and tell**: an agent that always accepts is a free pass for a substituted identity |
| O7 | Auto-load embeds from this install's content origin, or trusted origins (E.4) | None (click to load); content class only; content and trusted | **Click to load for every class** |
| O8 | Frame sandbox: `allow-same-origin`? Frames at all on mobile? | None, as HtmlView; add it for the content class only; link-out only | **No `allow-same-origin`; frames only in subdomain style and for open links;** S7 revisits |
| O9 | May a **human** post a URL that renders as an embed? | No (a link stays text); yes through the same card, attributed to the person | **No, in S6.** A person's link stays linkified text (S5 design D.6) |
| O10 | Inline external media (image, video, audio from other hosts) and a fetch proxy (E.4) | Click-to-load native elements, no proxy; link-out only; proxy through the backend | **Click-to-load native elements, no proxy**; link-out only if a strict CSP is chosen later |
| O11 | When the authorising human leaves, or is offboarded | The agent revokes, leaves and its store is kept 30 days then destroyed; keeps the grant until an admin removes it | **Revoke, leave, destroy after 30 days (est.)** |
| O12 | The `title` field | Backend-written for publications, agent-written (80 characters) for external; backend-derived for everything (no agent words); drop titles | **Backend-written for publications, agent-written for external, 80 characters.** The strictest option is "no agent words at all" and costs a worse card for external links |
| O13 | Delivery limits and retention | 10 an hour and 40 a day per room, 200 a day per principal; delivery rows kept for the grant plus 90 days; a later "updated since" check on the content server (optional B3b) | **Those limits; that retention; no version check in S6** |
| O14 | Showing an agent as "verified by its owner" | Not in S6 ("not verified", plain text); add a port method to verify by master key (a crypto change, S5 design H12) | **Not in S6** |
| O15 | Offboarding's scope | All grants the person owns; only grants in the organisation's rooms (needs a room-to-org registry S9 would add, B.5) | **All grants the person owns** |
| O16 | Whether an agent embed may notify a phone (S7) | Same as any message; suppress where the platform allows | **Decide in S7;** S6 only records that the device can tell |
| O17 | A crate-level deny-list for agent users (C.4 layer 3) | None; 40 to 80 counted lines (est.) | **None.** Zero upstream lines for S6 |

---

## J. Risks

1. **Containment.** S6 itself adds zero counted lines, but it depends on a native
   host (N1) and on S3.8. The series is at 1,693 of 2,000 (`README:2552`) and S3.8
   is estimated at 150 to 250 more (`README:2028-2029`), or near 1,735 in
   total on the goal's later estimate (`goals/mission-21-group-chat.md:319`).
   **N1 must need no more than 10 upstream lines, the way the wasm binding did
   (`README:2555-2557`); more means stop and escalate with the rebase
   measurement, not raise the limit** (D-CONTAINMENT). A0 checks this first.
2. **The independent audit (S10).** S6 adds no cryptography, but it adds uses of
   it that the audit should cover, and the dossier should say so: (a) the
   exclusion rule, I1 and I2, as three places (classifier, filter, driver
   refusal); (b) the restricted sync that drops to-device events; (c) the agent's
   policy on others' identity changes (O6); (d) the namespace rule; (e) the
   interplay of the 60-second hold with an agent identity change (A.3 point 3);
   (f) the claim "the agent's store holds no human room key" and the test that
   shows it. **The dossier must state the property as an enforced list with a
   refusal at the port, not as an impossibility** (C.4): a modified human client
   can share with an agent, and a hostile build of the web app served by the
   backend can. No user-facing wording about the encryption's strength before the
   audit; this report proposes none.
3. **Probe-dependent assumptions.** Five claims here are inferred and A0 checks
   them: a human machine takes a key from an unlisted sender; the headless
   bootstrap; the Node hosts; discarding an outbound session; the host needing no
   upstream line. If (1) fails, the fix is a small driver step that tracks the
   agent's identity without sharing; if (4) fails, session lifetime falls back to
   the room's rotation settings.
4. **The agent gateway is a high-value process.** It holds the agent keys and
   can send any valid embed as the agent. A compromise can deliver phishing links
   to every room an agent is in, bounded by: embeds only, host shown, no load on
   arrival, per-room limits, a kill switch (revoke all grants for a principal),
   and no read of any human content. It cannot read chat or act as the owner
   (C.2). The bridge's existing exposure stands: the signing key signs in as any
   account (D-SIGNIN) and the re-authentication secret can replace an identity
   (D-IDENTITY-RESET), both loud to contacts.
5. **The web client is served by the backend.** The filter and refusals live in
   JavaScript the same backend serves, so a compromised backend could ship a
   client that shares keys. This is true of the whole web chat and is the reason
   S7 bundles the code. Say it in the dossier.
6. **Prose through the narrow channels.** `title` and the URL path are the only
   places an agent can put words (D.3). Bounded by 80 characters, rate limits and
   not displaying the path; not eliminated unless O12's strictest option is chosen.
7. **A bearer link in a room is a bearer link.** Anyone in the room can copy it
   and anyone they give it to can open an `open` publication
   (`docs/publishing.md:44-49`). A living link also shows later edits. The
   approval card says both; passwords and sign-in gating exist and open in a tab.
8. **Lost keys on an identity change.** A receiver that drops a held agent key
   cannot tell the agent, so deliveries in that session stay unreadable on that
   device (`README:182-183`). Mitigation is session discard (C.6); the remaining
   cost is a gap, not a leak.
9. **Rooms made before P1.** They have the stock power level for custom state
   (50): groups get the conservative default by accident, 1:1 rooms cannot add an
   agent until someone raises the level. Acceptable, stated in the UI.
10. **Foreign agents and bots.** The namespace guarantee holds for the accounts
    this install's bridge makes. A foreign home's bot with a person-like name is
    a person to every client (C.5). Consent before contact is the control.
11. **Plaintext metadata.** The two state events and the agent's membership tell
    every involved server which owner authorised which agent in which room. The
    backend operator also records the room ids of its principals' grants
    (B.3). Stated in the privacy inventory and in S8's pages.
12. **Frames and the content origin.** B3 changes a protected surface. The test
    that only `frame-ancestors` changed, and that the password and not-found
    pages stay unframeable, is the guard. In `path` URL style no frame is used.
13. **Schedule.** N1 is the longest pole and shared with S3.8. Everything else
    can land behind the flag first, which is why the packages are split as they
    are.
14. **Push noise (S7).** An embed may buzz a phone as "New message" (E.6, O16).

---

## Found wrong or contradictory while reading

1. **The S5 design names a function that does not exist.** It says the send
   path "takes its member list from one function (`recipientsFor(roomId)`)"
   (`docs/reports/mission-21-s5-web-client-design-2026-12-12.md:739-741`). The
   code has a `filterRecipients` option applied to `recipients(cached)`
   (`frontend/src/app/lib/chat/client.ts:54-55`, `:1308`;
   `roomState.ts:599`); no `recipientsFor` exists.
2. **The goal's S6 scope reads as device-level exclusion.** "Human devices
   strictly exclude agent devices from human Megolm key sharing"
   (`goals/mission-21-group-chat.md:226`). The port has no per-device exclusion
   (`packages/chat-crypto/README.md:1667-1670`), and a device of the owner would
   be trusted by the trust rule. The design in section C meets the goal's intent
   with a *user* the owner does not own a device of. Read the sentence that way.
3. **The goal says the agent encrypts "via x.olm-mlkem768.v3"** (`:226`). That
   algorithm carries the **room key share** (the to-device session); the embed
   itself is a Megolm event under `x.megolm.v1.aes-sha2.olm-mlkem768`
   (`packages/matrix-crypto/README.md:70-75`). Not a conflict, a wording to be
   careful with in the dossier.
4. **The S4b design and the implemented table differ.** S4b has
   `kind in ('person')`, `owner_user_id … not null … on delete cascade`
   (`docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md:118-135`); the schema has `kind in ('person', 'reset_sink')` and
   `owner_user_id … on delete set null` (`backend/schema.sql:8302-8303`, `:8323`).
   B1's widening must start from the schema, and an agent's cleanup is done by
   code (B.5), not by cascade.
5. **S4b's "the owner's client signs the agent's master key"**
   (`docs/reports/mission-21-s4b-identity-bridge-design-2026-12-11.md:942-944`) has no method behind it (`port.ts:648-724`; S5 H12). It is
   not relied on here (O14).
6. **Publications cannot be framed today.** `frame-ancestors 'none'`
   (`publications.shared.ts:496`), and `docs/publishing.md:111` lists it among the
   page headers. The goal's "sandboxed separate-origin iframes" needs the change
   in B3.
7. **`docs/publishing.md` says a published page's safety is the separate origin,
   not a sandbox** (`:57-62`), and that `path` style shares one origin
   (`:68`). A frame is therefore tied to `subdomain` style (E.5).
8. **No Choir artifact URL form exists in this repository.** The goal says Choir
   artifacts render identically; with nothing to match, "trusted origins" is a
   setting (E.1), not code.
9. **One S5 sentence understates what S6 needs from S5.** "S6
   registers `x.artifact.embed` with the uniform URL embed renderer" (S5 D.7)
   leaves out that S6 also needs one state-send endpoint and a `createRoom`
   change (P1), because C1 allows neither.
10. **The goal's `now` card still says "Not started: … S6"** (`:438`); true, and
    A0, V1, D1, P1, B1 and B3 can all start without S5's open packages.

---

*Nothing was built or run for this report except `grep`, `sed`, `wc` and `git`:
no cargo build, no Docker, no scratch copies of the repository. The only file
added is this one, on branch `docs/mission-21-s6-design`.*
