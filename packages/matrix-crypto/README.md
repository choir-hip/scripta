# matrix-crypto: the upstream crypto patch series

This directory carries a small patch series against two upstream Matrix
repositories. The series adds an experimental hybrid Olm session set-up
(`packages/pqolm/`, specified in `packages/pqolm/SPEC.md`) to
`matrix-sdk-crypto` behind an off-by-default cargo feature, `x-hybrid-olm`.
There is no fork repository. The pins and the patches live here, and
`apply.sh` builds the patched trees from them.

**Unaudited.** Neither the session set-up crate nor this series has had an
independent review. Nothing built from here is fit to protect real
conversations yet.

## Status: incomplete, tests only

The series carries work packages S3.0 (the scaffold), S3.2 (names and
records), S3.3 (prekeys), S3.4 (the initiator), S3.5 (the responder and
the single write) and S3.6 (refusals and trust) of
`docs/reports/mission-21-s3-sizing-2026-12-11.md`, and S3.7a and S3.7b
(the browser binding, `wasm-binding/`, and its tests from JavaScript) of
`docs/reports/mission-21-s3-bindings-design-2026-12-11.md`.
**A build with `x-hybrid-olm` on is not a working client and not a safe
one. Use it in tests only.** With the feature on it is hybrid-only: two
builds of this series set up hybrid sessions with each other, exchange
to-device messages on them, and encrypt and decrypt rooms under the hybrid
room algorithm, with room keys carried only over hybrid sessions and only
between devices their owners' cross-signing identities sign. Classical Olm
is refused both ways, and so are stock rooms, key backup, room key imports
and exports, secrets bundles, history bundles, forwarded room keys and key
requests, and dehydrated devices (see "What a feature-on build refuses").
A feature-on build now has a browser binding that JavaScript can drive, for
tests (see "The browser binding"); there is still no client, no TypeScript
driver enforcing the caller rules (S3.7d), no cross-tab lock (S3.7e), and
the native binding exposes nothing yet (S3.8). Nothing has been audited.

**Upstream's own tests run on hybrid sessions.** With the feature on,
upstream's test helpers set up hybrid sessions (S3.5), and the shared helper
that introduces two machines to each other cross-signs both (S3.6's fix
round), so the tests built on it meet the trust gate as trusted peers. Tests
that make their machines some other way still meet it untrusted. 56 of
`matrix-sdk-crypto`'s unit tests fail with the feature on (65 with the
bindings' feature set; one more of each on Linux, which compiles a test
macOS does not), each by design and each pinned in `verify.sh` to
its cause, in groups named by the refusal or rule (see "The series'
tests"). All of them pass with the feature off.

### What a feature-on build refuses (S3.6)

Every refusal is a typed error or the facility's unavailable outcome; none
panics. Each has a series test (see "The series' tests" for the map).

- **Classical Olm, both ways.** An `m.olm.v1` (or v2) to-device event is
  refused before any session is looked up or made
  (`EventError::UnsupportedAlgorithm`; the event comes out undecryptable).
  No classical session is made (`SessionCreationError::Hybrid` with
  `AlgorithmNotOffered`), chosen or sent on (`Session::encrypt` on a
  session without a hybrid record is refused before the ratchet moves),
  and no classical key is claimed, for any device.
- **Devices without the hybrid algorithm have no Olm.**
  `DeviceData::supports_olm` is true only for a device that lists
  `x.olm-mlkem768.v3`; any other gets no claim, no session and no
  to-device event (`OlmError::MissingSession`), and a room key share sends
  it an `m.no_olm` withheld notice instead of a key. A device that stops
  listing the hybrid algorithm (a replayed old device object, open item
  26) is such a device: nothing is sent to it, so there is nothing to
  downgrade to and no memory of what it listed is kept.
- **Curve25519 one-time keys are still uploaded.** The hybrid set-up uses
  them: the first claim of every pair is a `signed_curve25519` key. A
  classical pre-key message to one is refused like any classical message.
- **Rooms only under the hybrid room algorithm.** Outbound group sessions
  are made only for `x.megolm.v1.aes-sha2.olm-mlkem768`, which is now the
  default `EncryptionSettings::algorithm` and an accepted room setting; a
  share for any other algorithm is refused
  (`SessionCreationError::Algorithm`). The `m.room_key` content stays
  Megolm v1's. An inbound group session is made only from a room key that
  arrived in a hybrid Olm session, and records it: its stored algorithm is
  the hybrid room algorithm (the existing pickled `algorithm` member, no
  schema change). Two checks stand behind that: classical to-device
  content is refused before decryption, and the handler that takes a
  decrypted `m.room_key` takes it only if the Olm session that decrypted it
  carries a hybrid record (otherwise no inbound group session is made at
  all; unit test `machine::tests::test_x_hybrid_olm_a_room_key_needs_a_hybrid_olm_session`).
  A room event decrypts only if it is labelled with the hybrid room
  algorithm and its session records that; a stock-labelled event never
  decrypts, in any room, and its key is reported unavailable. A withheld
  notice for a hybrid room carries the hybrid name with Megolm v1's fields,
  and a hybrid peer reads it: its code reaches the undecryptable event's
  information (`MissingMegolmSession { withheld_code }`), as upstream does
  for stock rooms (recorded in `packages/pqolm/SPEC.md`, section 16).
- **Encryption information.** Since only hybrid room events and hybrid
  to-device events decrypt, every `EncryptionInfo` a feature-on build
  returns is for one of them; the `AlgorithmInfo` inside names Megolm v1
  (or Olm v1), upstream's types, because a new variant would belong to
  `matrix-sdk-common` and the bindings (S3.7, S3.8; open item 5).
- **Key backup.** `enable_backup_v1` leaves backups disabled,
  `save_decryption_key` keeps no key, the backup key is neither asked of
  our other devices nor accepted from them (neither as an `m.secret.send`
  answer nor pushed with MSC4385's `io.element.msc4385.secret.push`, which
  both bindings build; other pushed secrets still arrive as before), and
  `export_secret` gives none. Both bindings' libolm migrations drop a
  migrated backup decryption key instead of storing it (the backup
  version is still stored; it names a backup nothing can read).
- **Room key imports and exports, and secrets bundles.** An import
  imports nothing (`imported_count` 0), an export or export stream is
  empty, and `export_secrets_bundle` and `import_secrets_bundle` return a
  store error.
- **History bundles (MSC4268).** `build_room_key_bundle` carries no room
  key (every session is withheld as `m.history_not_shared`) and
  `receive_room_key_bundle` imports nothing.
- **Forwarded room keys and key requests.** A forwarded room key is
  dropped (logged) under either room algorithm's name. No key request is
  sent for any room event, whatever its label (`request_room_key` returns
  `EventError::UnsupportedAlgorithm`), and none is served: an
  `m.room_key_request`, even from our own verified device with a hybrid
  session to it, gets nothing back, whether it names a hybrid session or a
  stock one an older store or a libolm migration left (whatever
  `set_room_key_forwarding_enabled` says). Decided for S3.6, recorded in
  `packages/pqolm/SPEC.md`, section 16: a forwarded key does not record how
  its session first arrived.
- **The wasm binding's algorithm names.** With the feature on, the
  binding's `EncryptionAlgorithm.MegolmV1AesSha2` stands for the hybrid
  room algorithm both ways (its `new EncryptionSettings()` default and room
  settings), `Unknown` maps to the stock algorithm, which sharing refuses,
  and no algorithm value reaches `unreachable!`. A variant of its own is
  S3.7's. The FFI binding converts with `TryFrom` and returns an error for
  the hybrid room algorithm (room settings read back fail, nothing panics);
  its mapping is S3.8's (open item 10).
- **Dehydrated devices** (since S3.3): creating, rehydrating and uploading
  one return `DehydrationError::HybridOlm`.

The trust rule (`packages/pqolm/SPEC.md` section 1), as implemented
(`session_manager/hybrid.rs`, `trusted`):

- A device is sent to and accepted from only if its owner's cross-signing
  identity signs it (Matrix's self-signing key), and that identity is
  either our own, verified, or another user's with no unacknowledged
  change: `has_pin_violation()` and `was_previously_verified()` both false
  unless the identity is verified now.
- **Initiator side:** no session is chosen with, no claim made for, and no
  session made with a device that fails it (`Device`'s session choice,
  the claim routing and the session creation each check it); a to-device
  send to it fails with `OlmError::MissingSession`.
- **Responder side:** a hybrid message from a device that fails it is not
  taken and not lost: it is held, nothing decrypted and nothing spent, in
  the same bounded hold as a first message from an unknown device (section
  9.1; the caps and the 60 seconds below), and the sender's devices are
  asked for once. A held message is processed again at each sync's start
  once the store holds its device; while the device still fails the rule
  it is held again, keeping its first hold time, and once it passes (its
  signature learnt, or the identity change acknowledged) it is taken. If that
  does not happen within the 60 seconds, it comes out undecryptable and is
  gone: an identity change the user has not acknowledged within a minute
  loses what that user sent meanwhile, including room keys, so their
  messages under those keys stay unreadable on this device until the
  sender's session rotates (upstream: 100 messages or a week, or a member
  leaving). Series tests
  `trust::tests::test_a_new_devices_room_key_waits_for_its_signature` (a
  new device whose signature arrives after its room key) and
  `trust::tests::test_a_room_key_sent_during_an_unacknowledged_change_is_taken_once_acknowledged`.
  Nothing is sent back either way.
- **Room keys:** the identity-based strategy is forced whatever the
  caller passes. Our own identity must be verified to share at all
  (`CrossSigningNotSetup`, `SendingFromUnverifiedDevice`); a device its
  owner does not sign gets an `m.unverified` notice; a device on the local
  blacklist gets an `m.blacklisted` notice, signed or not, and blacklisting
  a device the session reached rotates the session; a changed identity
  (pinned or verified) stops the share with
  `SessionRecipientCollectionError::VerifiedUserChangedIdentity`, and
  nothing is sent to or taken from that user, until the change is
  acknowledged with upstream's `pin_current_master_key` (a pinned
  identity) or `withdraw_verification` (a verified one; pinning alone does
  not lift it while the old verification stands).
- **When trust arrives later, on the sending side:** a member device left
  out for want of trust gets the room key at the next share once it passes
  the rule, at the session's current index (upstream's sharing: a withheld
  device was never counted as shared-with), so it reads from then on
  without waiting for a rotation; a device that stops passing it is no
  longer a recipient, which rotates the session (upstream's rotation on a
  removed device). Series tests
  `trust::tests::test_a_device_trusted_later_gets_the_room_key_from_where_it_stands`
  and `trust::tests::test_a_blacklisted_device_gets_no_room_key`. The
  sender cannot know that a receiver dropped a key it sent (the case
  above): nothing tells it.
- **Secrets** go only to and from our own devices that our verified
  identity signs, and only over hybrid sessions (the only Olm there is).

What the rule leaves open in section 1, decided here, for the audit:

1. "Verified" for our own identity is upstream's local mark (set when we
   hold its private keys, or by `OwnUserIdentity::verify`); our own other
   devices are trusted only while it is set. Pinning at first sight is
   not enough for our own identity.
2. Section 1 says a change is shown to the user; it does not say what
   happens until then. Here nothing is sent to or taken from that user
   (both ways, to-device and rooms) until it is acknowledged.
3. A verified identity that changes is treated as a pinned one that
   changed (blocked until `withdraw_verification`).
4. Trust is checked when a session is chosen, made or used and when a
   message is decrypted; room keys already accepted from a device that
   later stops being trusted stay usable (upstream's behaviour), and
   events already decrypted are not revisited.
5. What a first message carries is checked at decryption (when it is
   kept); a secret in it is checked again by the gossip machine when
   handled, against the trust state then.
6. A device we hold no identity for at all fails the rule (no
   trust-on-first-use of a device without an identity).
7. Withheld notices to untrusted devices (`m.unverified`) and to devices
   without the hybrid algorithm (`m.no_olm`) are sent in the clear, as
   section 10 allows; they reveal that the device was left out, and why.
8. The unwedge dummy message (open item 28) and a reply to a refused first
   message (open item 39) are not sent: section 10 says a refusal reveals
   nothing.
9. Sharing is always identity-based. A device that was verified only
   locally (an interactive verification of a device not signed by its
   owner's identity, upstream's local trust) is still refused, because the
   rule asks for the owner's signature. The local blacklist is honoured as
   an exclusion only: a blacklisted device gets nothing even when its owner
   signs it, and nothing the blacklist says can let in a device the rule
   refuses. The settings an outbound session stores and reports
   (`EncryptionSettings::sharing_strategy`, also in its pickle) still say
   whatever the caller passed (`AllDevices` by default) while the
   identity-based strategy is what is applied; making them say so cost
   upstream lines the ceiling had no room for, and nothing reads the stored
   strategy to decide anything.
10. One member's unacknowledged identity change stops the room key share
   for the whole room, not just for that member: the share fails with
   `VerifiedUserChangedIdentity` and nobody in the room gets the key.
   Upstream does this only for users we verified; with every identity
   pinned at first sight, the feature makes it apply to every user. The
   alternative, leaving the changed user out and sending to the rest, is
   what upstream's identity-based strategy does for users not verified.
   **Owner decision**; the conservative reading (stop the share) is the
   one taken.

The same ten, with the conservative reading of each and whether it was
taken:

| Question section 1 leaves open | Conservative reading | Taken? |
|---|---|---|
| Does our own identity need verifying, or is first sight enough? | Verified | Yes (upstream's local mark) |
| What happens between an identity change and the user's acknowledgment? | Nothing sent or taken, both ways | Yes; what arrives meanwhile is held 60 s, then dropped |
| A verified identity that changes | Blocked until the verification is withdrawn | Yes; a pin alone does not lift it |
| Room keys already accepted from a device that later loses trust | Drop them | No: kept, as upstream keeps them; dropping loses history the user already read, and trust can come back |
| What a kept first message carries | Checked at decryption and again when handled | Yes, for secrets |
| A device with no identity at all | Fails the rule | Yes (no trust on first use) |
| Withheld notices to left-out devices | Send nothing | No: sent in the clear, as section 10 allows, so the user learns why |
| Unwedge dummies and replies to refused first messages | Send nothing | Yes |
| Local trust and the local blacklist | Owner's signature required; blacklist excludes | Yes; the stored strategy still names the caller's |
| One member's unacknowledged identity change, in a room with others | Stop the share for the whole room | Yes, pending an owner decision; the alternative leaves out only that member |

### Product consequences of the refusals

What a person using a product built on this will notice, and what the
product has to do about it:

- **Signing in on a new device by QR code is not available.** That method
  hands the new device a bundle of secrets in one go, and such bundles are
  refused.
- **There is no key export.** Message history cannot be moved to another
  app, or carried across a reinstall, by exporting and importing keys.
- **A new device starts with no message history.** It can read messages
  sent after it was added, but nothing from before: no other device hands
  old keys over, and there is no server-side backup to restore from.
- **Losing every device loses all history.** With no backup, the keys
  exist only on the devices themselves.
- **Every account must have cross-signing set up before it can send or
  receive anything.** The product must do this automatically at first
  sign-in, without asking.
- **A second device can neither send nor read until an existing device
  has verified it.** Until then it is shut out on both sides. Verifying it
  must be part of adding a device, not an optional step later.
- **When someone's identity changes, the product must show it and let the
  person accept it.** Until it is accepted, nothing is exchanged with that
  person in either direction. What they send in the first minute is held
  and arrives once the change is accepted; anything later is lost for that
  device until the sender's room keys change.
- **One person's identity change stops everyone sending in every room
  shared with them.** When any member of a room resets their identity (or
  their homeserver forges a reset), nobody can send into any room that
  member is in until each sender accepts the change, because the room's
  keys go to nobody while one member's change is unaccepted. Upstream
  does this only for people the user verified; here it applies to
  everyone. Whether to leave that member out and keep sending to the rest
  instead is an owner decision (ambiguity 10).
- **Blocking a device works; trusting one by hand does not.** A device
  someone blocks gets nothing, even if its owner vouched for it. A device
  someone marks as trusted by hand still gets nothing unless its owner's
  identity vouches for it.
- **Mixed rooms do not work.** Someone on an ordinary client sees nothing
  from people using this build, and this build sees nothing from them.

What the responder does now (S3.5):

- A first message (`x.olm-mlkem768.v3` pre-key message) is accepted as
  section 9 of `packages/pqolm/SPEC.md` says: the content must name our own
  identity key; the sender's one device with that key is looked up in the
  store (9.1); `pqolm` verifies the device and accepts it
  (`hybrid_olm_glue::responder::initiator_device`, then the account's
  `PrekeyStore` through the glue's `Prekeys::accept`).
- **A first message not accepted yet** is not refused: one from a device
  the store does not know yet (9.1), or one that arrives while the kept
  events are full (below). Since S3.6's fix round the same hold also takes
  any hybrid message from a device the trust rule refuses (see above); such
  a message is held again, from its first hold time, at each retry until
  its device passes the rule. It is held in memory
  (`hybrid_olm_glue::responder::Held`), and the sender's devices are
  queried. The hold is bounded per user, per server name and in all: at
  most 256 messages and 1 MiB per user, 512 and 4 MiB per server, 1,024
  and 8 MiB in all (bytes are the held events' JSON), each for 60 seconds.
  "Per user", not per device, in the code and here: the device key is the
  sender's to name before the device is known. The per-user count lets a
  new device's first burst through, one room key per room it shares with
  us (a pre-key message with `x.kem` is about 3 KB): a user in up to 256
  encrypted rooms with us, within the 1 MiB that is the real bound. Past a
  bound, the newest message of the user holding the most (by count, or by
  bytes when a byte bound is exceeded) among those that bound covers goes:
  a user flooding the hold loses its own messages first, and once users
  hold as many, they lose alike. A dropped or expired message comes out
  undecryptable; nothing of it was spent, so its sender's next message, on
  a new session, works. The 60 seconds are by the wall clock: a clock set
  back lengthens a hold (within the bounds), one set forward ends it at
  once. A user's devices are asked for once while any message of theirs is
  held, whatever device keys their messages name (the marks of one user
  coalesce into one `/keys/query`). A held message is processed again only
  once the store has a device with its sender key (the user's devices were
  refreshed), and reported at expiry
  otherwise. A retry, expiry or drop takes effect only when the write of
  the pass that saw it committed (`Held::due` reads, `Held::settle`
  applies after the commit); a pass whose write is refused leaves the hold
  as it was.
- Every refusal looks the same from outside: the event comes out as
  undecryptable, nothing is sent back, nothing is spent, and no session is
  made.
- **One write per sync.** Every first message a sync accepts is folded into
  the account's one prepared write (`pqolm::PreparedBatch`). The sync's
  `Changes` carry the account (`Changes::account`), and each store writes
  it in the same transaction as the new sessions, their room keys and
  everything else: the memory store under its locks, SQLite in one
  `BEGIN IMMEDIATE` transaction, IndexedDB in one `readwrite` transaction.
  There is no schema change.
- **Compare-and-swap.** Inside that transaction each store reads the head
  of the stored account's prekey pickle and refuses the whole write unless
  it follows it (`hybrid_olm_glue::responder::check_generation`, through
  `pqolm::PrekeyStorePickle::follows`): the write stores exactly the next
  generation and was prepared from the state whose last write the store
  names. A copy whose counter started again from an older state, or a
  process that slept through other writes, is refused even at the right
  generation number. A write that was refused or whose outcome is unknown
  is checked against the reloaded store by its id
  (`pqolm::PrekeyStore::holds_write`): if it landed, the sync goes on; if
  not, the cached account and sessions are dropped, and the sync is
  processed again, up to 3 times in all; after that the error is
  returned. After a refused write, each sync start reads the stored
  account and, if another writer moved its generation, starts from the
  stored one instead of the cached one.
- **Nothing a first message carries is lost once its session is stored.**
  What a first message carries besides the room key stored with it (under
  `packages/pqolm/SPEC.md` section 16, "The plaintext in the storage
  transaction", and the note after it), and the later events of the same
  sender in that sync (more pre-key messages on the session it opened,
  `SessionPendingInBatch`, or anything else from that sender), are kept in
  the account's pickle (`PickledAccount::hybrid_kept`,
  `hybrid_olm_glue::prekeys::Kept`) and so are stored by the sync's own
  write, with the sessions, under its compare-and-swap. After it
  committed, each kept first message is handled in a save of its own
  (without the account: nothing can refuse it) that also stores a mark
  that it was handled (`Pending::handled_mark`: its message hash under
  another sender name), and is released in its place among the sync's
  events; the later events kept after it are then processed in a second
  pass, in the order they arrived. The released ones are forgotten in one
  write of the account.

  So the events of one sender come out, and are handled, in the order
  they arrived; other senders' events are not held back, so the order
  across senders can change: arrival `p0 a p1 b p2 c p3`, where `a` is a
  first message and `b`, `c` and `p2` come from its sender, comes out as
  `p0 a p1 p3 b p2 c` (series test
  `test_a_senders_events_come_out_in_the_order_they_arrived`).

  A process releases a kept message once: it remembers in memory what it
  released until the forget lands (`Held::to_release`, `attempted`,
  `unforgotten`). A refused forget is logged and tried again at the next
  sync's start; the sync itself succeeds. A kept message whose handling
  fails (its save fails) is tried again at the next sync's start; after
  3 failed attempts in one process, or at a failure once it is over 24
  hours old (it is kept with its time, so this holds across restarts), it
  is released as undecryptable and forgotten, so one bad message never
  stops the syncs (`KEPT_TRIES`, `KEPT_GIVE_UP_SECS`).

  What is kept is bounded (`KEPT_MAX`): 32 events and 512 KiB (each event
  as received, plus a first message's plaintext). Every write of the
  account rewrites them, so they stay small. While they are full, no
  further first message is accepted: it is held as above, nothing spent,
  and accepted by the next sync, once they were handled. A later event of
  a sender that would be kept is then processed at once instead, out of
  its sender's order. One first message can pass the byte bound by its own
  size.

  At each crash point:
  - before the sync's write lands: nothing is stored; the redelivered sync
    accepts the first message again;
  - after the sync's write, before a content is handled: the next sync
    start handles and releases it first;
  - after it was handled and saved, before it was forgotten: the next
    start releases it to the application again, without handling it again
    (its mark is stored): the verification and gossip machines and the
    stores see it once;
  - another writer between the two writes: the forget is refused, and
    tried again by the next sync; the same sync returned the events, once;
  - every forget refused: each is released once by this process, every
    sync succeeds, and what was kept stays stored until a forget lands.

  Nothing a first message carries is released, gossiped or verified before
  its write landed. (Events on sessions that already existed are handled
  as upstream handles them: in memory during the sync, released after its
  write. When a write is refused and the sync processed again, those are
  handled a second time, as upstream would on a redelivered sync.)
- **Sessions enter the cache only once stored.** A new session is added to
  the sessions cache after the store's save returned; a refused write
  leaves the cache without it.
- **Prekeys dropped by a build without the feature are replaced at once.**
  Once an account with prekeys was saved, the store keeps a mark in a
  custom value (`x-hybrid-olm.prekeys`, in each store's own key-value
  slot: no schema change). A build without the feature rewrites the
  account without its prekeys, and without what it kept (`hybrid_kept`),
  but leaves the mark. An account loaded with no prekeys gets new ones at
  the load, as an account new to them does: 50 one-time prekeys and a new
  reusable pair, saved at once and sent with the first upload. Where the
  mark is set the loss is certain, and it is logged. The old one-time
  prekeys on the homeserver cannot be withdrawn (no request removes
  uploaded one-time keys), so up to 50 first messages to them are refused
  (undecryptable, nothing spent on our side) until senders have used them
  up; the old reusable one is replaced by the upload. The mark is written
  after the account's first save, in a write of its own: a crash between a
  brand-new account's first save and the mark, then a downgrade, goes
  unlogged (the keys are replaced all the same). A restore of the whole
  store restores the mark with it, so the mark cannot tell that case: the
  compare-and-swap's lineage refuses a restored copy's writes against a
  newer stored state, and a restored device still needs
  `hybrid_retire_after_restore`. Tested with real builds of both kinds on
  one store (`offon`, "The series' tests").
- Normal hybrid messages open only hybrid sessions whose record names their
  sender; classical messages never open a hybrid session.
- A stored session whose hybrid record does not match it is skipped with a
  warning when loading (`Session::from_stored`, in all three stores), and
  refused when saving.
- The second claim of a pair is handed out once, and `get_missing_sessions`
  returns a pending one before anything else (see open item 21).

What the initiator does now (S3.4):

- A device whose signed keys list `x.olm-mlkem768.v3` counts as able to
  receive Olm. When it has no session with a hybrid record, it gets two key
  claims: a `signed_curve25519` claim, in the request
  `get_missing_sessions` returns (beside any classical claims), and an
  `x.mlkem768` claim, handed out by `OlmMachine::outgoing_requests()` as an
  ordinary key-claim request. The two answers are paired per device in
  either order (see "The two claims" below). Every route that asks for a
  claim (a missing session, a wedged one, a key or secret request we could
  not serve) goes through the same pair of claims, with upstream's
  failure back-off; none ever asks for a Curve25519 key alone for such a
  device.
- The session is made only by `pqolm`: the device keys, both claimed
  objects and their signatures are checked by the crate, then
  `pqolm::create_outbound`. A refusal makes no session and marks the device
  failed with upstream's back-off (`SessionCreationError::Hybrid`).
- The SDK `Session` carries its `pqolm::SessionRecord`, which now keeps the
  KEM ciphertext `CT` until the session has decrypted a reply, across
  restarts (it is pickled with the session).
- `Session::encrypt` on a hybrid session sends `x.olm-mlkem768.v3` content
  through `pqolm::event::encrypt`, with `x.kem` on every pre-key message and
  on none after a reply.
- A device that lists the hybrid algorithm is sent to only on a session with
  a hybrid record: a classical session with it is never chosen, and does not
  count as its session. Nor does a hybrid session that could not send (an
  initiator's session that lost `CT` before any reply, which only corrupt or
  foreign state can show): it is replaced.

**What is still classical, or not done:**

- The ratchet after the set-up is Olm's and Megolm is unchanged, as the
  specification says.
- `EncryptionInfo` names upstream's Megolm v1 and Olm v1 types for hybrid
  events (above; open item 5).
- `matrix-sdk`'s dehydration path is outside this series (open item 18).
- A stock client in a hybrid room, or a hybrid client in a stock room,
  reads nothing of the other's (section 12, "Mixed rooms").

With the feature off, nothing changes.

What must land before a feature-on build is a client at all:

- **S3.7c to S3.7f and S3.8:** the browser binding's surface is built
  (S3.7a, "The browser binding"); still to come are the compare-and-swap
  head slot, the TypeScript driver that keeps the caller rules (open item
  21, the sync token, one upload in flight), the Web Locks owner lock, the
  checked-in package and its frontend packaging, the native binding, and
  the application's part of the trust rule: showing identity changes and
  acknowledging them, and cross-signing and verifying its own devices.

### Rules for anyone building with the feature

- **Never open a store written by a feature-on build with a feature-off (or
  older) build.** That build ignores the session record, re-saves the session
  without it, and from then on the hybrid session is reported as classical.
  It also drops the account's prekeys and what the account kept
  (`hybrid_kept`: first messages' contents not yet handled are lost); a
  feature-on build that opens the store again replaces the prekeys at once
  (see above), but the sessions' records and the kept contents are lost.
- **Do not advance the sync token past a failed `receive_sync_changes`.**
  "Nothing lost on error" assumes the client hands the same to-device
  events in again after an error, as `matrix-sdk` does. A caller in S3.7 or
  S3.8 that moves its token on regardless loses what the failed sync held.
- **Handlers may see a kept event twice, in these cases only.** The
  application can be handed one of the events a first message carries
  (anything but its room key) a second time after a restart (the process
  stopped after it was handled and saved, before it was forgotten), or
  from a second process on the same store. The SDK's own handling (the
  verification and gossip machines, the stores) happens once per store,
  except when the save of that handling fails and is tried again (at most
  3 times in one process, the machines seeing it at each attempt), and
  when two processes on one store both start after a crash and handle it
  before either saved its mark (open item 35). Make handlers of such
  events idempotent.
- **Call `get_missing_sessions` until it returns `None` before every room
  key share and before serving key requests** (S3.7, S3.8 callers): a new
  hybrid device needs both claims of its pair before it has a session (open
  item 21).
- **Call `OlmMachine::hybrid_retire_after_restore` after a known restore
  of the device from a copy of its store, and whenever
  `OlmMachine::hybrid_prekey_health` reports `needs_retirement`** (the
  account's fallback keys moved behind the prekey store's back), and at no
  other time: it is destructive, since a pre-key message already on its way
  under the retired fallback key no longer decrypts (a review probe of the
  browser binding lost one to an unneeded call). Until then the device does
  not rotate its fallback key.
  The retirement is refused while keys wait for upload; send the key upload
  first. Read `hybrid_prekey_health` for what the prekeys' upkeep could not
  do (it never fails the sync it runs in): `waiting_reports` counts the
  reports in a row that found keys waiting for upload (an upload that never
  succeeds keeps it growing), and `rotation_held_back` names a rotation the
  wait holds back. Surface it, to the user or the logs. The browser
  binding exposes them as `hybridRetireAfterRestore` and
  `hybridPrekeyHealth` (`wasm-binding/`); the native binding does not yet
  (S3.8). An account that was classical needs nothing: it gets its
  store when it is loaded.
- **Cross-sign every device and verify your own identity.** A feature-on
  build sends nothing to, and takes nothing from, a device its owner's
  identity does not sign, shares no room key until our own identity is
  verified, and stops at a changed identity until the application
  acknowledges it (`pin_current_master_key`, `withdraw_verification`).
- **Do not build inbound group sessions yourself.** The crate labels a
  room key with the hybrid room algorithm only after checking that it came
  over a hybrid Olm session, in its own `m.room_key` handling. The public
  constructors do not check: `InboundGroupSession::from_room_key_content`
  labels any key hybrid on the caller's word, and
  `InboundGroupSession::new` and `from_export` take whatever algorithm they
  are given. An application embedding the crate can build a
  hybrid-labelled session from any key with them and save it, which
  bypasses the provenance rule (SPEC section 12) entirely. (Making them
  crate-visible with the feature only would cost about 30 upstream lines,
  since Rust has no conditional visibility, and doing it unconditionally
  would change the feature-off API; S3.7 and S3.8 must not expose them. The
  browser binding does not: its export check asserts that the
  `InboundGroupSession` class has no constructor or factory. Upstream's
  libolm migration, `Migration.migrateMegolmSessions`, does store a session
  from outside, recorded as Megolm v1 and so never used by the hybrid-only
  core; the driver must not expose it, see "The browser binding".)
- **Handle a failed share; never encrypt after one.** Upstream's
  `encrypt_room_event` panics when the room has no usable outbound session
  (open item 42), which in the browser traps the WebAssembly instance. Use
  the browser binding's `encryptRoomEventChecked` and
  `encryptStateEventChecked`, never the raw calls, and one machine per
  store (see "The browser binding").
- **Turn on each binding's `x-hybrid-olm` whenever matrix-sdk-crypto's is on**
  (matrix-sdk-crypto-ffi, matrix-sdk-crypto-wasm, and the stores forward it).
  The bindings build `PickledSession` values behind their own feature, so a
  binding with its feature off does not compile against a matrix-sdk-crypto
  with it on.

## The browser binding (`wasm-binding/`)

S3.7a and S3.7b of `docs/reports/mission-21-s3-bindings-design-2026-12-11.md`
(sections 2, 3.1 and 3.2). **Tests only**, like everything here: a
feature-on build now has a binding JavaScript can drive, for tests; there is
still no client.

`wasm-binding/` is a crate of ours, `hybrid-crypto-wasm`, and it is the
WebAssembly module: `crate-type = ["cdylib"]`, with the patched
`matrix-sdk-crypto-wasm` in `.upstream/` as an rlib path dependency with
`x-hybrid-olm` on (which turns it on in `matrix-sdk-crypto` and
`matrix-sdk-indexeddb`, as the rules above require). Every export of
upstream's binding lands in this module unchanged; `src/lib.rs` adds a few
calls beside them. Inside upstream it costs 10 lines (wasm patch 0008):
`crate-type` gains `rlib`, and a `#[doc(hidden)]` accessor to the binding
`OlmMachine`'s inner machine, behind `x-hybrid-olm`, in a plain `impl` (not
exported to JavaScript). The crate is its own workspace with the
binding's `[patch]` section, `unsafe_code = "forbid"`, and a committed
`Cargo.lock` seeded from `locks/wasm.Cargo.lock`; `verify.sh` checks that
every package in it resolves as there (re-seed it as `series-tests/`'s is
re-seeded, from `locks/wasm.Cargo.lock`). Its licence is `AGPL-3.0-only`,
as `packages/pqolm`'s, which it links (the glue crate now says so too).
The built package carries upstream's `LICENSE` (Apache-2.0, from the pinned
clone) and our `NOTICE`, which names the main components and their
licences; the complete third-party notice and the AGPL text are in the
checked-in release beside it ("The release build" below). No existing
licence changed.

### What it adds

| Export | What it does |
| --- | --- |
| `hybridModuleHealthy()` | `false` once anything in the module has panicked (below, "A panic"); then every other export here rejects or throws `ModuleStoppedError` |
| `hybridPrekeyHealth(machine)` | Resolves to a plain object `{ needsRetirement, waitingForUpload, waitingReports, rotationHeldBack, lastError }` (`HybridPrekeyHealth`; the last two are strings or `null`): `OlmMachine::hybrid_prekey_health` |
| `hybridRetireAfterRestore(machine, options?)` | `OlmMachine::hybrid_retire_after_restore`. **Destructive**: a pre-key message already on its way under the retired fallback key no longer decrypts (a reviewer's probe lost one). Guarded: it rejects with `RetirementNotNeededError` unless health reports `needsRetirement`, or the caller passes `{ force: true }` (`HybridRetireOptions`), which only a known restore of the device from a copy of its store justifies; with or without force it rejects while keys wait for upload |
| `hybridRoomAlgorithm()` | `"x.megolm.v1.aes-sha2.olm-mlkem768"`, for a room's `m.room.encryption` |
| `hybridEncryptionAlgorithm()` | The binding's `EncryptionAlgorithm` value that stands for the hybrid room algorithm in this build (`MegolmV1AesSha2`, by wasm patch 0006's mapping, derived through it rather than named), for `EncryptionSettings.algorithm`: no caller guesses the enum |
| `hybridSetRoomEncryption(machine, roomId, options?)` | Stores the room's settings (`HybridRoomEncryptionOptions`: `onlyAllowTrustedDevices`, `encryptStateEvents`, `sessionRotationPeriodMs`, `sessionRotationPeriodMessages`), always under the hybrid room algorithm. Upstream's rule applies: a room's settings are written once, and any later change, even a tighter one, rejects as an `EncryptionDowngrade` |
| `hybridGetRoomEncryption(machine, roomId)` | The stored settings with the algorithm's real name (`HybridRoomEncryption`), or `undefined`. Upstream's `getRoomSettings` reports a hybrid room as `MegolmV1AesSha2` |
| `encryptRoomEventChecked(machine, roomId, type, content)` | Upstream's `encryptRoomEvent`, except that where upstream panics it rejects (below) |
| `encryptStateEventChecked(machine, roomId, type, stateKey, content)` | The same for upstream's `encryptStateEvent` |
| `decryptRoomEventChecked(machine, event, roomId, settings)` | Upstream's `decryptRoomEvent` for a hybrid room event, resolving to `HybridDecryptedRoomEvent`: `{ decrypted, algorithm, trust, shieldStrict, shieldLax, sessionId, messageIndex, senderCurve25519Key }`. `decrypted` is upstream's `DecryptedRoomEvent` (plaintext, sender, sender device); `algorithm` the hybrid room algorithm, so nothing is labelled hybrid that did not decrypt; `trust` (`HybridSenderTrust`, required: "Reading a decrypted event" below) what is known of the sender, with upstream's two shields beside it; the last three identify the message for the replay rule below. Rejects with `NotHybridError` for an event not labelled hybrid (before decrypting) or whose room key does not record the hybrid algorithm (only a key that came over a hybrid Olm session does; the crypto crate's `EncryptionInfo` still names Megolm v1, open item 5); with upstream's `MegolmDecryptionError` when decryption fails (or the trust requirement in `settings` is not met); and with `SenderMismatchError` whenever the event's claimed `sender` is not the user who owns the device that sent its room key, or that owner is not known, whatever the trust requirement: a spoofed sender never resolves |

Room ids cross as strings (upstream's `RoomId` keeps its inner value
crate-private). Every string parameter of these functions is taken as a
JavaScript value and checked before anything else runs: a non-string
(`{}`, a number, `undefined`, `null`, a Symbol, a BigInt, a boolean)
rejects with a `TypeError` ("… must be a string") instead of reaching
wasm-bindgen's glue, which would trap reading it (and that trap is not one
the panic hook sees: below). Sizes are bounded, in UTF-16 code units: a
room id or event type 255, a state key 65,536, content or an event 1 MiB
(1,048,576); longer rejects with a `TypeError` ("… is longer than …").
Other malformed input (a room id, an event, content, options) rejects with
a `TypeError` too. Nothing added builds an inbound group session,
reads a room key out, or adds convenience: the caller rules (the claim
loop, the sync token, one upload in flight, dedupe, health polling,
building `EncryptionSettings` from the room's settings) belong to the
TypeScript driver, S3.7d. The first S3.7a version had
`hybridRoomEventAlgorithm`, which checked an event's label and its room key
but not that the event itself decrypted (garbage ciphertext under a held key
was "hybrid"); `decryptRoomEventChecked` replaces it.

**The checked encryptions.** Upstream's `encrypt_room_event` and
`encrypt_state_event` `expect` an outbound session and `assert!` it is not
expired (open item 42), and on content that is JSON but not an object they
panic too (`outbound.rs`, `get_field("m.relates_to")`). In a hybrid-only
build a failed share is ordinary: a stock-algorithm share, an Olm algorithm
value, `CrossSigningNotSetup`, an unacknowledged identity change. The
checked call:

1. rejects with a `TypeError` unless the content is a JSON object and the
   room id is valid, before anything else;
2. waits for the module's gate: checked encryptions run one at a time (two
   at once on a session one message short of its limit would both pass, and
   the second would panic);
3. rejects with `NotHybridError` if the room's stored settings name another
   algorithm (see "Room settings" below);
4. reads the room's stored outbound session and rejects with
   `RoomKeyNotSharedError` unless it is present, shared (every request of
   its share sent), not invalidated, not expired by message count, more
   than 60 seconds from expiring by time, and not left behind by a failed
   encryption;
5. encrypts. If that fails (a failed store write, most likely, after which
   the machine's cached copy counts more messages than the stored one), the
   session is not used again and the machine's copy is discarded
   (`discard_room_key`, which marks the cached session invalidated even if
   its own store write fails too).

The recovery for every `RoomKeyNotSharedError` is the same: share again
(after `getMissingSessions` until it returns nothing, and sending the
share's requests), which makes a new room key, then call again. A test
fails a store write once in Chrome and checks that this recovery works.

**One machine per store.** The check reads the *stored* outbound session,
while upstream encrypts with the machine's *cached* copy. The two agree only
while a single `OlmMachine` owns the store. Two machines on one store (two
tabs, or two `initialize` calls in one page) each keep a cache: a
reviewer's probe had the second encrypt with a session the first had
rotated out and then overwrite the stored one (no trap, but the check is
unsound there). The cross-tab owner lock is S3.7e; until then the driver
must open one machine per store. **The residual:** the check reads the
clock after its store reads, just before upstream's call, and upstream's
`assert!` reads it again after `get_or_load` (which does not suspend when
the session is cached, as it is after a share; after a reload the first
encryption loads it from the store). If the wall clock jumps more than 60
seconds between the two (a laptop asleep at exactly that moment), the
assert traps. The cached session cannot be reached from our crate to
re-check it (the crypto crate keeps its cache private), so this stays; the
Chrome test `stranded` reproduces it with a jump of two hours, and shows the
module then stops cleanly (below) instead of hanging.

**A panic.** This build aborts on panic: the panic hook runs, then
`unreachable` traps the instance. A trap unwinds nothing: no destructor
runs, so a held lock, a `RefCell` borrow or wasm-bindgen's borrow of an
object stays held. What the caller sees:

- in a synchronous export (for example `getUserDevices` with a bad
  timeout): the call throws `RuntimeError: unreachable`; the module keeps
  working, but the object stays borrowed, so later calls on it (`free()`
  and `close()` too) throw;
- inside a promise's future (most exports): in a browser that promise never
  settles and the rest of the module keeps running; in Node the trap is an
  uncaught exception and ends the process.

So `src/lib.rs` installs a panic hook (a private start function: upstream's
start calls `console_error_panic_hook::set_once()`, which would replace any
hook, so ours calls it first, making upstream's call a no-op, and then wraps
it). The hook marks the module stopped and wakes every call waiting on the
checked encryptions' gate; from then on every export of this crate rejects
(or throws) `ModuleStoppedError` ("the crypto module stopped after a
panic: reload") at once, including a checked encryption that was queued
behind the one that trapped, and `hybridModuleHealthy()` returns `false`.
The gate is not a `futures` mutex for this reason: its holder never
releases it after a trap, and the hook must reach its waiters. **What it
cannot detect:** a trap that does not go through Rust's panic machinery: a
trap in wasm-bindgen's glue (a non-string handed to an upstream export
that takes a string reads out of bounds before any Rust runs; this crate's
own functions refuse such arguments, above, but upstream's do not), a
stack overflow, an allocation failure (which aborts without the hook), or
a trap in the C code compiled into the module. After any of these
`hybridModuleHealthy()` still says `true`. Nor can it settle a pending
promise of upstream's whose future trapped. So any `RuntimeError` thrown or
rejected by any export means the same as the flag being `false`; a driver
should time calls out and then read `hybridModuleHealthy()`; in Node a trap
inside a future ends the process regardless.

**Reload is required after a stop.** Once `hybridModuleHealthy()` is
`false`, or any call throws or rejects with `ModuleStoppedError` or a
`RuntimeError`, the driver must stop calling *every* export of the module
(upstream's too), drop the instance, and create a new one from the store
(a new worker, or a reload of the page). This is a requirement, not
advice: a trap runs no destructor, so a lock, a `RefCell` borrow or a
wasm-bindgen borrow it interrupted stays held, and a write it interrupted
may be half done in memory; the instance's state can no longer be trusted,
while the store holds only what was committed. Our functions refuse at
once; upstream's are not guarded and may hang, throw, or act on that
state.

**Room settings.** Upstream's `setRoomSettings` accepts stock Megolm for a
new room and then refuses a later change to hybrid as a downgrade; and
`shareRoomKey` does not read stored settings, so a hybrid share in that
"stock" room succeeds (the first S3.7a README said nothing could be shared
there; that was wrong). `getRoomSettings` reports a hybrid room as
`MegolmV1AesSha2`. Hence the two calls above and these rules: set a room's
settings only with `hybridSetRoomEncryption`, read them only with
`hybridGetRoomEncryption`, never call upstream's `setRoomSettings` or
`getRoomSettings`, and build the `EncryptionSettings` for `shareRoomKey`
from what `hybridGetRoomEncryption` returns. **The client rule:** a room
whose `m.room.encryption` names any algorithm other than the hybrid room
algorithm is not supported by this build: do not store its settings, do not
send into it. The checked encryptions enforce the second half where stored
settings name another algorithm (`NotHybridError`).

**Room settings are written once.** `hybridSetRoomEncryption` stores a
room's settings the first time and refuses any later change (upstream's
`EncryptionDowngrade`), even a tighter one; the same settings again are
accepted. So when a room's `m.room.encryption` state changes, the driver
does not set them again: a change that keeps the hybrid algorithm and the
stored options is a no-op; a change of the options leaves the stored
settings in force (report it, do not re-set); and a change away from the
hybrid algorithm makes the room unsupported from then on: stop sending into
it, never re-set its settings, and show it as such. Nothing here moves a
room back.

**Reading a decrypted event.** S5 must read `trust` before it renders the
plaintext of any event, every time; there is no default. Its values:

| `trust` | Meaning | `shieldStrict` / `shieldLax` |
| --- | --- | --- |
| `"verified"` | The room key came from a device signed by its owner's identity, and that identity is verified | none / none |
| `"unverified-identity"` | The device is signed by its owner's identity, which has not been verified | red / none |
| `"identity-changed"` | The owner's identity was verified before and has changed since (a verification violation) | red / red |
| `"unsigned-device"` | The owner's identity has not signed the device | red / red |
| `"unknown-device"`, `"insecure-source"` | Upstream's states for a room key whose sending device is not known, or which was imported. Kept in the type so a newer pin cannot add a state silently, but not returned at this pin: both come only from a room key whose owner is unknown, which rejects first (`SenderMismatchError`, "the room key's sender is not known"; retry after the sender's devices are fetched), and imports are refused | red / red, red / grey |

A shield is `{ color: "red" | "grey" | "none", code, message }`
(`HybridShield`), upstream's `ShieldState` for strict and lax mode as they
are (from the pinned `matrix-sdk-common`); `code` and `message` are
`null` for none. A sender that does not
match its room key's owner is never one of these: it rejects
(`SenderMismatchError`). Two properties of upstream's at this pin that S5
must know:

- *Trust is fixed per room key, when the key is first used.* The tests
  observe it: after Bob verifies Alice, an event Bob had decrypted before
  still reads `"unverified-identity"`, and so does a new event under that
  same room key; only a room key first used after the verification reads
  `"verified"`. After Alice's identity changes, a key already used stays
  `"verified"`, and a key first used afterwards reads `"identity-changed"`.
  So the shields and `trust` are not retroactive, and do not update for
  events already shown: S5 must not redraw history from them, and should
  read the sender's current identity state (`hasVerificationViolation`,
  `isVerified`) beside them when the difference matters.
- *A shield does not update.* An event's result is computed when it is
  decrypted; S5 does not re-decrypt to refresh it, and a later change of
  the sender's identity is shown as an identity notice, not by changing
  old events.

**Replays.** At this pin the crypto crate has no replay protection for
Megolm room events: `event_id` and `origin_server_ts` are only recorded in
tracing, and the same ciphertext under another event id decrypts again
(the test shows it). (Olm to-device messages do have replay detection, and
the hybrid prekey store keeps replay records for first messages; neither
covers room events.) So `decryptRoomEventChecked` returns `sessionId`,
`messageIndex` and `senderCurve25519Key`, and the driver keeps, per room,
a map from (`sessionId`, `messageIndex`) to the event id that first
carried it, persisted with the store: a second event id for the same pair
is a replay, to be shown as undecryptable and reported, never rendered.
The same event id again (a re-sync) is not.

**Logging.** Our functions do not install the machine's `tracing`
dispatch, as upstream's own exports do through the machine's private
subscriber field, which our crate cannot reach without an upstream line;
so the crypto crate's log lines from inside our calls go to the global
dispatch only (none is installed by default). No behaviour depends on it.

**Must not be exposed to an application**, though the raw module still
exports them (the TypeScript facade of S3.7d is the API, not the module;
an architecture test there can forbid importing the module elsewhere):

- upstream's raw `encryptRoomEvent` and `encryptStateEvent` (they trap) and
  `decryptRoomEvent` (no hybrid indication): use the checked calls;
- `setRoomSettings` and `getRoomSettings` (above), and
  `EncryptionSettings` with an algorithm the caller chose;
- `InboundGroupSession` construction: the class has a private constructor
  and no factory (the export check asserts it), so `from_room_key_content`,
  `new` and `from_export` stay unreachable through it;
- **`Migration`**: `Migration.migrateMegolmSessions` with a
  `PickledInboundGroupSession` *does* store an inbound group session from
  outside (a reviewer's probe stored one: `roomKeyCounts` went to 1). It is
  upstream's libolm migration, inherited, and inert here: the key is
  recorded as Megolm v1, so the hybrid-only core refuses to decrypt with it
  and `decryptRoomEventChecked` rejects anything under it. The export check
  lists `Migration` and `PickledInboundGroupSession` as inherited key
  paths; the driver must expose neither (nor `migrateOlmSessions`, whose
  `expect` can trap, nor `migrateBaseData`);
- the room key import and export calls, key backup, secrets bundles,
  dehydrated devices, history bundles (`buildRoomKeyBundle`,
  `receiveRoomKeyBundle`) and QR login (all refused or empty with the
  feature, but not to be offered);
- `hybridRetireAfterRestore` except as above (it is destructive), and
  never with `{ force: true }` except after a known restore.

### Upstream exports audited for a trap with a hybrid-only core

Every exported call was checked against the panics reachable from it (the
binding's `expect`, `unwrap`, `unreachable!` and `panic!`, and the crypto
crate's on the paths they reach) with default settings, the refused
facilities and stock algorithm values, and then by a reviewer's probes with
hostile arguments:

| Export | Can trap? | What was done |
| --- | --- | --- |
| `encryptRoomEvent`, `encryptStateEvent` | **Yes**: no outbound session (no share, or a failed one), an expired one, or content that is JSON but not an object | `encryptRoomEventChecked`, `encryptStateEventChecked`; the raw no-session trap is run in a child process (Node exits) and in Chrome (the promise never settles, the module is marked stopped) |
| `getUserDevices(user, timeout)`, `getDevice(user, device, timeout)` with a timeout of `-1`, `NaN` or `Infinity` | **Yes**, synchronously (`Duration::from_secs_f64`, binding `machine.rs`); the machine stays borrowed | Not wrapped: an ordinary caller bug, for the driver (S3.7d) to prevent by passing only finite non-negative timeouts (or none). Used as the deliberate trap in the `stopped` test |
| Any upstream export with a non-string where the binding takes a string (`&str`) | **Yes**: wasm-bindgen's glue reads out of bounds and traps, before any Rust runs, so the panic hook does not see it and `hybridModuleHealthy()` stays `true` | Not wrapped (upstream's signatures): the driver's types prevent it, and a `RuntimeError` from any export means reload. Our own functions take `JsValue` and refuse with a `TypeError` |
| `encryptExportedRoomKeys` with a huge `rounds` | No trap: the key derivation runs that many rounds (CPU) | The driver does not offer key export |
| `EncryptionSettings`, `RoomSettings`, `getRoomSettings` with any `EncryptionAlgorithm` | No: wasm patch 0006 maps all three values both ways | Tested |
| `shareRoomKey` with `Unknown` or `OlmV1Curve25519AesSha2` | No: rejects | Tested |
| `setRoomSettings` | No: Olm rejects (`InvalidSettings`); any change of a set room rejects; stock Megolm for a new room is accepted (see "Room settings") | Tested; `hybridSetRoomEncryption` instead |
| `exportRoomKeys` with a throwing predicate | No with the feature: nothing is exported, so the predicate (which upstream `expect`s) is never called | Tested with a predicate that throws |
| `importExportedRoomKeys`, `importRoomKeys`, `importBackedUpRoomKeys` with a throwing listener | No with the feature: nothing is imported, so the listener is never called | Tested |
| Backup (`enableBackupV1`, `backupRoomKeys`, `saveBackupDecryptionKey`, ...), `exportSecretsBundle`, `importSecretsBundle`, `dehydratedDevices()` | No: disabled, empty or rejected | Tested |
| `receiveSyncChanges` with classical Olm, `decryptRoomEvent` and `getRoomEventEncryptionInfo` on a stock-labelled event | No: undecryptable, rejected | Tested |
| The crypto crate's `unreachable!`s for an unsupported algorithm (an outbound session's content, its withheld notice, `own_encryption_info`) | No: outbound sessions are made only for the hybrid room algorithm, which `own_encryption_info` maps to Megolm v1 first | Read |
| `From<DecryptToDeviceError> for OlmError` (panics on a held message) | No: only upstream's tests convert; the sync path matches every variant | Read |
| `register*Callback` with a callback that does not return a Promise; a throwing predicate or listener where one is called | **Yes, with or without the feature**: upstream `panic!`s ("not a promise") or `expect`s | Not wrapped: a caller contract (the types say so), for the driver (S3.7d) to keep; with the feature the predicate and listeners above are never called |
| `Migration.migrateOlmSessions` (`expect("The account is invalid")`) | Upstream's, with or without the feature | Not to be exposed (list above) |

Any trap, wherever it happens, is then visible as `hybridModuleHealthy()`
returning `false` (within the limits in "A panic").

### Building it

`wasm-binding/build.sh` (release by default; `--dev` for a debug build
without wasm-opt; `--out DIR`) writes an npm-shaped package to
`target/binding-pkg/<profile>/`, which is ignored: a checked-in build is
S3.7f's. It runs:

1. `wasm-pack build --mode no-install --no-pack --no-opt --target bundler
   --out-name matrix_sdk_crypto_wasm --weak-refs`: upstream's
   `scripts/build.sh` line, plus `--out-name`, so the generated files keep
   upstream's names and upstream's loaders (`index.mjs`, `index.cjs`,
   `index-wasm-esm.mjs`, `node.mjs`, `node.cjs`, `index.d.ts`) load them
   unchanged; they are copied byte for byte from the pinned clone, with its
   `LICENSE`. **The wasm-bindgen CLI** is not the one wasm-pack would
   download (which nothing checks): `build.sh` installs the version the
   crate's `Cargo.lock` resolves (0.2.130) with `cargo install --locked
   wasm-bindgen-cli` into `target/tools/` (crates.io's checksums and the
   CLI's own lockfile pin it; about two minutes, once), puts it first on
   `PATH`, and `--mode no-install` makes wasm-pack use it or fail.
2. For release, wasm-opt once, as upstream's metadata and build script do:
   `-Oz -g` into `.debug.wasm`, then `--strip-debug` (with a symbol map)
   into the shipped module. The feature flags are explicit. It must be
   binaryen version 133 exactly, on a laptop as in CI (`build.sh` refuses
   another, with where to get it).
3. The CommonJS copy of the glue with Babel's CommonJS transform (from
   `wasm-binding/package-lock.json`, installed with `npm ci` on every
   build, which checks each package's integrity hash; upstream's
   `babel.config.cjs` also applies preset-env for the running Node, which
   this build leaves out).
4. A `package.json` with upstream's entry points under this package's name,
   and `BUILD-INFO`: the pins, the series hashes, a hash of the binding's
   own inputs (`Cargo.toml`, `Cargo.lock`, `src/`, `build.sh`,
   `package.json`, `package-lock.json`, `package-json.mjs`, `NOTICE`), the
   toolchain, wasm-pack, the wasm-bindgen CLI and where it came from,
   wasm-opt (version and path), Babel, Node, the C compiler cc-rs uses for
   ring's wasm32 C (`$CC_wasm32_unknown_unknown` or `clang`, resolved, with
   its version), the archiver (path and version), and the sha256 of each
   file.

Paths are remapped (`--remap-path-prefix`) so the module names no build
machine; a checkout or `CARGO_HOME` path with a space cannot be carried in
`RUSTFLAGS`, so `build.sh` refuses one. **The archiver:** ring builds C for
wasm32 and archives it with whatever `ar` cc-rs finds; anaconda's on
`PATH` writes archives rust-lld rejects ("LLVM error: section too large").
`build.sh` therefore sets `AR_wasm32_unknown_unknown` to a known LLVM
archiver: one already given, the toolchain's own `llvm-ar` (from rustup's
`llvm-tools` component, now in `rust-toolchain.toml`, so rustup installs
it), `llvm-ar` or `llvm-ar-<N>` on `PATH`, or Homebrew's. **Needs:**
apply.sh's clones, rustup, wasm-pack 0.14, binaryen's `wasm-opt` version 133
(release), Node 22 and npm, clang with the wasm32 target, and crates.io for
the first `cargo install`. On a GitHub ubuntu runner clang is there; the
workflow installs wasm-pack, binaryen `version_133` (checked against its
sha256) and Node 22.

`build.sh --upstream DIR` builds upstream's binding from the pinned clone
with the feature off, in the same profile (without wasm-opt), for the export
check.

### The export check

`wasm-binding/export-check.mjs` compares the two builds at four levels, and
ours must be upstream's exactly plus exactly the listed additions:

- the TypeScript declarations: each export's name *and kind* (function,
  class, enum, interface, type; the allow-list is by kind), and the member
  list of every class, enum and interface, line by line (so a member added
  to an existing class fails even when it adds no module export: a
  reviewer's `inner(): unknown;` added to `OlmMachine` now fails); and
  this crate's own declarations each exactly as pinned in the script
  (`PINNED`: every function's signature, every interface's member lines,
  the `HybridSenderTrust` union), so a changed parameter or an added
  member (a reviewer's `secret: string` in `HybridPrekeyHealth`) fails
  until the list is changed deliberately;
- the JavaScript glue's exports (the ES module), and the CommonJS copy's,
  which must be the same names (loaded with `require`: the glue only defines
  things until a module is handed to it);
- the WebAssembly export section.

Only wasm-bindgen's own plumbing is left out: `__wbg_*` (the glue's shims
for what the module imports, `__wbg_set_wasm`, and the
`__wbg_<class>_free` destructors) and `__wbindgen_*` (allocator, externref
table, exception store, start). They are generated for whatever API is
plumbed, are not an API a caller is meant to reach, and every class,
function or member they could serve is a declared export compared above;
several carry hashes of the crate graph. Everything else is compared, with
crate hashes in names replaced: the externref helpers and abort handlers
exactly, and the closure trampolines (`wasm_bindgen_<hash>___convert__closures_*`,
one per closure signature handed to JavaScript) as a class of their own:
ours may have none that upstream's build lacks, and one of upstream's may be
missing (listed in the output). At this revision one is: nothing is
compiled out, but upstream's wasm-bindgen output generates two
trampolines for the `FnMut()` closure cast (numbered by their shim, 1694
and 3187), and ours generates one. The rule is still sound: the glue calls
only trampolines that exist in its own module (the glue and the module are
generated together and checked as one), so a missing one is unreachable,
while an extra one would be a new path from JavaScript into the module. The two builds must be of the same profile, as dead-code
elimination differs (the first version compared a debug reference with the
release build and hid the difference by not comparing trampolines at all):
`build.sh --upstream` now builds upstream's binding in the profile ours is.
The private start function that installs the panic hook
(`install_panic_hook`) is a module export only (not in the glue) and is
listed as such.

It also asserts that the `InboundGroupSession` class has a private
constructor and no static factory, that no WebAssembly export constructs
one, that `Migration` and `PickledInboundGroupSession` (the inherited key
paths above) are still upstream's, and that none of the handshake crate's
own exports (`Pq*` classes, its four name functions, which are snake case
there, `algorithm`, `kem_key_algorithm`, `room_algorithm`,
`derivation_label`, and its `kat_*` hooks, compiled only with its `wasm`
feature) is there, in either case. At this revision, release against
release: 128 upstream declarations and 145 ours (the ten functions, six
interfaces and one type above, each as pinned), with the 920 member
lines of upstream's 122 classes, enums and interfaces the same; 125 and 135 JavaScript glue exports, 391 in
both of ours (ES and CommonJS, with plumbing); 442 and 453 WebAssembly
exports outside the plumbing and the trampolines (the ten functions and
`install_panic_hook`); 6 and 5 closure trampolines. Swap the two
directories, or add a member to a class, and it fails.

### The tests (S3.7b)

`wasm-binding/tests/binding.test.mjs`, `node --test`, 28 tests on the
release build, two machines in memory against `tests/harness.mjs` (a
homeserver in memory: key upload, query and claim, to-device delivery, the
signature and signing-key uploads, a sync's to-device events, key counts
and unused fallback types; plain ES module, also used in the browser):

- the algorithm's name and binding value; the first upload (both one-time
  and fallback kinds, the device's two algorithms) and the health object's
  shape;
- the whole flow (cross-signing and each device signed by its owner, each
  identity known and not needing approval, `getMissingSessions` until
  nothing in two rounds, the share's one `x.olm-mlkem768.v3` to-device
  message with `x.kem`, the checked encryption, the checked decryption with
  the sender's device, and the reply on the session the first message
  opened, with no claim);
- `decryptRoomEventChecked`: the plaintext, the algorithm, `trust`, both
  shields, the session id, message index and sender key together; garbage
  ciphertext and an unknown room key rejected with
  `MegolmDecryptionError`; a stock label rejected with `NotHybridError`
  before decrypting; malformed input a `TypeError`; a spoofed `sender`
  (another user, and the reader's own id) rejected with
  `SenderMismatchError` under every trust requirement;
- trust: unverified, then verified (the event decrypted before Bob
  verified Alice, and a new event under that key, staying unverified; a new
  key verified, shields none), then identity changed after Alice resets
  her cross-signing (a key already used staying verified; one first used
  afterwards `"identity-changed"`, red and red); and an unsigned device,
  which cannot get a room key to Bob at all (its share and its checked
  encryption refused, nothing delivered), so `"unsigned-device"` is not
  produced in this build;
- a replay: the same ciphertext under a second event id decrypts again,
  with the same session id and message index (the driver's map, above,
  is what catches it), and the next message has the next index;
- every one of our functions given `{}`, `5`, `undefined`, `null`, a
  Symbol, a BigInt and `true` in each string position rejecting with a
  `TypeError`; non-object options a `TypeError`; an oversized room id,
  state key, content and event refused; a bad machine an ordinary error,
  not a `RuntimeError`; and the module healthy and working afterwards;
- the checked calls with no share (and an invalid room id); a share whose
  requests were not sent; stock and Olm shares refused and the checked calls
  rejecting after them (open item 42); a share refused before our identity
  is set up (`CrossSigningNotSetup`), the same;
- room settings through upstream's calls (Olm refused, a hybrid room read
  back as `MegolmV1AesSha2` by upstream and by name by ours, stock accepted
  for a new room and then not changeable to hybrid, a hybrid share there
  succeeding but the checked calls refusing with `NotHybridError`); and
  `hybridSetRoomEncryption` and `hybridGetRoomEncryption` (written and read
  back, the same settings again accepted, any change refused, defaults,
  malformed options writing nothing, and the room working);
- in child processes (`tests/trap-child.mjs`): every non-object content
  (`[]`, `null`, `5`, `true`, a string, not JSON, empty) refused by both
  checked calls with a `TypeError`, and checked encryptions after them
  working; a deliberate synchronous upstream trap (`getUserDevices` with a
  `NaN` timeout) after which `hybridModuleHealthy()` is `false`, every
  addition fails with `ModuleStoppedError`, the trapped machine cannot even
  be closed and the other machine still answers; and the raw
  `encryptRoomEvent` with no room key, which ends the Node process with the
  panic's message;
- three concurrent checked encryptions at a two-message limit (two succeed,
  the third rejects; then a new share works); an invalidated room key; the
  export (empty, its throwing predicate never called); imports (nothing,
  listeners never called); backup; secrets bundles both ways; dehydrated
  devices; a well-formed classical Olm pre-key message coming out
  undecryptable, with the hybrid session working afterwards; and the
  retirement refused while keys wait (even forced), refused as not needed
  (`RetirementNotNeededError`) with no options, `{}` and
  `{ force: false }`, `{ force: "yes" }` a `TypeError`, then forced, a new
  reusable prekey uploaded, health following.

Each test in the runner's own process then checks the module still answers.

`wasm-binding/tests/browser.mjs` runs `tests/browser.html` in headless
Chrome over the DevTools protocol (Node's own WebSocket, no dependencies),
each page a new module instance, 41 checks:

- the flow (`browser-flow.mjs`): two machines on IndexedDB stores with
  store passphrases do the flow once (both ways, the checked decryption's
  indication, health clean); the page is reloaded; both are opened again
  from their stores with the same identities and health, Bob still decrypts
  the message from before, Alice's stored room key still encrypts, Bob
  answers on his stored session with no claim, and the store does not open
  with a wrong passphrase (15 checks);
- `content` (`browser-cases.mjs`): each non-object content refused with a
  `TypeError`, then a checked encryption resolving and decrypting (before
  this round, the first such content trapped with the module's lock held
  and every later checked encryption stayed pending forever); and `{}`,
  `5`, `undefined`, `null` and a Symbol in each string position of seven
  calls refused with a `TypeError`, the module still healthy;
- `stranded`: the clock jumps two hours between the check and upstream's
  assert (the residual above): the trapped encryption stays pending, the
  module is marked stopped, the checked encryption queued behind it is woken
  and rejects with `ModuleStoppedError`, and so does a later one;
- `future-trap`: the raw `encryptRoomEvent` with no room key never settles,
  the module is marked stopped, the checked calls reject at once, and
  another machine still answers;
- `store-failure`: an IndexedDB `put` fails once during a checked
  encryption: it rejects, the session is refused afterwards ("share
  again"), sharing again makes a new room key (one request), and the next
  encryption uses it and decrypts.

A page's console (the expected panics log at length) is printed only when
that page fails. In CI only, if Chrome does not start sandboxed, it is
started again with `--no-sandbox`.

### Sizes

The release module (`wasm-opt -Oz -g`, then `--strip-debug`, wasm-opt
version 133, rustc 1.99.1), measured by `verify.sh`:

| Module | Raw | gzip -9 | brotli 11 |
| --- | --- | --- | --- |
| upstream 19.2.0 from npm (the design's measurement) | 4,927,423 | 1,798,524 | 1,320,483 |
| `hybrid-crypto-wasm`, release, stripped | 5,371,170 | 2,000,610 | 1,450,379 |

The figures move by about ±1.6 KB with the checkout's absolute path (see
S3.7f's entry criteria) and with the host C compiler; these are from a
macOS checkout with Apple clang 21.

### The release build (S3.7f)

The one build of the binding that is checked in,
`packages/chat-crypto/release/` (its README, "The release"), is made only
in a pinned container, never on a laptop's own toolchain:

```bash
packages/matrix-crypto/wasm-binding/build-release.sh                 # regenerate packages/chat-crypto/release/ (a clean build)
packages/matrix-crypto/wasm-binding/build-release.sh --out DIR       # a clean build written elsewhere (CI's rebuild)
packages/matrix-crypto/wasm-binding/build-release.sh --warm --out DIR  # reuse the volume (faster); never committed
```

**Only a clean build's output may be committed.** A clean build (the
default; `--clean` says it explicitly) empties the whole volume first:
cargo's target folder, `CARGO_HOME` (so every crate is downloaded again
and checked against its lockfile checksum, and no crate source unpacked
by an earlier build or config file left in it is reused) and the npm
cache. Its manifest records `"build": { "clean": true }`, and
`release-manifest.mjs check` (in `verify.sh` and CI) refuses a release
whose manifest does not. A `--warm` build reuses the volume and may only
write to `--out`. Every build refuses to start if a cargo config file
(`config` or `config.toml`) exists in `CARGO_HOME` or in a `.cargo`
folder in the folder cargo runs in (`wasm-binding/`) or any folder above
it: the script writes none, and the manifest would not record one.

**The container** (`wasm-binding/Dockerfile`, `linux/amd64`, the CI
runners' platform; under emulation on an Apple-silicon Mac). Every input
is pinned:

| Input | Pin |
| --- | --- |
| Base image | `rust:1.99.1-slim-trixie` by its linux/amd64 manifest digest `sha256:e97df055…f698`: Debian trixie, rustup 1.29.3, Rust 1.99.1 (`rust-toolchain.toml`'s) |
| Rust components | `rustfmt`, `clippy`, `llvm-tools`, `rust-src` (the standard library's sources, for the notice) and the `wasm32-unknown-unknown` target for 1.99.1. rustup fetches them over HTTPS and checks each against the sha256 in the 1.99.1 channel manifest, which it also fetches over HTTPS: no hash of them is pinned in this repository |
| Debian packages | `snapshot.debian.org` at `20261201T000000Z`, suite `trixie main` only (no security suite: the image builds and serves nothing), signatures checked with the image's keyring, exact versions: `clang` 1:19.0-63 and `clang-19` 1:19.1.7-3+b1 (ring's wasm32 C), `git`, `perl` (shasum), `curl`, `xz-utils`, `ca-certificates` |
| Node | 22.24.0, the nodejs.org archive by sha256 |
| binaryen | `version_133`, the release archive by sha256 (the same as `matrix-crypto.yml`'s) |
| wasm-pack | 0.14.0, the release archive by sha256 (the project publishes none; this one is the archive as first fetched) |
| wasm-bindgen CLI | 0.2.130 (the version `wasm-binding/Cargo.lock` resolves), `cargo install --locked` in the image, as `build.sh` would install it |

**The script** streams the files git sees under `packages/matrix-crypto`,
`packages/pqolm` and `packages/chat-crypto` (and the repository's
`LICENSE`) into a new container at `/build/src`, and reads the release
back as a tar: nothing is bind-mounted, and nothing is built on the host.
Inside, it runs `apply.sh` (clones the two pinned commits from GitHub and
applies the series), `wasm-binding/build.sh --release` unchanged, `npm ci`
and `npm run build` in `packages/chat-crypto`, then copies the binding
package's `files` (as `npm pack --dry-run` lists them: no `*.debug.wasm`,
no `*.symbols`), the emit without `testing/`, writes
`THIRD-PARTY-NOTICES.txt` (`wasm-binding/third-party-notices.mjs`) and
`release-manifest.json` (`wasm-binding/release-manifest.mjs`). The network
is used for the two upstream clones (pinned commits), crates.io (every
build `--locked` against the committed `Cargo.lock` files, whose checksums
cargo verifies) and npm (`npm ci` against the committed
`package-lock.json` files, whose integrity hashes npm verifies); and
wasm-pack 0.14.0 asks crates.io's API whether a newer wasm-pack exists
(`https://crates.io/api/v1/crates/wasm-pack`, on every run in a fresh
container) and prints an upgrade notice if so. It has no setting to turn
that off (its README and its binary name none; its only environment
variable is `WASM_PACK_CACHE`), and the answer changes nothing in the
build. Nothing else is contacted. Cargo's output and download cache live
in one named Docker volume (named in `build-release.sh`;
`RELEASE_CARGO_VOLUME` overrides it), emptied by a clean build, never in a
checkout. The script refuses under 60 GB free (AGENTS.md, "Build Output
and Disk"); CI sets `RELEASE_MIN_FREE_GB=0`.

**Determinism.** The source path (`/build/src`), `CARGO_HOME`
(`/cache/cargo-home`), the target folder (`/cache/target`), the C compiler
and every tool are fixed by the image, so cargo's path hashes and the
`producers` section are the same in every build; `build.sh` remaps the
source and `CARGO_HOME` paths (`--remap-path-prefix`) and sets
`SOURCE_DATE_EPOCH=0`; the container also sets `TZ=UTC`, `LC_ALL=C.UTF-8`
and `CARGO_INCREMENTAL=0`.

Measured on 2026-12-12, on an Apple-silicon Mac under amd64 emulation: two
builds from cold (`--clean`, each in a fresh container, all 284 crates
compiled) gave byte-identical files, all 48 of them (the module is
5,378,121 bytes); their manifests differed only where their inputs did (a
build script edited between the two). The module names no build machine:
its paths read `/src/...` and `/cargo/...`. The JavaScript emit is the
same bytes as a macOS host's `npm run build`. Not yet known: whether a
native x86_64 runner gives the same bytes as the emulated container (CI's
first run says; `docs/ci.md`). Wall time from cold: 7 to 17 minutes here
(the module's compile 6 to 16 of them, depending on the machine's other
load); about 5 minutes with the volume warm.

**The manifest's inputs** are recomputed without a build by
`release-manifest.mjs check` (from `packages/chat-crypto/verify.sh` and
CI): the base image digest (read from the Dockerfile's `FROM`) and the
Dockerfile's sha256; the upstream URLs, commits and series hashes
(`lib.sh`'s `series_hash`, the same bytes); tree hashes of exactly what the
build reads (here: `UPSTREAM`, `rust-toolchain.toml`, `lib.sh`,
`apply.sh`, `patches/`, `locks/`, the glue crate's `Cargo.toml` and
`src/`, and in `wasm-binding/` the crate, `build.sh`, the npm files,
`NOTICE`, the Dockerfile and the three release scripts;
`packages/pqolm`'s `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` and
`src/`; `packages/chat-crypto`'s `package.json`, lockfile, tsconfigs and
`src/`; the repository's `LICENSE`); and each lockfile's sha256. A README
or test edit does not make the release stale.

**The third-party notice** is generated from Cargo's own output (no
licence tool added): `cargo tree -e normal,no-proc-macro --target
wasm32-unknown-unknown` for the crates linked into the module (feature
resolver 2, as the build resolves them), `cargo tree -e normal,build` for
those used only to build it, and `cargo metadata` for each crate's
declared licence and folder, whose licence files (`LICENSE*`, `COPYING*`,
`NOTICE*`, `COPYRIGHT*`, `UNLICENSE*`) it reproduces, each distinct text
once; an upstream path crate takes its repository's `LICENSE`; the
first-party crates (`hybrid-crypto-wasm`, `pqolm`, `hybrid-olm-glue`) take
this repository's (AGPL-3.0-only), printed last.

The Rust standard library is not in the Cargo graph. The notice lists the
toolchain's prebuilt crates for the target in a section of its own. These are the rlibs in the
sysroot's `lib/rustlib/wasm32-unknown-unknown/lib/` that `std` depends on,
according to `library/Cargo.lock` in the same toolchain's `rust-src`
component, which the container keeps at `/opt/rust-src`, out of rustc's
sight. If rustc can see it, rustc maps the library's paths in the module to it,
and the module's bytes change. Each crate's licence comes from its
`Cargo.toml` there. Its texts are its own files (`library/vendor/` for the
crates.io crates the toolchain vendors) or, for in-tree crates that ship
none, the toolchain's `share/doc/rust/licenses/`. The notice adds the Rust
project's `COPYRIGHT-library.html` notice for the in-tree files, as plain
text. The list is the most that is linked: link-time optimisation drops what
the module does not call.

The notice lists 211 crates linked into the module, 21 standard-library
crates and 73 crates used only at build time. Its gaps section names, for counsel (D-LICENCE): 31 crates
that ship no licence file (16 linked: `ruma` and four `ruma-*`, `eyeball`,
`eyeball-im`, `readlock`, `readlock-tokio`, `matrix-pickle`,
`matrix_indexed_db_futures`, `gloo-timers`, `gloo-utils`, `cms`,
`decancer`, `wasm_evt_listener`), so no text is reproduced for them; the
copyleft MPL-2.0 crates (`as_variant`, `eyeball`, `eyeball-im`,
`readlock`, `readlock-tokio`, and `imbl` and `imbl-sized-chunks` as the
deprecated `MPL-2.0+`); and eight crates (five linked) with the old
`MIT/Apache-2.0` syntax, plus the standard library's `dlmalloc` and
`rustc-demangle`. No GPL or LGPL crate is linked; AGPL-3.0-only appears only on this
repository's three crates.

### What S3.7 still adds

- S3.7c: the compare-and-swap head in a slot of its own (open item 16),
  inside the stores, and the release IndexedDB timing probe;
- S3.7d: `packages/chat-crypto`, the TypeScript driver behind `CryptoPort`
  that enforces the caller rules (including those above: the checked calls
  only, one machine per store, finite device-lookup timeouts, string
  arguments, timeouts against `hybridModuleHealthy()`, a reload after any
  stop or `RuntimeError`, `trust` read before rendering, the per-room
  replay map, room settings written once, no forced retirement, no
  `Migration`) and
  is the only importer of this module;
- S3.7e: the cross-tab owner lock (Web Locks) and hand-over;
- S3.7f: the checked-in built package with its reproducibility check
  (done: "The release build" above), and the web app's copy step and
  Dockerfile (package F2).

**S3.7f's entry criteria** (found in review of S3.7a; what the release
build does about each is in "The release build" above):

- *Reproducibility.* The module is byte-reproducible only from the same
  absolute checkout path: cargo's hashes of path dependencies include the
  path, and `--remap-path-prefix` fixes strings, not symbol hashes. It also
  embeds the host C compiler in its `producers` section (Apple clang 21 on
  the macOS build; Ubuntu's clang 18 in CI, which also compiles ring's
  wasm32 C differently). So the checked-in artefact must be built only in
  CI or a pinned container, from a fixed path with a pinned clang, never on
  a laptop, with CI rebuilding the same bytes; stripping `producers` is to
  be considered.
- *Licences.* The linked graph includes MPL-2.0 (`eyeball`, `eyeball-im`,
  `imbl`, `imbl-sized-chunks`, `readlock`, `readlock-tokio`, `as_variant`),
  BSD-3-Clause (`curve25519-dalek`, `ed25519-dalek`, `x25519-dalek`,
  `subtle`), `ring` (Apache-2.0 AND ISC), Unicode-3.0 (`icu_*`, `zerovec`,
  `yoke`, `tinystr`) and BSL-1.0 (`xxhash-rust`); today's `NOTICE` names
  only the main components and points at a `Cargo.lock` that lists no
  licences and is not shipped, and the package declares `AGPL-3.0-only`
  while shipping only upstream's Apache `LICENSE`. S3.7f must generate the
  third-party notice from the resolved graph, ship the AGPL text, and state
  what a redistributor must include.

## The series

| Patch | Lines | What it does (feature on) |
| --- | --- | --- |
| sdk 0001 crypto: add the off-by-default x-hybrid-olm feature | 13 | Links `pqolm` as an optional dependency |
| sdk 0002 stores, crypto-ffi: forward the x-hybrid-olm feature | 7 | `matrix-sdk-indexeddb`, `matrix-sdk-sqlite`, `matrix-sdk-crypto-ffi` |
| sdk 0003 crypto: list only the hybrid algorithms in the device keys | 18 | The signed `algorithms` list is exactly `x.olm-mlkem768.v3` and `x.megolm.v1.aes-sha2.olm-mlkem768`. Four upstream session-manager tests that build a classical Olm session are ignored with the feature on |
| sdk 0004 crypto: to-device content for the hybrid Olm session algorithm | 34 | `ToDeviceEncryptedEventContent::XOlmMlkem768V3`, holding `pqolm::event::ToDeviceContent` (the crate's serde type: one Olm message plus `x.kem` on pre-key messages, with the crate's own checks); malformed content is an error. Decrypting it fails as an unsupported algorithm until S3.5 |
| sdk 0005 crypto: keep the hybrid session record with an Olm session | 63 | `Session::hybrid_record()` and `PickledSession::hybrid_record` (optional, serde-defaulted, skipped when absent); `Session::algorithm()` comes from the record; a record that does not match its session refuses to load; sending on a session with a record is refused before the ratchet moves (until 0010) |
| sdk 0006 crypto: name room events under the hybrid room algorithm, fail closed | 48 | `RoomEventEncryptionScheme::XMegolmV1AesSha2OlmMlkem768` (Megolm v1 content under its own name). No group session is created for the hybrid room algorithm (as upstream) and room settings refuse it; its events never decrypt, their key is reported unavailable and is never requested |
| sdk 0007 crypto: hybrid prekeys: upload, counts and rotation through the prekey store | 382 | `Account` owns a `pqolm::PrekeyStore`, pickled inside `PickledAccount` (`hybrid_prekeys`, optional). New accounts make 50 ML-KEM one-time prekeys and the first reusable pair, and an account loaded without a store gets the same; `keys_for_upload` adds the crate's signed objects (or uploads nothing if it cannot); `mark_keys_as_published` marks them; `update_key_counts` reads the `x.mlkem768` count (absent from a key upload response: 0) and the unused fallback kinds, and makes nothing of any kind while any key waits for upload; the fallback key is made and retired only with the last-resort prekey (upstream's timer is off and its test ignored). `hybrid_retire_after_restore` and `hybrid_prekey_health` on `Account` and `OlmMachine`; `StoreTransaction::commit` prepares the crate's write once per save. Nothing added panics |
| sdk 0008 crypto: refuse dehydrated devices with the hybrid set-up | 26 | `DehydratedDevices::create`, `rehydrate` and `DehydratedDevice::keys_for_upload` return `DehydrationError::HybridOlm` first; the FFI maps it to its store error. Upstream's four dehydration tests are ignored with the feature on |
| sdk 0009 crypto: keep the hybrid prekeys' account code in the series' glue crate | 285 (counter −197) | The account's prekey store, prepared write and upkeep state become one `hybrid_olm_glue::Prekeys` (in `glue/`, outside the upstream tree), which does the work 0007's delegating `impl Account` block did; `Account` keeps its public methods as one-line delegations. Adds the glue crate as a path dependency behind `x-hybrid-olm` |
| sdk 0010 crypto: send on hybrid sessions, with x.kem until a reply | 62 | `Session::encrypt` on a session with a record sends through `pqolm::event::encrypt` (replacing 0005's refusal); `decrypt` forgets `CT` once a reply is in; `OlmError::Hybrid`; `Device`'s session choice (`get_most_recent_session`, through `session_manager/hybrid.rs`'s `most_recent`) skips a session without a record for a device that lists the hybrid algorithm, and a hybrid session whose record cannot send (`pqolm::SessionRecord::can_send`) |
| sdk 0011 crypto: claim both keys of a hybrid device and create its session | 163 | The pairing is `hybrid_olm_glue::claims` (outside the tree); upstream keeps the call sites. `SessionManager::get_missing_sessions` counts a device as missing a session by 0010's rule, routes every device that lists the hybrid algorithm (including upstream's re-claim set) to the two claims with the usual back-off, and starts the pairs; the gossip machine's own claim leaves such devices out; `receive_keys_claim_response` hands both answers to the pairing; a pair that times out marks its device failed; `OlmMachine::outgoing_requests` adds the second claims; `DeviceData::supports_olm` is true for such a device; `Account::create_outbound_session` makes its session through `hybrid_olm_glue::create_outbound`; `SessionCreationError::Hybrid` |
| sdk 0012 crypto: hand each hybrid pair's second claim out once | 8 | `get_missing_sessions` returns a pending second claim (`hybrid_olm_glue::claims::Claims::next_request`) before anything else; `outgoing_requests` hands out the rest, once |
| sdk 0013 crypto, stores: accept hybrid first messages in one write per sync | 632 | The responder (`Account::decrypt_hybrid`, `hybrid_accept`), the hold for unknown devices and the in-order release after the commit (`OlmMachine::hybrid_held_events`, `hybrid_hold`, `hybrid_commit`), `Changes::account` and the generation check inside each store's transaction (memory, SQLite, IndexedDB), the reload after a write that did not land, `Account::deep_clone` as an in-memory copy, `Session::from_stored` and the save-time record check, `OlmError::HybridUnknownDevice`; classical messages skip hybrid sessions. Upstream's store integration test reloads the account after its first save (one line) |
| sdk 0014 crypto: test helpers set up hybrid sessions with the feature on | 110 | `build_session_for_pair`, `create_session`, `get_prepared_machine_test_helper` and `Account::create_session_for_test_helper` claim a hybrid pair and set up a hybrid session; `encrypt_plaintext` builds whichever content a session sends; two upstream tests take it |
| sdk 0015 crypto, stores: keep a first message's contents until its write committed | 600 | What a first message carries and the later events of its write ride in the account's pickle (`PickledAccount::hybrid_kept`) and are handled after the write, then forgotten (`OlmMachine::hybrid_release`); the hold bounded, asked once, retried on a stored device, changed on commit (`hybrid_start`, `hybrid_hold`, `hybrid_commit`); up to 3 passes, with a reload of a moved account; the lineage compare-and-swap in the three stores; the prekeys' mark (set and read where every machine is opened, `OlmMachine::from_builder`); sessions cached once stored. Moves the test helpers' prekey pairing and the session record check into the glue (`hybrid_olm_glue::testing`, `record_fits`) and trims 0013's and 0014's code: the counter goes from 1,320 to 1,358 |
| wasm 0001 build against the sibling patched matrix-rust-sdk checkout | 8 | `[patch]` to `../matrix-rust-sdk` |
| wasm 0002 forward the x-hybrid-olm feature | 3 | Off by default; on, the build is hybrid-only |
| wasm 0003 libolm migration: migrated sessions carry no hybrid record | 3 | Compiles against the new `PickledSession` field |
| wasm 0004 libolm migration: migrated accounts carry no hybrid prekeys | 3 | Compiles against the new `PickledAccount` field |
| sdk 0016 crypto: release a kept first message once, and bound what is kept and held | 220 (counter ±0) | A kept content is handled in a save of its own with a handled mark (`OlmMessageHash` under another sender name) and released once per process (`Held::to_release`, `attempted`, `unforgotten`); a failing one is given up as undecryptable; a refused forget no longer fails the sync. `Account::hybrid_accept` holds a first message while the kept events are full (`Prekeys::kept_full`; `OlmError::HybridUnknownDevice` becomes `HybridNotYet`); a sender's later events of a sync are kept after a kept one (`hybrid_keep`, the glue's `Pass`); the hold asks once per user; a store whose prekeys a build without the feature dropped gets new ones at the load (no restore state). Moves the restore, the pass state and the release bookkeeping into the glue and trims 0015's code: the counter stays at 1,358 |
| wasm 0005 libolm migration: migrated accounts keep nothing beside their prekeys | 2 | Compiles against `PickledAccount::hybrid_kept` |
| sdk 0017 crypto: refuse classical Olm in and out | 50 | `decrypt_to_device_event` refuses anything but the hybrid content first; `create_outbound_session` refuses a device without the hybrid algorithm; `Session::encrypt` refuses a session without a record; `supports_olm` is the hybrid algorithm only; the session choice never takes a classical session and the claim routing (`hybrid::take`) leaves no classical claim |
| sdk 0018 crypto: encrypt and decrypt hybrid rooms only | 124 | Outbound group sessions for the hybrid room algorithm only (the default `EncryptionSettings` and an accepted room setting); its events carry its name; inbound sessions from `m.room_key` record it as their algorithm; a room event decrypts only under the hybrid name with such a session (`decrypt_room_event`, `is_room_key_available`, `get_room_event_encryption_info`); withheld notices sent under the hybrid name and read as Megolm v1's (`hybrid_olm_glue::withheld_as_megolm_v1`); a room key is taken only from a hybrid Olm session; `own_encryption_info` describes a hybrid event as Megolm v1's |
| sdk 0019 crypto: refuse key backup, imports, exports, history and forwarded keys | 70 | `enable_backup_v1` and `save_decryption_key` keep nothing; the gossip machine drops a backup key (asked for or pushed) and every forwarded room key, asks for none (`request_key` refuses, and a request an older build stored unsent is not sent) and serves no key request, and the backup key is not asked for; the FFI's libolm migration keeps no backup key; `export_secret` gives no backup key; room key imports import nothing and exports are empty; `export_secrets_bundle` and `import_secrets_bundle` are refused; history bundles carry no key and none is taken |
| sdk 0020 crypto: send to and accept from trusted devices only | 140 | `hybrid::trusted` (SPEC section 1) gates the session choice (`get_most_recent_session`), the claim routing and session creation, and every hybrid message received (`decrypt_hybrid`: an untrusted sender's message is held, `OlmError::HybridNotYet`); the identity-based strategy is forced, the local blacklist still excludes, and a pin or verification violation stops a share (`VerifiedUserChangedIdentity`); `CryptoStoreWrapper::user_id` becomes crate-visible; the shared test helper `store_each_others_device_data` cross-signs two users' machines |
| wasm 0006 encryption settings: the hybrid room algorithm both ways | 13 | `EncryptionSettings`' algorithm maps to and from the hybrid room algorithm, so the default settings share a room key instead of reaching `unreachable!` |
| wasm 0007 libolm migration: keep no backup decryption key | 4 | The migrated backup key is dropped, as in the FFI |
| wasm 0008 build as an rlib too, with a hidden accessor to the inner machine | 10 | `crate-type` gains `rlib`; `OlmMachine::inner()`, `#[doc(hidden)]`, behind `x-hybrid-olm`, in a plain `impl` (not exported to JavaScript), so that `wasm-binding/` builds the module with this binding as a dependency (S3.7a) |

Lines are added plus removed inside upstream files. S3.6's four sdk patches
count 384 lines between them after its fix rounds (293 before), and wasm
0006 and 0007 17; the counter rose by 325 (227, then 92, then 6), because 0017 and
0020 rewrite lines of 0010, 0011 and 0016 (`session_manager/hybrid.rs`,
`supports_olm`). Every name comes from the
`pqolm` constants (`ALGORITHM`, `ROOM_ALGORITHM`, `KEM_CONTENT_FIELD`,
`KEM_CIPHERTEXT_LEN`); the crate's own `EventEncryptionAlgorithm` keeps no
new variant, because its names must be string literals, so the hybrid names
are matched as custom values.

### The two claims

A `/keys/claim` request names one algorithm per device, and a session needs
a Curve25519 key and an ML-KEM prekey of the same device, so there are two
requests. Both travel through the existing request API, so no binding and no
caller changes:

- The first claim is the request `get_missing_sessions` returns, with
  `signed_curve25519` for each hybrid device beside the classical devices.
- The second claim, `x.mlkem768` for the same devices, is queued and handed
  out by `outgoing_requests()` until it is answered or no pair waits for it.
  `mark_request_as_sent` already sends every key-claim answer to the session
  manager.

The pairing is `hybrid_olm_glue::claims` (`glue/src/claims.rs`), a state
machine with no upstream type in it, tested on its own with the clock passed
in; upstream keeps the call sites. Each device gets a pair recording the two
request ids it was claimed with.
An answer counts for a device only if its request id is one of that pair's,
and the first answer to each half stands (a repeat is logged and ignored).
When both halves are in, the two objects go together to
`create_outbound_session`; nothing is made from one half. Every device of a
hybrid claim, and every device with a pair, is taken out of the answer
before upstream's classical handling sees it, so a hybrid device's key is
never read as a classical claim, even when the answer is replayed after its
pair is gone (claim ids are remembered for twice `PAIR_TIMEOUT`, four
minutes). An answer that no claim asked for is handed on as upstream hands
one on, and a hybrid device in it gets a session only if it holds both of
the device's objects, which pass the same checks as answers to our claims.

Failures:

- A device left out of the first answer is marked failed by upstream's own
  handling, and its pair dropped; the second claim is withdrawn if no other
  pair waits for it.
- A device left out of the second answer is marked failed (unless its
  server is in the answer's `failures`, which upstream already backs off)
  and its pair dropped. The prekey the other answer spent on the homeserver
  is lost.
- A refusal by `pqolm` makes no session and marks the device failed.
- A new `get_missing_sessions` call supersedes every pair whose first claim
  was never answered, as upstream supersedes its own request (only one is
  in flight), so a lost first request wedges nothing. A pair that has its
  first answer keeps its device out of new claims until its second answer,
  for at most two minutes (`PAIR_TIMEOUT`); if it times out, the device is
  marked failed, so it is claimed again only at upstream's back-off.

Every place that builds a `/keys/claim` request, and why none asks for a
Curve25519 key alone for a device that lists the hybrid algorithm:

- `SessionManager::get_missing_sessions` (`session_manager/sessions.rs`):
  every such device the store knows, whether it was found missing a session
  or queued for a claim (upstream's `users_for_key_claim`, filled when a
  session looks wedged or a key or secret request cannot be served), is
  taken out of the request (`session_manager/hybrid.rs`'s `take`) and put
  back only if not backed off (failed device or server, or a pair waiting
  for its second answer), each one put back starting a pair. A wedged
  device is claimed even though it has a session, and the new session
  replaces the old one.
- `GossipMachine::outgoing_to_device_requests` (`gossiping/machine.rs`):
  upstream's own claim for the queued devices, rebuilt on every
  `outgoing_requests()` call and ignoring back-off. Such devices are taken
  out of it; `get_missing_sessions` claims them.
- `hybrid_olm_glue::claims::Claims::begin`: the second claim, `x.mlkem768`
  only, always paired with a first claim.
- A device the store does not know cannot be told apart, and gets
  upstream's claim; if it turns out to list the hybrid algorithm when the
  answer comes, `create_outbound_session` refuses one key alone
  (`Malformed("claimed keys")`) and marks it failed: no classical session is
  ever made for it.

Nothing else in `matrix-sdk-crypto`, the bindings or `matrix-sdk` builds a
claim (the wasm binding's two are in its tests); they send the requests the
crate hands out.

### Where `CT` lives

`pqolm::SessionRecord` holds `kem_ciphertext` on the initiator's side. It is
set by `create_outbound`, pickled with the session (an optional member of
the record's JSON; no store change), sent as `x.kem` with every pre-key
message, and dropped once the session has decrypted a reply: when that reply
is decrypted, and otherwise at the next send. A pre-key message to send
without it is refused before the ratchet moves (`MissingKem`).

### What lives outside the upstream tree

`glue/` is a crate of ours, `hybrid-olm-glue`, which the patched
`matrix-sdk-crypto` depends on by path behind `x-hybrid-olm` (it never
depends on `matrix-sdk-crypto`: no cycle). It holds everything that needs no
crate-private upstream type: the claim pairing (`claims`), the prekeys'
side of an account (`prekeys::Prekeys`: upload, counts, rotation,
retirement, the prepared write, health) and the session made from two
claimed objects (`create_outbound`). Its unit tests run from
`series-tests/` on that crate's lockfile (it has no dev-dependencies). What
stays inside upstream needs upstream's private types: the fields of
`Account`, `Session` and `SessionManager`, the store, the failure caches,
the session choice over `Session` values, and the request types the crate
hands out.

### The prekey store, and why no store changes

The account's prekey store (seeds, publication and rotation state, the
replay records of the last-resort prekeys inline, its generation and write
ids) is pickled as the optional `hybrid_prekeys` member of `PickledAccount`.
Every store serializes `PickledAccount` whole and writes it as one value:
the memory store as JSON, IndexedDB under `CORE/account` in one
`readwrite_durable` transaction, SQLite as named MessagePack under the
`account` key-value row in one immediate transaction. So the account and
its prekeys are always one store write, there is no new row, key or table,
and no migration. A pickle without the member (written by an upstream or
older build, or by a binding's libolm migration) gets its store when it is
loaded, as a new account does (`pqolm::maintenance::new_device`, through
`PrekeyStore::adopt`): 50 one-time prekeys and a new pair, waiting for the
next upload. The account's old Curve25519 fallback key, which upstream makes
wherever the homeserver supports fallback keys, is not erased: it becomes
the previous pair's, kept through the 14-day grace (or until the next
rotation) beside a stand-in last-resort prekey that is never published.
Retiring it at once instead, as after a restore, would lose the pre-key
messages queued for the device on it: a sync's key counts are processed
before its to-device events. `OlmMachine` saves such an account as it sets
up, before it can build an upload, so every later load (another process on
the same store included) finds the same keys. Two processes that load the
unsaved pickle at the same moment can still each make their own; the
second save's generation check refuses it (S3.5), so one set of keys wins.

**Replay records stay inline** (decided in S3.5, measured). A separate row
per entry would need a new key space in each store (no new table is allowed,
so rows in the SQLite `kv` table and IndexedDB `core` store), deletion
bookkeeping on three backends, and more upstream lines, to save work only
once records are large. Measured in a release build (`pqolm`, two
last-resort prekeys each holding the same number of entries, plus 50
one-time prekeys; pickle = `PrekeyStorePickle` to JSON, load = from JSON
with the digest check):

| Entries per record | Pickle bytes | Pickle | Load |
| --- | --- | --- | --- |
| 0 | 18,042 | 98 µs | 199 µs |
| 100 | 26,586 | 118 µs | 249 µs |
| 1,000 | 103,363 | 304 µs | 679 µs |
| 10,000 (full) | 871,404 | 2.3 ms | 5.0 ms |

Without the records the pickle stays at about 18 KB and 100 µs. A record
grows only with first messages under the last-resort prekey (when the
one-time supply is empty), and a full one forces a rotation; the previous
record is erased after 14 days. The worst case, both records full, adds
about 2 ms to each account write and 5 ms to each load. The store's write
of the larger value was not timed separately.

Every pickle of the account comes from the crate's `PreparedBatch`:
`StoreTransaction::commit` prepares one write per save
(`Account::hybrid_pending_write` gives its base generation and the
generation it stores), with the sync's accepted first messages folded in,
and once it committed the cache holds the account loaded from the same
pickles (`Account::hybrid_written`), so memory then equals the stored
state. `Account::deep_clone` is a copy in memory at the same generation, not
a write. Each backend compares, inside its transaction, the stored
generation with the write's: equal to the stored one plus one, or anything
when nothing is stored yet (a new account). A pickle without prekeys may
only be written over generation 0.

**Account saves outside the sync's transaction** (open item 15):
`OlmMachine` saving a new or rehydrated account and the bindings' libolm
migrations write a new account where nothing is stored, which the check
allows. Any other save of a stale cached account is refused by the check
(once), and the next access reloads the account from the store: a save
outside a transaction is compare-and-swap-safe, not single-writer.

**Lock and compare-and-swap.** `packages/pqolm/SPEC.md` section 9 runs the
responder's steps under a lock that excludes every other user of the store.
This series rests correctness on the compare-and-swap alone: two machines on
one store, with no lock, accept each first message exactly once (series
tests `two_machines_*`). Without a lock a machine whose write was refused
redoes its work; that costs liveness, not safety. Upstream's cross-process
lock is taken by `matrix-sdk` (`Encryption::spin_lock_store`) around sync
processing when an application turns it on; `matrix-sdk-crypto` and its two
bindings take none, so the series wires none. A Web Locks lock for the
browser binding is S3.7's. The departure is recorded in `packages/pqolm/SPEC.md`
section 16 ("The lock of section 9 in the SDK series").

**Counts the homeserver leaves out.** Homeservers omit an algorithm that
holds no keys, on every sync flavour. A missing `x.mlkem768` count is
therefore 0 whenever the counts give the Curve25519 count, on classic and
sliding sync (MSC4186) alike, and in a key upload response; only a report
with no counts at all leaves the supply untouched.

**Rotation and the clock.** The prekey store's rules run on
`update_key_counts`, so after every key upload response and every sync,
with the time from `MilliSecondsSinceUnixEpoch::now()`, the clock upstream
already uses for the fallback key's timestamp (`hybrid_receive_key_counts`
takes the time explicitly, for tests). The crate itself reads no clock.
**Nothing of any kind is made while any key waits for upload.** A
successful upload's response marks every key held as published, of every
kind (vodozemac marks the account's keys all at once, and the prekey store
does the same), so a key made while a request is in flight would be marked
published by that request's response without having been sent. So no
Curve25519 one-time key, ML-KEM one-time prekey or reusable pair is made
while any key of any kind is unpublished
(`pqolm::maintenance::waiting_for_upload`); the answer is taken once per
report, before either kind is made, so both kinds made for one report go
into the same request. This holds while one key upload is outstanding at a
time; two outstanding requests can still mark keys published unsent (open
item 17). Exact marking (the ids each request carried) was the
alternative; it would need vodozemac to mark Curve25519 keys by id, which it
cannot.

**A bound on the prekeys held.** The store holds at most 5,000 one-time
ML-KEM prekeys (`pqolm::MAX_ONE_TIME_PREKEYS`, as vodozemac bounds
Curve25519 one-time keys) and erases the oldest to make one more; a peer
naming an erased prekey is refused as unknown. A homeserver that reports a
count of zero on every sync, truthfully or not, makes the device generate
and upload 50 prekeys per sync and turn the oldest over, never hold more.
Its worst case for an honest device is availability only: up to 50 key
generations per sync, an upload of about 85 KB each time, and the account
pickle at its largest (see open item 16). A homeserver that reports the
fallback key handed out on every sync forces a rotation per sync once the
pair is uploaded; each rotation erases the pair before the previous one at
once, so a pre-key message in flight to it is refused (README of `pqolm`,
"Rotation"), and nothing is ever accepted that should not be.

The session record needs no store change: every store serializes
`PickledSession` whole as a named structure (JSON in the memory and IndexedDB
stores, named MessagePack in SQLite), so a stored session without the member
loads with no record, and a session without a record pickles exactly as
upstream does.

### The series' tests

The series' tests live in `series-tests/`, a crate of ours, not in upstream
files: tests inside upstream test modules count against the containment
limit and are the part of a rebase most likely to conflict. It tests
matrix-sdk-crypto through its public API and `testing` helpers, with the
feature off (4 tests: upstream's device algorithms; hybrid content and room
events are unknown; a relabelled room event does not decrypt) and on (112
tests, and the 3 ordered `offon` steps run on their own: the device algorithms, checked by the session set-up crate's own
device check; to-device content byte for byte against `pqolm::event`; the
session record through JSON, named MessagePack and the memory store, old
pickles, mismatches and a refused send leaving the ratchet unchanged (a
classical session's send refused the same way); room events encrypted under
the hybrid room algorithm and keeping their name, a stock-labelled one never
decrypting with the hybrid session, no group session for a stock room, and
a withheld notice under the hybrid name; the prekeys: the first upload's signed objects verified
by the crate against the device keys of the same upload and its JSON shape,
the 50/25 supply from sync counts, an omitted count, a failed upload
re-sending the same objects, an upload response without the hybrid count,
rotation after use (at the account and through a sync) and after 7 days with
the previous pair erased after 14, nothing made while a request carrying the
pair or one-time keys of either kind is in flight, retirement after a
restore and its health report, save and load through the memory store and a
second machine, JSON and named MessagePack, every pickle a prepared write,
a classical account's load and first sync after migration, and the same
upstream-format account loaded twice through a store getting the same
keys (through `upstream_format_store.rs`, a memory store that holds an
upstream-format account pickle, its delegation copied from upstream);
sliding sync's missing count; the health report's waiting count and held
rotation; and dehydration refused; and, in `initiator.rs`, 23 tests of the
initiator: a claim of each kind for a hybrid device and no claim of either
kind, no session and no send for a trusted classical-only one; the two answers paired in either order; the claims
waiting for a pending key query; a device left out of the first or the
second answer (either order), a failed server, invalid objects, repeated and
replayed answers, a new call superseding unanswered claims, an unanswered
first claim wedging nothing, and a device waiting for its second answer not
claimed again; sessions from the real claimed objects of a second machine's
upload in all four `LR`/`FB` combinations, each first message decrypted by
the `pqolm` responder (`create_inbound`, `prepare`, `commit`) on that
machine's stored account and prekeys; `x.kem` on repeated pre-key messages,
across a save and load, and gone after a reply; every initiator-side refusal
of `packages/pqolm/SPEC.md` section 10, each checked against `pqolm`'s own
error and then through the claims (no session, device failed); the session
choice, including a hybrid session that lost `CT` before any reply being
replaced; the first message after a restart carrying `x.kem`; and every route
to a claim, counted over many rounds of `get_missing_sessions` and
`outgoing_requests`: a session made to look wedged by a forged hybrid
normal message in every round costs one pair of the peer's keys and is replaced by
a new hybrid session, after which nothing more is claimed; a secret request
from our own hybrid device with no session gets one pair, a hybrid session,
and its secret sent on it; a device whose objects are refused every time is
claimed once and then only at its back-off; and answers no claim asked for
make no classical session; and calling `get_missing_sessions` until `None`
sends both claims of a pair before a room key share).

`responder.rs` (28 tests) runs two SDK machines through their syncs, on
real uploads and claims: a first message accepted in all four `LR`/`FB`
combinations, the session then working both ways; first messages of one
sync sharing one write (one generation step) and the events they carry, and
later messages on their sessions, released after it in arrival order; a
repeated first message refused in the same sync, in a later one and after a
restart, and refused by the stored prekeys alone where the session is gone
(all four combinations); one first message failing its tag in a sync of
three without spoiling the others' write, and accepted as sent later; every
other responder row of `packages/pqolm/SPEC.md` section 10 through the sync
(another recipient, the pre-key message's identity key not the device's, an
unknown `kid`, no `x.kem`, `CT` of the wrong length: undecryptable, nothing
sent back, nothing spent, no session); a sender the store does not know held
until its devices are queried and learned; a room key forwarded to our own
verified device asking for no room key and taking none forwarded, under
either room algorithm's name (open item 29); the store failing before and
after the write, every time and once, on the memory store and on SQLite
(`faulty_store.rs`, a wrapper around any store): no message is accepted twice,
nothing is released from a write that did not land, and the message is
accepted once the store works; two machines on one memory store and on one
SQLite store, with no lock, each accepting the same first messages: each is
accepted once; and each store refusing a write of a replaced generation.
S3.5's second round added (S3.6 replaced the forwarded room key and the
backup key, both refused now, with an application's event and the
self-signing key): an event and a secret, each in a first message, surviving a crash just after the sync's write, a crash after
their save and before they are forgotten, a crash before the write, another
writer between the two writes, and every forget refused, on the memory store
and on SQLite (`faulty_store.rs` now also crashes a save and interposes a
writer); a held first message asking for its sender's devices once and
waiting for a stored device; a held message retried by a pass whose write
was refused being retried again; a new session kept out of the cache until
its write landed (it fails without that change); two SQLite instances
racing (open item 32); and prekeys dropped by a build without the feature
replaced at the load, on SQLite: the stored account is rewritten as such a
build writes it (the same pickle without the hybrid members). S3.5's third
round added: a kept message released once by a process while every forget
is refused, every sync succeeding; one handled and saved before a crash
released again without the verification machine seeing it again; one whose
save always fails given up as undecryptable while the syncs go on
(`faulty_store.rs` now also refuses forgets and fails every save that marks
a kept message handled); a first message past the kept bound held, nothing
spent, and accepted by the next sync; a sender's events in arrival order;
and a user's devices asked for once while any of their messages is held.

`offon.rs` (3 tests, ignored in the ordinary runs) is the same sequence with
real builds: `verify.sh` runs one test of a feature-on build, one of a
feature-off build and one of a feature-on build again, in order, on one
SQLite store. The feature-off build syncs and uploads, which rewrites the
account without the prekeys; the last finds new prekeys made at the load
(50 one-time, a new reusable one, none of the old ones), no restore state,
and nothing more made at the next start. IndexedDB runs in a browser
(`idb-tests/`, open item 13), now also with a kept first message whose
forget is refused, and one that a second tab releases and forgets between
the first tab's write and its forget (with a custom event type: the
forwarded key and the secret are covered on the memory store and SQLite).

Every machine in these tests is cross-signed, and knows the others'
identities as a `/keys/query` answer shows them (`trust.rs`: `cross_sign`,
`learn`, `sign_own`), since a feature-on build sends nothing to a device
its owner does not sign. S3.6 added three modules, the tests in `trust.rs`,
and inverted `classical.rs`:

- `classical.rs` (3): a stock peer shut out at the SDK level. Its device,
  signed by its owner's identity (so trusted), gets no claim of either
  kind, no session, no to-device event for either strategy, and an
  `m.no_olm` notice under the hybrid name instead of a room key; a
  classical normal message for a stored classical session that would
  decrypt it, and a classical pre-key message to one of our Curve25519
  one-time keys, both come out undecryptable with the stored session
  untouched and no session made; a hybrid peer gets a claim of each kind
  only when its owner's identity signs it.
- `hybrid_room.rs` (5): two machines in a hybrid room, both ways, in all
  four `LR`/`FB` combinations, each inbound session recording the hybrid
  algorithm and encryption information for the hybrid event only; a
  stock-labelled copy of a hybrid event never decrypting, even with its
  key; a third device joining later getting the same session from where it
  stands (nothing from before), and a leave rotating it (the leaver reads
  nothing after); a device its owner does not sign getting no claim, an
  `m.unverified` notice under the hybrid name, read back as the withheld
  code of the undecryptable event, and no key, and its own room key held;
  a new device of a member, once trusted, getting the session from where
  it stands.
- `refusals.rs` (6): backup, the backup key never asked of our own
  devices nor taken when pushed (MSC4385), room key exports and imports (under both names), secrets
  bundles, and history bundles both ways.
- `trust.rs` (9, `trust::tests`): a pinned identity that changes blocks
  sends and receipt both ways (room keys and to-device) until
  `pin_current_master_key`, what it sent meanwhile held and then taken; a
  verified one that changes blocks until `withdraw_verification`; our own
  second device sends nothing to, and takes nothing from, the first until
  it has verified our identity, its messages held until then; an own
  device our identity does not sign gets no claim, no room key and no
  secret; a room key sent during an unacknowledged change taken once it is
  acknowledged, and later messages read; a new device's room key held
  until its owner signs it, and later messages read; a device trusted
  later getting the room key from where it stands; a claim answered after
  trust is lost making no session; a blacklisted device getting no room
  key, and the session rotated.

How `packages/pqolm/SPEC.md` section 12 maps to tests (each refusal is a
typed error or an unavailable outcome; none panics):

| Section 12 | Series test |
| --- | --- |
| No room key or other secret in, or from, a classical Olm session | `classical::test_a_classical_message_is_refused_before_any_session_is_looked_up`, `classical::test_a_stock_peer_gets_no_claim_no_session_and_no_room_key`, `initiator::test_a_classical_only_device_gets_no_claim_of_either_kind`, `session_record::test_a_refused_send_leaves_the_session_unchanged` |
| The same wherever a room key travels: the first sharing | `hybrid_room::test_two_machines_talk_in_a_hybrid_room_in_all_four_flag_combinations`, `hybrid_room::test_a_stock_labelled_event_never_decrypts_even_with_its_hybrid_room_key`, `room::hybrid::test_a_stock_labelled_event_does_not_decrypt_with_a_hybrid_session` |
| ... a re-request (neither sent nor served), and a forwarded key | `responder::test_no_room_key_is_requested_or_accepted_forwarded_between_own_devices`, `responder::test_a_room_key_request_left_unsent_by_an_older_build_is_not_sent` |
| ... and only from a hybrid Olm session | upstream-tree unit test `machine::tests::test_x_hybrid_olm_a_room_key_needs_a_hybrid_olm_session` (sdk 0018) |
| No server-side key backup | `refusals::test_a_backup_is_never_enabled_and_its_key_never_kept`, `refusals::test_the_backup_key_is_never_asked_of_our_other_devices`, `refusals::test_a_pushed_backup_key_is_dropped` |
| History for a new device only from our own devices over this protocol (here: none) | `refusals::test_no_history_bundle_is_built_or_taken`, `refusals::test_room_keys_are_neither_exported_nor_imported`, `refusals::test_no_secrets_bundle_is_exported_or_imported`, and the forwarded-key test above |
| Secrets between our own devices only over this protocol | `responder::test_an_event_and_a_secret_in_first_messages_survive_every_crash_and_writer` (and `_on_sqlite`), `initiator::test_a_secret_request_from_our_own_hybrid_device_gets_one_pair_and_its_secret`, `trust::tests::test_own_devices_need_our_verified_identity`, `trust::tests::test_an_own_device_our_identity_does_not_sign_gets_nothing` |
| No dehydrated devices | `dehydration::test_creating_a_dehydrated_device_is_refused`, `dehydration::test_rehydrating_is_refused_before_the_data_is_read` |
| Mixed rooms: neither side reads the other | `room::hybrid::test_no_room_key_is_made_for_a_stock_room`, `classical::test_a_stock_peer_gets_no_claim_no_session_and_no_room_key` |
| The room says so (the hybrid room algorithm's name) | `room::hybrid::test_a_room_event_is_encrypted_under_the_hybrid_name_and_keeps_it`, `room::hybrid::test_a_withheld_notice_for_a_hybrid_room_carries_its_name` |

How section 1 ("What the device store must have established") maps to
tests:

| Section 1 | Series test |
| --- | --- |
| Not sent to, and not accepted from, a device its owner's identity does not sign | `hybrid_room::test_a_device_not_signed_by_its_owner_gets_nothing_and_is_not_heard`, `classical::test_a_hybrid_peer_gets_a_claim_of_each_kind_only_when_trusted`, `trust::tests::test_an_own_device_our_identity_does_not_sign_gets_nothing` |
| Our own identity verified | `trust::tests::test_own_devices_need_our_verified_identity` |
| Another user's identity pinned at first sight, a change shown (blocked until acknowledged) | `trust::tests::test_a_changed_identity_blocks_both_ways_until_it_is_pinned` |
| A verified identity that changes | `trust::tests::test_a_verified_identity_that_changes_blocks_until_withdrawn` |
| An unknown sender's first message held until its device is known, then checked | `responder::test_a_first_message_from_an_unknown_device_waits_for_its_keys` |
| A message from a known but untrusted device held until it is trusted (60 seconds) | `trust::tests::test_a_new_devices_room_key_waits_for_its_signature`, `trust::tests::test_a_room_key_sent_during_an_unacknowledged_change_is_taken_once_acknowledged` |
| Trust checked again when a claimed session is made | `trust::tests::test_a_claim_answered_after_trust_is_lost_makes_no_session` |
| A device that becomes trusted gets the current room key; a blacklisted one none | `trust::tests::test_a_device_trusted_later_gets_the_room_key_from_where_it_stands`, `hybrid_room::test_a_new_device_of_a_member_gets_the_key_from_where_it_stands`, `trust::tests::test_a_blacklisted_device_gets_no_room_key` |

How `packages/pqolm/SPEC.md` section 10's responder rows map to tests:

| Failure | Series test (`responder::`) |
| --- | --- |
| Pre-key message's identity key is not the device's (9.2) | `test_every_refused_first_message_is_undecryptable_answers_nothing_and_spends_nothing` |
| `CT` of the wrong length; unknown `kid` (9.3, 9.4) | the same |
| Content naming another recipient (8) | the same |
| `CT` altered (9.10) | `test_a_first_message_failing_its_tag_spends_nothing_and_does_not_poison_the_write` |
| A repeat of an accepted first message (9.4 to 9.6) | `test_a_repeated_first_message_is_refused_later_after_a_restart_and_in_the_same_sync`, `test_the_stored_prekeys_refuse_a_repeat_where_the_session_is_gone` |
| Unknown sender device (9.1: held, not refused) | `test_a_first_message_from_an_unknown_device_waits_for_its_keys`, `test_a_held_first_message_asks_once_and_waits_for_its_device`, `test_held_first_messages_of_one_user_ask_for_their_devices_once`; expiry after 60 s and the bounds in the glue's `a_held_message_is_retried_once_its_device_is_known_until_its_time_runs_out`, `a_user_holds_a_new_devices_burst_and_past_the_bounds_loses_its_newest` and `past_a_shared_bound_the_user_holding_the_most_loses_its_newest` |

The rest of section 10 (unknown one-time key, bound values altered, a wrong
party, an all-zero X25519 result) is `pqolm`'s and tested there (`pqolm`
README, "Section 10, test by test").

The claim pairing's own unit tests (10) are in the glue crate
(`glue/src/claims.rs`), with the clock passed in: the answers in either
order, classical devices passing through, each failure, repeats and replays,
supersession, and the timeout (a pair without its second answer fails its
device at `PAIR_TIMEOUT`, a late answer is still recognised, and the claim
ids are forgotten at twice that; a second claim handed out once), and so are
the responder's (12, `glue/src/responder.rs`): the lineage
compare-and-swap, the one stored device with the sender's key, a held
message retried once its device is known until its time runs out, nothing
changing until the pass that saw it committed, a new device's burst held
and a user's newest dropped past its bounds, the user holding the most
losing its newest past a shared bound (by count and by bytes), kept
contents and events kept apart and forgotten by event, a kept content
restored with its handled mark, the kept bound never refusing a content,
a sender's later events deferred once one was kept, a kept message
released once per process and given up after its tries, and released
events going back where they arrived. `verify.sh`
runs them from `series-tests/`.

The four upstream session-manager tests ignored with the feature on
(`test_session_creation`, `test_session_creation_waits_for_keys_query`,
`test_failure_handling`, `test_failed_devices_handling`) build a classical
session for a peer that lists only the hybrid algorithm, which this build
now refuses. They stay ignored; their hybrid equivalents are
`test_both_answers_pair_in_either_order`,
`test_the_claims_wait_for_a_pending_keys_query`,
`test_a_failed_server_in_the_second_answer_drops_the_pair`, and the tests of
a device left out of an answer or sent invalid objects. (Upstream's
`test_failure_handling` also lets the server back-off expire; the failures
cache is not reachable through the public API, so the series test checks only
that the server is backed off.)

The series' crate builds matrix-sdk-crypto with `unstable-msc3814`, as both
bindings do, so the dehydration refusal is tested. `verify.sh` also runs
upstream's unit tests with the bindings' feature set
(`unstable-msc3814,automatic-room-key-forwarding,qrcode`) off and on, and
compares them by name as for the default set.

`classical.rs` pinned classical behaviour until S3.6, which inverted it:
a stock peer now gets nothing (above). S3.4 had inverted its other test: a
peer listing only the hybrid algorithm gets a claim of each kind, now only
when its owner's identity signs it.

- It is its own cargo workspace (an empty `[workspace]` table) with path
  dependencies on the patched checkout in `.upstream/`, so it builds only
  after `apply.sh`. It copies the upstream workspace's `[patch]` entry for
  the one patched crate it uses.
- Its `Cargo.lock` is committed. It was seeded from `locks/sdk.Cargo.lock`, so
  every crate it shares with the patched workspace resolves to the same
  version; `verify.sh` checks that every package in it appears identically
  in `locks/sdk.Cargo.lock`, and runs it `--locked` into `target/tests/`.
  After a lockfile change in the series, re-seed it: copy
  `locks/sdk.Cargo.lock` to `series-tests/Cargo.lock` and run
  `cargo metadata` there to prune it.
- The series lines in upstream test code are the ten attributes that ignore
  upstream tests with the feature on (four classical-session tests,
  upstream's test of its own fallback timer, a test that expects no further
  upload after a response without the hybrid count, and four dehydration
  tests), one match arm in an upstream test helper (`load_session` in
  `machine/tests/decryption_verification_state.rs`) that must cover the new
  room-event variant to compile, and S3.5's test helpers
  (`machine/test_helpers.rs`: a hybrid pair for `build_session_for_pair`,
  `create_session` and `get_prepared_machine_test_helper`, and
  `encrypt_plaintext`; the prekeys they pair come from
  `hybrid_olm_glue::testing`), with the two tests that use it and one line
  in the store integration tests that reloads the account after its first
  save.
  `Account::create_session_for_test_helper` (in `olm/account.rs`) and
  `test_resend_session_after_unwedging` (in
  `session_manager/group_sessions/mod.rs`) also take a hybrid pair; they
  count as production lines because of their files' names.
- **56 upstream tests fail with the feature on (65 with the bindings'
  features) on macOS, 57 (66) on Linux, where upstream compiles one more
  that fails (see "Upstream tests by platform" under "Apply, verify,
  regenerate"), by design, and `verify.sh` lists each with its cause**
  (`failing_with_feature`, `failing_with_feature_bindings`: "name | cause",
  the cause a stable part of the test's output, which must appear in it once
  whitespace is collapsed; a listed test that passes or fails for another
  reason fails the check). Before S3.6 there were 2 (3); before S3.5, 43
  (50); before S3.6's fix round made the shared helper cross-sign, 81 (90). They are grouped in `verify.sh` by the rule that makes them fail,
  each group naming the series tests that check the rule itself:

  | Group | Default | Bindings' features | Why |
  | --- | --- | --- | --- |
  | trust | 13 (14 on Linux) | 16 (17 on Linux) | These tests make their machines without the shared helper that cross-signs two users (two devices of one user, other helpers, fixtures): no session is used or made, nothing is sent (`MissingSession`), and a share stops at `CrossSigningNotSetup` (section 1) |
  | strategy | 12 | 12 | The identity-based strategy is forced (so a device a test expects withheld from, cross-signed by the shared helper, gets the room key), and a pin or verification violation stops a share (section 1) |
  | backup | 7 | 7 | No key backup, its key neither kept nor asked for (section 12) |
  | export | 8 | 8 | Room key exports and imports, and secrets bundles, refused (section 12, decision) |
  | history | 1 | 1 | No history bundle taken (section 12) |
  | requests | 1 | 4 | No key requests, sent or served, no forwarded keys (section 12, decision) |
  | stock | 1 | 4 | Classical sessions and stock rooms refused (section 12) |
  | signed | 5 | 5 | The shared helper cross-signs, so a test expecting an unsigned device, or signing it later itself, finds it signed (section 1) |
  | write | 1 | 1 | A first message's room key is saved in the write that accepts it, so a test that saves it again sees a second update (section 9.1) |
  | name | 1 | 1 | Ruma's own event types do not know the hybrid room algorithm's name, so parsing a hybrid room event with them fails (open item 44) |
  | snapshot | 3 | 3 | The hybrid room algorithm is the default and is recorded on inbound sessions, which changes three snapshots |
  | held | 3 | 3 | A message from a device that is unknown or not trusted is held (sections 9.1 and 1) |
  | **all** | **56** (57 on Linux) | **65** (66 on Linux) | |

  Of the S3.5 failures, `test_encrypted_to_device_from_deleted_device` is
  now held as from an untrusted device, `test_key_share_cycle_without_session`
  (bindings) meets a stock room's refusal, and
  `test_receive_custom_encrypted_to_device_with_no_sender_device_keys_fails_if_device_unknown`
  is still held. The shared helper cross-signs two users' machines (22
  lines), which brought 25 tests back; what is left of the trust group is
  set up some other way (open item 40).

## Open items for later packages

1. ~~Withheld notices for a hybrid room.~~ Done in S3.6: a notice for a
   hybrid room names the hybrid room algorithm, with Megolm v1's fields,
   and one received under that name is read as Megolm v1's, so its code
   reaches the undecryptable event's information (S3.6's fix round; the
   first round ignored it, which leaked the notice's metadata for nothing).
   Recorded as an implementation note in `packages/pqolm/SPEC.md`, section
   16.
2. ~~A mismatched session record.~~ Done in S3.5: the stores skip that one
   session with a warning (`Session::from_stored`), and a bad record is
   refused when saved.
3. ~~Which recipient the to-device content is for.~~ Done in S3.5: the
   hybrid arm refuses content whose recipient key is not our own.
4. ~~Session choice by kind.~~ Done: sending only on hybrid sessions
   (S3.4), classical messages never opening a hybrid session (S3.5), and in
   S3.6 no classical session at all: a stock device gets nothing, and an
   Olm v2 (or v1) session without a record, the anomaly this item named,
   is never chosen, never sent on, and never decrypts (classical content is
   refused before any session is looked up).
5. **Encryption info** (S3.7). With the feature on only hybrid room events
   and hybrid to-device events decrypt, so an application can tell a hybrid
   room event from anything else by its having decrypted at all; series
   test `hybrid_room::test_two_machines_talk_in_a_hybrid_room_in_all_four_flag_combinations`
   checks that the encryption information is there for the hybrid event and
   refused for its stock-labelled copy. The `AlgorithmInfo` inside still
   names Megolm v1 (and Olm v1): a variant of its own belongs to
   `matrix-sdk-common` and the bindings' types, so it is S3.7's. In the
   browser binding (S3.7a) `decryptRoomEventChecked` returns the hybrid
   room algorithm with each decrypted event, from the room key's record,
   with no upstream line; `AlgorithmInfo` itself is unchanged, and the
   native binding has nothing yet (S3.8).
6. ~~The initiator's KEM ciphertext.~~ Done in S3.4:
   `pqolm::SessionRecord::kem_ciphertext` (see "Where `CT` lives").
7. ~~Room keys of a hybrid room.~~ Done in S3.6: group sessions only for
   the hybrid room algorithm, its room keys only over hybrid sessions (the
   inbound session records it as its algorithm), its events decrypted only
   with such keys, and stock-labelled events never decrypted, in any room.
8. ~~Content type in `pqolm`.~~ Done in S3.3: 0004 went from 105 to 34
   lines. `pqolm::event::parse_content` now runs the same checks, and also
   requires exactly one message in the `ciphertext` map; the serde type
   still does not compare the recipient with the device's own key (item 3).
9. ~~Compare-and-swap on the stored generation.~~ Done in S3.5, inside
   each backend's transaction (see "The prekey store, and why no store
   changes").
10. **The bindings' surface** (S3.7, S3.8): `hybrid_retire_after_restore`,
    `hybrid_prekey_health` and the prekey counts are not exposed
    by the wasm or ffi bindings, so an application cannot yet retire a
    restored device's keys or read what the upkeep could not do. The
    algorithm names: the wasm binding maps its `MegolmV1AesSha2` to the
    hybrid room algorithm and back with the feature on (S3.6's fix round,
    so that its default settings share instead of aborting), and S3.7
    should give the hybrid room algorithm a variant of its own, with a test
    that calls the binding (none does yet: `verify.sh` only compiles it).
    The FFI binding's `EventEncryptionAlgorithm` has no hybrid value and its
    `TryFrom` returns an error for the hybrid room algorithm (so a hybrid
    room's settings cannot be read back through it); S3.8 maps it. The
    browser binding (S3.7a) now exposes the retirement and the health, the
    hybrid room algorithm's name and binding value, and room settings
    written and read by the algorithm's name (`hybridSetRoomEncryption`,
    `hybridGetRoomEncryption`), and is tested from JavaScript; the enum still
    has no variant of its own (that would be an upstream change), and the
    prekey counts are not exposed.
11. **Rotation runs only when key counts arrive.** With no sync, no tick
    runs; section 11's hour after use and the 14-day erasure are met at the
    next upload response or sync. A client timer at
    `PrekeyStore::next_deadline` is S3.7's, if wanted.
12. **Failures are recorded, not returned.** `update_key_counts` and
    `keys_for_upload` are infallible upstream. A refusal from the prekey
    store there is a `warn!`, the keys are not made, and the error is kept
    for `hybrid_prekey_health` (with `needs_retirement` and whether keys
    wait for upload) until an upkeep succeeds. If the prekeys cannot be
    added to an upload, nothing is uploaded, so no response can mark them
    published. If a write cannot be prepared (2^53 writes, or the system's
    randomness failing), the account is pickled without its store: it then
    loads as a classical account would, and every prekey it held is refused
    as unknown (fail closed). Nothing added panics.
13. ~~IndexedDB is compiled, not run.~~ Done in S3.5's second round:
    `verify.sh` (and so CI) runs `idb-tests/` (outside the upstream tree)
    and upstream's `matrix-sdk-indexeddb` suite with the feature off and on
    in headless Chrome through `wasm-pack test --headless --chrome`. The
    series' tests open two store instances on one database (two tabs, no
    lock): a write from an instance holding a replaced state stores nothing
    (with and without the store cipher); a put or a request that fails
    after the check stores nothing of the write; two tabs accept two first
    messages at once; two tabs given the same first message accept it once.
    So the check's read stays inside the active `readwrite` transaction
    across its await. Upstream's suite gives 97 passed, 0 failed, 3 ignored
    both ways, test by test. Firefox was tried and could not start here
    (geckodriver's new session failed with a macOS sandbox error, also
    outside this tool's sandbox), so Chrome is the browser `verify.sh`
    requires; without wasm-pack or Chrome it fails unless
    `MATRIX_CRYPTO_SKIP_BROWSER=1` acknowledges the skip.
14. **Run once against a homeserver, by hand** (2026-12-11, Synapse 1.167.0
    on both homes of `infra/matrix-local`, not part of `verify.sh`). A
    feature-on `OlmMachine`'s first upload body for a real account was
    accepted by `/keys/upload`, which answered
    `{"signed_curve25519":50,"x.mlkem768":50}`; sync listed
    `["signed_curve25519","x.mlkem768"]` as unused fallback types. All 50
    ML-KEM one-time keys (27 of them with `+` or `/` in the id) were claimed
    back from the other home over federation, each object identical to the
    one uploaded (canonical JSON) under the same name; the next claim
    returned the last-resort prekey (`fallback: true`). After that an
    incremental sync omitted `x.mlkem768` from both the counts and the
    unused fallback types, and an empty `/keys/upload` answered
    `{"signed_curve25519":50}`: an algorithm left out has none, as the code
    takes it. (A repeated initial sync without `since` returned Synapse's
    cached response with the old counts.) Tuwunel was not tried.
15. ~~Account saves outside a store transaction.~~ Done in S3.5: with
    nothing stored any write is allowed, so a new account, a rehydrated one
    and the libolm migrations save as before; a save over a stored account
    must be at the next generation. A save of a stale cached account
    (another process wrote since) is refused once and the next access
    reloads.
16. **The account pickle's size** (S3.7 decides). Replay records stay
    inline (decided in S3.5, measured: see "The prekey store, and why no
    store changes"). At the bound of 5,001 prekeys the pickle is about
    1.7 MB, and about 2.6 MB with two full replay records; only a homeserver
    that keeps reporting low counts falsely reaches the prekey bound. The
    review's measurements of one account write, by replay record size: the
    stored blob 15, 20, 58 and 442 KB; SQLite (release build) 2.7, 2.7, 3.2
    and 8.4 ms; IndexedDB (debug wasm build, Chrome) 60, 59, 72 and 159 ms.
    Every sync that accepts a first message writes it. Every sync's write
    now also reads the stored account's whole blob inside its transaction
    (decrypting and parsing it, for the compare-and-swap) before
    rewriting it. Before real use, move the replay records to key-value
    slots of their own, or at least the compare-and-swap's head (the
    generation and the last write's id) to a slot of its own, so the check
    reads a few bytes; S3.7 decides.
17. **Two outstanding key uploads** (S3.4/S3.5). `outgoing_requests()`
    builds a new key upload on every call while keys are unpublished. If
    two are outstanding, the first one's response can make new keys (its
    counts are low) and the second, stale response then marks them
    published unsent (the review's probe: 0 of 40 left pending).
    Availability only, and it heals at the next low count; upstream has the
    same race for Curve25519 keys. The fix is to mark only the ids a request
    carried, or to track the one request in flight.
18. **Dehydration in `matrix-sdk`** (re-assigned: whatever builds
    `matrix-sdk` with the feature). `matrix-sdk`'s
    `encryption/dehydrated_devices.rs` (`start()` with `create_new_key`,
    `load_key(create_if_missing = true)`) writes a new pickle key to Secret
    Storage through `reset_key` before `create()` returns the hybrid
    refusal, overwriting the key a classical sibling device's dehydrated
    device needs. S3.6 did not close it: `matrix-sdk` is outside this
    series (no patch touches it, and `verify.sh` does not build it), and
    neither binding builds it. A package that builds `matrix-sdk` with
    `x-hybrid-olm` must refuse in `start()` first.
19. **Containment headroom.** S3.4 moved what needs no crate-private type
    out of the upstream tree into the series' glue crate (`glue/`, see "What
    lives outside the upstream tree"): 0007's delegating account code and
    S3.4's claim pairing and session creation. The counter went from 972 to
    604 lines. What remains inside is call sites and the code that needs
    upstream's private types. S3.5 followed the same rule (the generation
    check, the sender's device, the hold and the in-order release are in
    `glue/src/responder.rs`) and still added 716 lines (623 production, 93
    test), over its aim of about 400: the responder's arm needs the SDK's
    sessions and store, the single write needs a line in each of three
    stores and the sync loop, and the test helpers are new. The counter was
    1,320 of 2,000 after S3.5's first round. Its second round (the kept
    contents, the bounded hold, the passes, the mark) first took it to
    1,473; moving the test helpers' prekeys, the record check and the
    pending content's encoding into the glue and trimming the new and the
    first round's code brought it to 1,358 (1,278 production, 80 test): 38
    over the aim of no net growth, all production. The glue grew from 1,359
    to 1,848 lines. What follows, from the sizing report
    (`docs/reports/mission-21-s3-sizing-2026-12-11.md`, Q4) and this
    series' rate: S3.7's wasm binding about 200 to 350 lines and S3.8's ffi
    binding about 150 to 250, inside upstream files; S3.6's refusals (call
    sites in the backup, import, share-strategy and trust paths) about 200
    to 350 by this series' rate. That is 550 to 950 more, for about 1,900
    to 2,300 in all: **the 2,000-line tripwire is likely to fire in S3.7 or
    S3.8** unless the bindings' surface is kept in the bindings' own
    wrapper crates or the glue, which their patches should aim for. Decide
    before S3.7 whether to raise the tripwire or narrow the surface.
    S3.5's third round (patch 0016: release once, the handled mark, the
    give-up, the kept bound, per-sender order, the fair hold, replacement
    after a downgrade) netted to zero: 1,358 again, by moving the restore,
    the pass state and the release bookkeeping into the glue (then 2,215
    lines; 2,257 after S3.6's fix round). Both reviewers of S3.5 estimate about 1,850 to 2,450 lines in
    all if S3.7 and S3.8 patch the bindings in place. Reviewer A's route,
    which S3.7 and S3.8 must take unless the owner raises the limit
    (mission decision D-CONTAINMENT; its default holds the limit at
    2,000): a thin binding crate of ours that depends on the patched
    `matrix-sdk-crypto-wasm` (or `-ffi`) and is itself built as the cdylib
    and the npm package, with only a hidden accessor to the inner
    `OlmMachine` added upstream. S3.6 then added 227 lines
    (estimated 200 to 350), for 1,585 in all: 415 left under the tripwire.
    S3.6's fix round had a ceiling of 1,680 and ended at 1,677
    (1,551 production, 126 test): +92 (46 production, 46 test), of which
    22 restore upstream's coverage (the shared helper cross-signs) and 24 are
    the unit test of the room key provenance check; the hold, the
    notice parsing and the algorithm mapping helper live in the glue. Its
    follow-up (ceiling 1,690) added 6, for 1,683 (1,557 production, 126
    test): 2 to send no room key request an older build stored, 4 to say
    in `from_room_key_content`'s documentation that the caller vouches for
    the hybrid transport.
20. **Lost upstream coverage.** With the feature on,
    `test_dehydrated_device_pickle_key_cache` is ignored with the other
    dehydration tests, which drops coverage of the pickle-key cache; the
    cache itself does not depend on the feature and still works. 56 (65)
    upstream tests fail by design with the feature on (see "The series'
    tests"), down from 81 (90) after S3.6's first round; the trust group is
    still the largest (open item 40). Of the pinned causes, 38 are a bare
    `MissingSession`, `CrossSigningNotSetup` or `None` unwrap with no
    location: a test that starts failing for another reason with the same
    message would not be told apart. Pinning each to its panicking line is
    left for whoever next touches the list.
21. **The first room-key share after a new hybrid device appears can miss
    it** (narrowed in S3.5; must close before any real use: S3.7, S3.8).
    `get_missing_sessions` now returns a pending second claim before
    anything else, so a caller that calls it until it returns `None` before
    sharing (as the series test checks) sends both claims first. The
    callers that exist call it once: `matrix-sdk`'s `claim_one_time_keys`
    (`if let`, and `matrix-sdk` is not built with the feature) and the
    matrix-js-sdk path through the wasm binding. They still send only the
    first claim before a share, and have no session for the device yet.
    Each binding package must loop, or the share must wait for the pair.
    Upstream then sends it an `m.no_olm` withheld notice once per device
    (not sticky on the receiver), and the next share sends the key at the
    current ratchet index, so the messages sent in that window stay
    undecryptable for that device unless a key request recovers them. Fix:
    issue both claims in the same round (for example, `get_missing_sessions`
    returning both), or delay the share until the pair completes.
22. ~~`PAIR_TIMEOUT` is not tested by time.~~ Done: the pairing takes the
    clock from its caller, and its unit tests run the timeout; a pair that
    times out now marks its device failed (upstream's back-off) instead of
    being claimed again at once.
23. ~~A device queued for a claim got one Curve25519 claim.~~ Fixed after
    S3.4's review: upstream's re-claim set (`users_for_key_claim`) made the
    gossip machine and `get_missing_sessions` ask for a Curve25519 key alone
    for a hybrid device, on every `outgoing_requests()` call and past the
    back-off, so a forged classical message spent the peer's keys without
    end and a wedged hybrid session could never be replaced. Such a device
    now goes through the two claims with the usual back-off ("The two
    claims"); the series tests count the claims.
24. **Upstream's one-time-key exhaustion check** runs only on first-claim
    answers (`handle_otk_exhaustion_failure` is skipped for a second claim's
    answer), so an exhausted ML-KEM prekey supply is reported only as a
    missing key (device failed), not through upstream's exhaustion log.
25. **The initiator run against two homeservers, by hand** (2026-12-11,
    Synapse 1.167.0 on both homes of `infra/matrix-local`, a scratch program
    outside the repository, not part of `verify.sh`). Bob's feature-on
    machine uploaded its real first key upload to home B; Alice's, on home A,
    queried Bob's keys over federation, sent its two claims to home A's
    `/keys/claim` (the second claim's answer fed in first), and made a
    hybrid session (`LR` false, `FB` false) from the answers. Alice then sent
    a to-device `m.room.encrypted` event with `x.kem` to Bob over
    federation; Bob's sync on home B delivered it, and the `pqolm` responder,
    on the account and prekeys Bob's machine had stored, decrypted the
    payload. Tuwunel was not tried.

26. ~~A replayed classical-only device object.~~ Decided in S3.6: no
    memory of what a device listed is kept. Classical Olm is refused
    whatever a device advertises, so a device whose object no longer lists
    the hybrid algorithm simply gets nothing (series test
    `initiator::test_a_classical_only_device_gets_no_claim_of_either_kind`);
    there is nothing to downgrade to, and remembering would cost upstream
    lines to say only that.
27. ~~The second claim is re-sent on every `outgoing_requests()` call.~~
    Done in S3.5: each second claim is handed out once
    (`Claims::next_request`), so a client that re-sends unanswered requests
    spends no more of the peer's prekeys.
28. ~~The unwedge dummy message is never sent.~~ Decided in S3.6: left as
    upstream has it at this pin. The wedged hybrid session is replaced and
    the next real send goes on the new one; section 10 asks a refusal to
    reveal nothing, and the dummy would tell the sender that its message
    failed here.
29. ~~No series test for key forwarding to a hybrid device with no
    session.~~ Superseded in S3.6: forwarded room keys and key requests are
    refused (`packages/pqolm/SPEC.md`, section 16). Series test:
    `responder::test_no_room_key_is_requested_or_accepted_forwarded_between_own_devices`.
30. ~~Pinned failures share a generic cause.~~ Done in S3.5: the two (three)
    remaining failures are pinned to specific causes, and the feature-off
    count under the bindings' features is pinned (498 passed, 0 failed, 1
    ignored).
31. **The hold is in memory only** (S3.5). A message held for its
    sender's device, for its device to pass the trust rule (S3.6's fix
    round), or while the kept events are full, is lost if the
    process stops within its 60 seconds, and with it anything it carried,
    including a room key: the messages sent under that key stay
    undecryptable for this device unless a key request recovers them.
    Nothing was spent, so the sender's next message under a new session
    works. Persisting a bounded part of the hold (for example each user's
    two oldest messages, as received, in a store's custom value) was
    considered in S3.5's third round and left out: not in the account's
    record (every sync rewrites it), and a custom value of its own would
    cost upstream lines the containment counter has none left for; it can
    come with the S3.7 decision of item 16. Expiry is tested in the glue
    (`Held`), not through a machine (it would wait 60 seconds).
32. **Contention costs passes, not errors** (S3.5). Without a lock, a sync
    whose write was refused by the compare-and-swap is processed again from
    the stored state, up to 3 times. Measured with
    `responder::test_two_sqlite_instances_racing_accept_each_first_message_once`
    (two machines on one SQLite store, 20 rounds of two racing syncs each,
    80 racing syncs per run): with S3.5's first-round code 7, 11, 9 and 11
    of 80 failed (38 of 320, 12 %; the first review's probe counted 20 of
    40); with this code 0 of 80 in each of 4 runs (0 of 320). Each first
    message is still accepted exactly once. That holds for two writers:
    the third reviewer's probe ran three SQLite instances on one store and
    15 of 135 syncs failed (an error after 3 passes; redelivered, each
    first message was still accepted exactly once). Two processes syncing
    the same store at once still do the work twice; a lock (`matrix-sdk`'s own, or
    the browser binding's Web Locks in S3.7) would make that rare. Safety
    does not depend on it.
33. ~~A held event's second write.~~ Corrected in S3.5's second round: the
    first round stored what a first message carries (and later events of
    the same write) only in a second transaction, so a crash between the
    two lost it. Now they are stored by the sync's own write and forgotten
    after they were handled (see "What the responder does now" for each
    crash point). Series tests:
    `test_an_event_and_a_secret_in_first_messages_survive_every_crash_and_writer`
    (memory store) and `..._on_sqlite` (a forwarded key and a backup key
    until S3.6 refused both). S3.5's third round: a process
    releases one once even while its forget is refused, a restart releases
    it again without handling it again, a save that always fails ends in
    undecryptable instead of failing every sync, and what is kept is
    bounded.
34. ~~A classical pre-key message from a device that lists the hybrid
    algorithm is still accepted.~~ Done in S3.6: refused before any session
    is looked up (`classical::test_a_classical_message_is_refused_before_any_session_is_looked_up`).
35. **For the audit** (S3.5):
    - A tampered pre-key message whose session id matches a stored hybrid
      session wedges it: the device gets one pair of claims and an
      `m.dummy` (as upstream, at most hourly per device, and see item 28).
    - The key query a first message from an unknown device causes (step
      9.1) shows the sender's homeserver that this device received a first
      message from that device. Section 9.1 requires the lookup.
    - What a first message carries is handled once per store: the save of
      its handling stores a mark, and a later attempt (after a restart)
      only releases it to the application again. Two processes on one
      store that both start after a crash can both handle the same kept
      events (neither saved its mark yet); that is expected, as two
      processes do all of a sync's work twice.
    - Kept events carry the attribution computed when they were accepted
      (`EncryptionInfo`, stored with them), while trust decisions such as
      accepting a secret are made when they are handled, after the write,
      against the trust state then.
36. **Public API changes** (with the feature off unless marked):
    `Session::from_stored` (public) and `Session::opens_classical`
    (crate-private) exist with the feature off, and behave as
    `from_pickle` and `true` there. With the feature on: `PickledAccount::hybrid_prekeys` and
    `hybrid_kept`, `PickledSession::hybrid_record`,
    `Account::hybrid_prekeys`, `hybrid_prekey_health`,
    `hybrid_receive_key_counts`, `hybrid_retire_after_restore` and
    `hybrid_pending_write`, `OlmMachine::hybrid_retire_after_restore` and
    `hybrid_prekey_health`, `Session::hybrid_record`, `Changes::account`,
    `OlmError::Hybrid` and `HybridNotYet`,
    `SessionCreationError::Hybrid`, `SessionUnpickleError::HybridRecordMismatch`,
    `DehydrationError::HybridOlm`, the two event content variants, and the
    re-export `matrix_sdk_crypto::hybrid_olm_glue`. The memory store's error
    type becomes `CryptoStoreError` (its account write can be refused).
    S3.6 adds no public item. It changes what public calls do with the
    feature on: `OlmError::HybridNotYet` now also stands for a message held
    for its device's trust (it is still never returned to a caller); `EncryptionSettings::default().algorithm` is the hybrid
    room algorithm; `DeviceData::supports_olm` is the hybrid algorithm
    only; `share_room_key` uses the identity-based strategy whatever it is
    given and errors on a changed identity; room key exports return
    nothing, imports import nothing, and the secrets bundle calls, backup,
    history bundles, forwarded keys and key requests are refused as listed
    in "What a feature-on build refuses". `CryptoStoreWrapper::user_id`
    becomes crate-visible (not public).
37. **The second claim is handed out once per pair** (S3.5). Upstream hands
    a key claim out again on every `outgoing_requests()` call until it is
    marked sent; the second claim departs from that contract: it is handed
    out once, so a client that drops it loses that pair until the pair
    times out and the device is claimed again after the back-off. Liveness
    only; it keeps a re-sending client from spending the peer's prekeys.
38. **The responder run against two homeservers, by hand** (2026-12-11,
    Synapse 1.167.0 on both homes of `infra/matrix-local`, its own scripts,
    a scratch program outside the repository, not part of `verify.sh`).
    Bob's feature-on machine, on SQLite, uploaded its keys to home B;
    Alice's, on home A, made a hybrid session from its two claims over
    federation and sent Bob a to-device message. Bob's machine had never
    seen Alice's device: `receive_sync_changes` on the real sync held the
    first message and returned nothing, and its next requests carried a
    key query for Alice, sent over federation. The next sync's pass
    accepted the held message and returned it decrypted. Bob's machine was
    then opened again on the same store and handed the same event: it came
    out undecryptable (a replay). (The program fed the syncs in without
    their key counts, so Bob's upkeep topped both kinds up to 99.) Tuwunel
    was not tried. Not repeated after S3.5's third round: it changed
    nothing on the wire.
39. ~~A refused first message and a fresh session.~~ Decided in S3.6: no
    reply. A refused first message comes out undecryptable and nothing is
    sent back (section 10: a refusal reveals nothing). The sender's session
    is replaced when it is found wedged, or when a later message from us
    opens a new one.
40. **Upstream's test helpers cross-sign only two different users**
    (S3.6, narrowed in its fix round). `store_each_others_device_data` in
    `machine/test_helpers.rs` now cross-signs both machines with the
    feature on (22 lines), which brought back 25 tests: the trust group went
    from 48 to 13 (52 to 16 with the bindings' features), and 10 more now
    get past the trust gate and fail on a later rule (the signed, held,
    write, name and requests groups). What is left fails for set-ups that helper does not cover:
    two machines of one user (the reviewer's 38-line version signed those
    too, and was not taken), machines made by other helpers or by hand,
    and the share-strategy tests' own fixtures. The rules themselves are
    tested in `series-tests/`.
41. **For the audit** (S3.6): trust is checked when a session is chosen,
    made or used and when a message is decrypted; room keys accepted from a
    device that later loses trust stay usable, as upstream keeps them. And a
    changed identity blocks both directions until acknowledged, which a
    client must surface (see "What a feature-on build refuses", the
    ambiguities, and "Product consequences of the refusals").
42. **`encrypt_room_event` panics after a failed share** (S3.7, S3.8).
    Upstream's contract is that `share_room_key` succeeds before
    `encrypt_room_event` is called; called after a failed share with no
    outbound session, it panics. With the feature on, every share for a
    stock room fails (and so does a share during an unacknowledged identity
    change), so the bindings' callers must handle the share's error and
    not encrypt. The browser binding (S3.7a) adds `encryptRoomEventChecked`
    and `encryptStateEventChecked`, which reject instead (and refuse
    non-object content, which also panics), marks the module stopped after
    any panic, and documents the one residual (a clock jump of more than 60
    seconds between its check and upstream's assert); the native binding has
    nothing yet (S3.8).
43. **A message refused for trust is held, then dropped: must close
    before real use** (S3.6's fix round, measured by its re-review). The
    hold covers a signature that arrives within a minute (a new device) and
    an identity change acknowledged within a minute. Past that, room keys
    sent meanwhile are lost for this device from 60 seconds after the key
    arrived until the sender's session rotates (100 messages, 7 days, a
    member leaving, or a device change on the sender's side). Nothing on
    the sender's side can trigger a re-share: the sender never learns of
    the acknowledgement. A restart of the application within the 60
    seconds also drops what is held, since the hold is in memory. And the
    hold does not resist a flood from many senders: eviction takes the
    newest message of whichever user holds the most, so about 1,200
    one-message senders across a few attacker-run servers exceed the
    overall cap of 1,024 and evict a legitimate sender's trust-held room
    keys (the re-review's probe: of Bob's 5 held keys, 4 dropped), each
    then unreadable until that sender's session rotates. Candidate fixes:
    persist the hold (open item 31); and let the recipient ask the
    sender's device, over the hybrid session once trust is established,
    to re-share its current session from its current index, a narrowly
    scoped hybrid request that is not a forwarded key (SPEC section 12
    would need to name it).
44. **Ruma's event types reject the hybrid room algorithm's name** (S3.7,
    S3.8). Parsing a hybrid room event with ruma's typed enums
    (`AnySyncMessageLikeEvent::RoomEncrypted` and the like) fails with
    `unknown variant x.megolm.v1.aes-sha2.olm-mlkem768`; that is why
    upstream's `test_unsigned_decryption` fails (the "name" group). Any
    consumer that parses encrypted room events with ruma's typed enums
    fails on every hybrid event, including `matrix-sdk`'s base and UI
    timeline code, which matters for the native path; a JavaScript client
    handling the raw JSON is probably unaffected. Before choosing their
    client stack, S3.7 and S3.8 must verify that a hybrid room event goes
    from sync through decryption to the timeline in that stack, and that
    nothing in it parses `m.room.encrypted` with ruma's typed content
    first.
45. **A spoofed withheld notice is shown as the reason.** A plaintext
    `m.room_key.withheld` under the hybrid name from any sender is recorded
    and reported as the reason a room event cannot be decrypted; the sender
    is not checked against the session's, as upstream does not check it.
    The real room key is still accepted when it arrives, and the event then
    decrypts.

## Pins

`UPSTREAM` names the exact commits:

| Repository | Commit | What it is |
| --- | --- | --- |
| [matrix-rust-sdk](https://github.com/matrix-org/matrix-rust-sdk) | `615b381dbf0e39a0302d94133309b65dabf25f8d` (2026-12-03) | The commit matrix-sdk-crypto-wasm v19.2.0 locks. Its workspace requires vodozemac 0.12.0. |
| [matrix-sdk-crypto-wasm](https://github.com/matrix-org/matrix-sdk-crypto-wasm) | `d1d03afa9895abe70075a575f0b50dc6302e5442` (2026-12-07) | The v19.2.0 release merge on main. Same tree as the `v19.2.0` tag (`65a38743`). |

## Layout

| Path | What it is |
| --- | --- |
| `UPSTREAM` | The pins and repository URLs, as shell assignments |
| `patches/sdk/*.patch` | The matrix-rust-sdk series, in `git format-patch` form, applied in name order |
| `patches/wasm/*.patch` | The matrix-sdk-crypto-wasm series, in the same form |
| `locks/sdk.Cargo.lock`, `locks/wasm.Cargo.lock` | The resolved lockfile of each patched tree. Every build runs `--locked` against them. |
| `rust-toolchain.toml` | Rust 1.99.1 with the wasm32 target, the same as `packages/pqolm` (upstream's own minimum is 1.96), and the `llvm-tools` component (the LLVM archiver `wasm-binding/build.sh` names). rustup finds it from the clones below. |
| `apply.sh`, `regen.sh`, `verify.sh`, `lib.sh` | The scripts described below |
| `series-tests/` | The series' own tests, a crate of ours (see "The series' tests") |
| `idb-tests/` | The series' IndexedDB tests, run in headless Chrome by `wasm-pack test`; its own workspace and committed `Cargo.lock`, seeded from `locks/sdk.Cargo.lock` as `series-tests/` is |
| `wasm-binding/` | `hybrid-crypto-wasm`, the browser binding: a crate of ours that is the WebAssembly module (`src/lib.rs`), its committed `Cargo.lock` seeded from `locks/wasm.Cargo.lock`, `build.sh`, `export-check.mjs`, `tests/` (Node and headless Chrome), `NOTICE`, and Babel in `package-lock.json` for the build (see "The browser binding"); and the release build: `Dockerfile` (the pinned container), `build-release.sh`, `release-manifest.mjs` and `third-party-notices.mjs` (see "The release build") |
| `glue/` | `hybrid-olm-glue`, a crate of ours that the patched matrix-sdk-crypto depends on by path behind `x-hybrid-olm`: the prekeys' account code and the claim pairing (see "What lives outside the upstream tree") |
| `.upstream/` (gitignored) | The clones that `apply.sh` makes: `matrix-rust-sdk/` and `matrix-sdk-crypto-wasm/` |
| `target/` (gitignored) | Build output: `target/sdk/`, `target/wasm/`, `target/tests/`, `target/idb/`, `target/idb-upstream/`, `target/binding/` and `target/binding-upstream/` (cargo), `target/binding-pkg/` (the built packages: `release/`, `dev/`, and `upstream/` for the export check), and `target/tools/` (the wasm-bindgen CLI the binding's build installs) |

### How the pieces connect

- **matrix-rust-sdk.** The first patch declares `pqolm` once in the workspace
  `Cargo.toml`, as a path dependency: `../../../pqolm`, which is
  `packages/pqolm` seen from `.upstream/matrix-rust-sdk/`. `matrix-sdk-crypto`
  takes it as an optional dependency behind `x-hybrid-olm`. The second patch
  forwards the feature through `matrix-sdk-indexeddb` (with `e2e-encryption`),
  `matrix-sdk-sqlite` (with `crypto-store`) and `matrix-sdk-crypto-ffi`.
  Patch 0009 declares `hybrid-olm-glue` the same way (`../../glue`) and adds
  it to the feature.
- **matrix-sdk-crypto-wasm.** The first patch adds a `[patch]` section that
  points the binding's matrix-rust-sdk git dependencies at
  `../matrix-rust-sdk/crates/...`, the patched sibling checkout. The second
  patch forwards `x-hybrid-olm` to `matrix-sdk-crypto` and
  `matrix-sdk-indexeddb`.
- **The build roots are the patched upstream workspaces themselves**, not a
  workspace of our own. Upstream crates inherit `workspace = true` fields and
  cannot join another workspace. `packages/pqolm` and `glue/` are never
  copied, so a change there is built straight away.
- **Lockfiles.** The pin's own `Cargo.lock` still lists vodozemac 0.11.2 and
  re-resolves on any build. Most of the lockfile difference comes from that,
  plus the crate's ML-KEM dependencies. The resolved files are committed under
  `locks/` rather than inside a patch. `apply.sh` copies them over each clone's
  `Cargo.lock`. Both resolve to exactly one vodozemac 0.12.0, which
  `verify.sh` checks.

## Apply, verify, regenerate

```bash
packages/matrix-crypto/apply.sh     # clone the pins into .upstream/ and apply the series
packages/matrix-crypto/verify.sh    # apply, then every check below
npm run verify -- matrix-crypto     # the same, from the repository root (opt-in)
```

Each script needs `git` and rustup. They also need anonymous https access to
github.com (apply clones upstream read-only) and to crates.io. `verify.sh`
also needs wasm-pack (0.14.0) and Google Chrome for its browser steps, and
for the browser binding binaryen's `wasm-opt` version 133, Node 22 with npm
(and access to the npm registry) and clang with the wasm32 target. Without
Chrome it fails, unless `MATRIX_CRYPTO_SKIP_BROWSER=1` acknowledges that the
tests run in Chrome are skipped, which the result then prints; the skip
never covers the binding's build, export check or Node tests, so without
wasm-pack or `wasm-opt` it fails.

**`apply.sh`** fetches each pinned commit at depth 1, checks that the
checkout is exactly the pin, and runs `git am --3way` on the series. The
resulting commits are deterministic. If a patch does not apply, the script
exits non-zero. Re-running is safe:

- A clone that already carries the current series is left alone.
- A clone that carries an older series is reset to the pin and re-applied.
- A clone with uncommitted edits, or commits that are not the applied series,
  is never discarded. Keep that work with `regen.sh`, or drop it with
  `FORCE=1 ./apply.sh`.

**`verify.sh`** runs these steps in order and prints the time of each one:

1. `apply.sh`.
2. **The containment counter.** It totals the lines added and removed inside
   upstream files by the committed series (`git diff --shortstat` against
   each pin; the lockfiles are not counted). It fails above 2,000.
3. **The store-schema tripwire.** It fails if the series touches any of the
   upstream store migration paths listed at the top of `verify.sh`, or
   changes a schema-version or migration line in the SQLite or IndexedDB
   stores.
4. **Guards on the series and lockfiles.**
   - No product name and no claims in the patches.
   - One vodozemac, at 0.12.0.
   - `pqolm` is present.
   - No matrix-rust-sdk crate left on its git source in the binding's lock.
   - `series-tests/Cargo.lock` and `idb-tests/Cargo.lock` resolve every
     package as `locks/sdk.Cargo.lock` does, and `wasm-binding/Cargo.lock`
     as `locks/wasm.Cargo.lock` does.
5. **Checks, all `--locked`.**
   - `matrix-sdk-crypto` native, feature off and on.
   - `matrix-sdk-crypto` and `matrix-sdk-indexeddb` on wasm32 with the
     feature.
   - `matrix-sdk-sqlite` and `matrix-sdk-crypto-ffi` native with the feature.
   - The matrix-sdk-crypto-wasm binding on wasm32, off and on.
6. **pqolm's exports stay out of the binding.** The handshake crate's
   wasm-bindgen exports (its own WebAssembly test surface) compile only
   with its `wasm` feature. The step fails if the binding's feature graph
   (`cargo tree -e features`, with `x-hybrid-olm`) turns that feature on.
   For S3.1b the built binding's export section was also read by hand with
   `packages/pqolm/wasm-tests/exports.mjs`: none of the crate's exports
   with the feature off, and 55 of them when it was forced on.
7. **Upstream's tests.** It runs `matrix-sdk-crypto`'s own unit tests
   (`cargo test --lib`) with the feature off and on, as the regression gate.
   Feature off must be exactly upstream's result at the pin on the platform
   it runs on (see "Upstream tests by platform" below): 474 passed on macOS,
   476 on Linux, 0 failed, and upstream's own ignored test (named in
   `verify.sh`). Feature on must report every one of those tests with the
   same outcome, except the six in `ignored_with_feature`, which are
   ignored, and those in `failing_with_feature`, which fail: a test that
   vanishes, appears, fails or is ignored without being listed, or a listed
   test that passes, fails the check. Each listed failure is pinned by its
   cause: the entry is `name | cause`, and the check also fails if the
   test's output no longer contains that cause (a listed test that starts
   failing for another reason is caught). At this revision feature on is
   413 passed, 56 failed, 7 ignored on macOS and 414 passed, 57 failed, 7
   ignored on Linux. It runs them again with the bindings' feature set
   (`unstable-msc3814,automatic-room-key-forwarding,qrcode`): off, only
   upstream's own test is ignored and the counts are pinned (498 passed on
   macOS, 500 on Linux, 0 failed, 1 ignored); on, the same comparison by
   name with the four dehydration tests of `ignored_with_feature_bindings`
   also ignored and those of `failing_with_feature_bindings` also failing
   (424 passed, 65 failed, 11 ignored on macOS; 425, 66, 11 on Linux).
   Both runs also check the Linux-only tests by name: on Linux each must
   pass with the feature off and have its listed outcome with it on; on
   macOS none of them may run.

   **Upstream tests by platform.** Upstream compiles two of
   `matrix-sdk-crypto`'s unit tests only on Linux (of the two platforms
   `verify.sh` knows; any other stops with "no upstream test baseline"):

   | Test | Why only there | Feature off | Feature on |
   | --- | --- | --- | --- |
   | `session_manager::sessions::tests::test_session_unwedging` | `#[cfg(target_os = "linux")]`: it backdates a session's creation time past the unwedging interval | passes | fails, group **trust**: it pairs with `bob_account()`, a device no identity signs, so `get_most_recent_session` finds no session to use with it and `mark_device_as_wedged` marks nothing (pinned cause `assertion failed: manager.is_device_wedged(&bob_device)`). Classical unwedging needs the classical session the series refuses to use with an untrusted device; the series' own unwedging is `initiator::test_a_wedged_hybrid_session_costs_one_pair_of_keys_and_is_replaced`, and the dummy message is not sent either way (rule 8, open item 28) |
   | `verification::machine::tests::test_timing_out` | `#[cfg(not(target_os = "macos"))]`: setting an `Instant` 15 minutes back panics on macOS | passes | passes |

   So the trust group has 14 entries on Linux (17 with the bindings'
   features), and the totals are 57 (66). Both platforms' numbers were
   measured by running `verify.sh` there: macOS on Apple silicon, Linux in
   an `ubuntu:24.04` x86_64 container (and the first GitHub run, whose
   feature-off count of 476 the container reproduced). The other
   platform-dependent `cfg`s in the crate's tests are on
   `target_family = "wasm"` and do not change the native counts.
8. **The series' tests.** It runs `series-tests/` with the feature off and
   on and requires exactly the tests named in `series_tests_off` and
   `series_tests_on` to run and pass (4 and 112 at this revision), and the
   three `offon` steps to be ignored there. It then runs those steps in
   order, each alone in its own build (feature on, off, on) on one SQLite
   store in a temporary directory. A further step runs the glue crate's
   unit tests (`cargo test -p hybrid-olm-glue`, on `series-tests/`'s
   lockfile) and requires the 22 named in `glue_tests`.
9. **IndexedDB in a browser.** `wasm-pack test --headless --chrome` runs
   `idb-tests/` and requires the 8 named in `idb_tests`, then upstream's
   `matrix-sdk-indexeddb` tests (`e2e-encryption,testing`) with the feature
   off, which must give upstream's 97 passed, 0 failed, 3 ignored, and on,
   which must give the same outcome test by test.
   `WASM_BINDGEN_TEST_TIMEOUT` defaults to 900 seconds (a debug build takes
   longer than wasm-bindgen-test's 20).
10. **The browser binding.** `wasm-binding/build.sh` builds the release
    package; `build.sh --upstream` builds upstream's binding with the
    feature off and `export-check.mjs` compares the two; the Node tests
    (`tests/binding.test.mjs`) must give the 28 passing and none failing;
    with Chrome, `tests/browser.mjs` must report its 41 checks (the flow
    with its reload, and the `content`, `stranded`, `future-trap` and
    `store-failure` pages). The result prints the release module's sizes.
    `MATRIX_CRYPTO_SKIP_BROWSER=1` skips only the Chrome test here; the
    build, the export check and the Node tests always run.

The containment step prints the counter split into production and test
lines: test lines are those in upstream files under `tests/` directories or
named `*tests.rs` or `test_helpers.rs`, plus the attributes that ignore an
upstream test with the feature on. The 2,000-line limit is on the total.

### Changing the series

1. Run `./apply.sh` so the clones carry the current series.
2. Edit in `.upstream/matrix-rust-sdk` or `.upstream/matrix-sdk-crypto-wasm`
   and `git commit` there. Amend, reorder, or add commits; one commit is one
   patch. Commit with a neutral identity, as the existing patches do (see
   their `From:` line). If cargo changes `Cargo.lock`, leave the change in
   place. Do not commit it.
3. Run `./regen.sh` (or `./regen.sh sdk`, `./regen.sh wasm`). This rewrites
   `patches/<repo>/` from the commits between the pin and HEAD, and copies
   `Cargo.lock` into `locks/`. An unchanged commit regenerates to an
   identical file. If `locks/sdk.Cargo.lock` changed, re-seed
   `series-tests/Cargo.lock` and `idb-tests/Cargo.lock` from it (copy it
   over each, then run `cargo metadata` there to prune it).
4. Run `./verify.sh`, then commit `patches/` and `locks/` here.

### Rebasing onto a new upstream commit

1. With the clones on the current series, fetch the new commit into the
   clone. In `.upstream/matrix-rust-sdk`, for example:
   ```bash
   git fetch --depth 1 origin <new sha>
   git rebase --onto <new sha> <old sha>
   ```
   Resolve any conflicts there.
2. Put the new SHA in `UPSTREAM`.
3. Let cargo re-resolve `Cargo.lock` with a plain `cargo check` in the clone.
4. Run `./regen.sh` and then `./verify.sh`.
5. Record how long the rebase took (see the tripwires below).

For the wasm binding, move both pins together: the binding's `Cargo.lock`
names the matrix-rust-sdk commit it expects. The next rebase target recorded
by the sizing is matrix-rust-sdk `e80ca8e8f2e1d3de4908219f6a0e34d33fa3d084`.

## Containment

This approach is only worth keeping while it stays small. Any of these
tripwires means the series is **not contained**, and the work must escalate
(see the mission goal file, station S3):

- More than about 2,000 lines change inside upstream files. `verify.sh`
  enforces this.
- Any upstream store schema change or migration. `verify.sh` enforces this
  for the paths it lists. The account, prekey and replay state must ride in
  existing records.
- Rebasing onto one upstream release takes more than about a day. Record it
  in the rebase step.
- The account, session and replay state cannot be committed in one atomic
  transaction on IndexedDB.

The current series changes 1,693 lines inside upstream files: 1,647 in
matrix-rust-sdk and 46 in matrix-sdk-crypto-wasm; 1,567 production lines and
126 test lines. Another 2,257 lines live in `glue/src` outside the upstream
tree, and the browser binding's crate in `wasm-binding/` (S3.7a). S3.7a added
10 (production; its budget was 10): wasm patch 0008, the `rlib` crate type
and the hidden accessor; everything else of the binding is in our tree. S3.6's follow-up added 6 (production; its ceiling was 1,690): the
stored room key requests left unsent and a documentation note (open item
19). S3.6's fix round added 92 (46 production, 46 test; its ceiling was
1,680), from 1,585 (1,505 production, 80 test): 22 for the shared helper's
cross-signing and 24 for the room key provenance unit test, the rest the
refusals' call sites and wasm 0006 and 0007 (see open item 19). S3.6 added 227 (all production, 0017 to 0020; its ceiling was 1,610),
from 1,358 (1,278 production, 80 test); nothing of it went into the glue,
since every refusal is a call site on upstream's private types. S3.5's third round added none net (0016; see open item 19). S3.5's
second round added 38 net (0015 and wasm 0005; see open item
19). S3.5's first round added 716 (623 production, 93 test): 8 for the second claim
(0012), 632 for the responder and the single write (0013) and 110 for the
test helpers (0014), as counted per patch. (Before S3.5 it was 604: 592
production, 12 test.) The IndexedDB tripwire did not fire: the account,
sessions and room keys are committed in one `readwrite` transaction with the
generation check, with no schema change, and `verify.sh` runs that in
headless Chrome (open item 13). S3.4 added 10 production lines net: 0009 moves S3.3's account code into the
glue crate (counter −197), sending adds 38 (0010) and the claims and session
creation 169 (0011). (S3.4's first round, before its review, had 972: 960
production, 12 test. Before S3.4 it was 594: 582 production, 12 test. After
S3.3's first review round it was 550: 538 production, 12 test; before it,
422: 415 production, 7 test. Before S3.3 it was 254: 248 production, 6 test.)
(Before the series' tests moved to `series-tests/` it was 749, about 480 of
them tests.)

## CI

`.github/workflows/matrix-crypto.yml` runs `verify.sh` on `ubuntu-latest`
(x86_64) when this directory or `packages/pqolm/` changes. For the browser
binding it also sets up Node 22 and binaryen `version_133` (checked against
its release sha256); the runner's clang and Google Chrome are used as they
are. It does not gate the deploy and is not part of the gating `CI`
workflow. It clones upstream from GitHub on every run. It caches only
cargo's downloads and its two tools (wasm-pack, and the wasm-bindgen CLI in
`target/tools/`); `target/` itself (about 13 GB, with dependencies built without debug info) is not cached, so each run
builds from cold. Upstream's test counts there are Linux's (see "Upstream
tests by platform"). See `docs/ci.md` for what its runs have proven.

`.github/workflows/chat-crypto-release.yml` checks the checked-in release
(`packages/chat-crypto/release/`) on the same paths: without a build, that
it matches its manifest and this commit's inputs; and, with a build from
cold in the pinned container, that every byte is the same ("The release
build"). Not gating either.
