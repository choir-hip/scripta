# Staged identity reset: why it left the port, and what it needs

Status: design note. Nothing here is implemented. The port offers no
identity reset (README, "What the port does not offer, and why").

An identity reset replaces a user's cross-signing identity (master,
self-signing and user-signing keys) with a new one. It is the only way on
for a person who has lost every device: no device holds the old private
keys, so no device can be verified the ordinary way.

Earlier review rounds of this package built a reset into the driver: the
new identity was made inside the live machine (the binding's
`bootstrapCrossSigning(true)`), uploaded with interactive auth, and held
as "pending" until the server accepted it, with a policy table that
limited the port meanwhile. Each review found another way the pending
state was unsound. Round 6 removed it. This note records what was found,
why it cannot be fixed from the driver, and what a sound design needs.

## The six failure modes

The first four were observed with the real binding against the test
homeserver (`test/probes.test.ts` up to commit cc4ef9e4; those probes were
removed with the reset). The fifth was established by review of the
allowed methods and a scripted model of the machine, not observed on the
binding. The sixth was observed in earlier rounds.

1. **Room keys from trusted senders lost.** With a reset pending (the
   backend refused its upload), room keys from a verified contact and from
   our own verified second device arrived in a sync that reported
   `roomKeys: 0, undecryptable: 0, possiblyProcessed: 0, dropped: 0`. The
   binding's hold on to-device keys from untrusted devices (patch 0020,
   "accept from trusted devices only") kept them for 60 s, because both
   senders now failed the trust check: their trust was computed against
   the new, unaccepted identity. After 62 s: `undecryptableToDevice: 2`,
   and the messages read `missing-key` for good. Neither abandoning nor
   finishing the reset brought them back. Controls: a pinned (not
   verified) contact's key arrived; with no reset, and with a genuine reset
   by the contact, the key arrived.
2. **Verifications of others withdrawn.** During a pending reset,
   `identityState(contact)` went from `verified` to `changed`, with
   `previousMasterKey === masterKey`, and an `identity-changed` event
   fired. After abandoning, it still read `changed`, while our own
   identity read `own`, not verified, `hasMaster: false`. The prompt asks
   the person to accept a change that did not happen, and accepting it
   withdraws a verification that is still valid; a single-device user
   cannot restore it.
3. **Messages nobody can read.** With no reset pending, after a first
   bootstrap whose upload failed (or an abandoned first identity), the
   status read `needs-bootstrap` with `hasMaster: true` and
   `ownIdentityVerified: true`. `encryptRoomEvent` answered ok, and the
   recipient could never read the message.
4. **Signatures with keys the server never held.** In the same state, SAS
   with another user completed and uploaded a signature made with a
   user-signing key the server never held.
5. **Allowed reads killed the reset** (review and a scripted model, not
   the binding). Methods the pending policy allowed can make own-keys
   queries on their own, and the machine's processing of the answer
   (which shows the old identity) would undo a reset at its signing-keys
   stage: `decryptRoomEvent` of a message from our own other
   device, and `receiveSync`'s re-feed of a verification request.
6. **The machine drops or moves on its own.** The machine discards a
   reset's private keys when it processes an own-keys answer that shows
   the old identity (`keys-lost`). And the library moves the machine to
   the new identity the moment a reset starts, before the server has
   accepted it.

Points 3 and 4 do not need a reset: they are an identity the server does
not hold, whatever made it. The driver now closes them generally (README,
"The device acts only on an identity the server holds"), and the probes
of that section show them closed with the real binding.

## Why a pending reset inside the live machine cannot be sound

The live machine is the only place that computes trust, shares and
accepts room keys, answers verification, and processes key queries. Once
`bootstrapCrossSigning(true)` returns, that machine *is* the new identity,
locally, before anyone else agrees:

- Trust it computes from then on (whom to accept room keys from, whose
  identity changed, which devices to share with) runs against an identity
  nobody else has. Failure modes 1 and 2 are this, and they happen inside
  the binding's own sync processing, which the driver cannot pause without
  pausing receiving.
- The machine reacts to own-keys answers on its own (5 and 6). Every
  method that touches the network or a sync can bring one. The driver can
  refuse methods, but it cannot stop the machine from querying, and an
  answer it withholds leaves the machine's view of other devices stale.
- Going back is not offered: the binding has no call to return the
  machine to the server's identity while keeping the device. The pending
  design's "abandon" depended on the machine discarding the new keys when
  it saw the old identity, which is failure mode 6 used on purpose, and
  did not undo 1 or 2.

A gate in the driver can stop *the caller* from acting on an unaccepted
identity (it does now, for a first identity). It cannot stop *the
machine*, and with a reset the machine had a working, verified identity
before it started; that identity is what the pending state breaks.

## A staged design

The new identity must be made **outside** the live machine and adopted by
it only after the server holds it.

1. **Generate.** A separate, short-lived object (not the live machine, not
   its store) makes a new master, self-signing and user-signing key pair
   and returns: the public keys, the signing-keys upload body (master
   signed by the device), and an opaque sealed handle to the private keys.
   The live machine keeps its current identity and keeps receiving.
2. **Persist the stage.** The driver records the new public master key and
   the sealed handle before anything is sent, so a stop after the upload
   is recognised (the server holds a master key the machine does not, and
   it matches the record).
3. **Upload** the signing keys with interactive auth (the backend's
   approval and its limit of resets a day stay in the transport).
4. **On acceptance, adopt.** The driver reads the server's identity and,
   only when it is the staged master, gives the machine the own-keys
   answer, so the machine learns the new public identity the ordinary way
   (as it would after a reset made by another device), then hands the
   machine the staged private keys, which it accepts only when they match
   the public identity it now holds, and finally signs its own device and
   uploads that signature.
5. **Crash between acceptance and adoption.** If the staged handle is lost
   (a stop, storage cleared) after the server accepted the new identity,
   the device holds neither identity's private keys: this costs one more
   reset. The record of step 2 makes this detectable and reportable; it
   does not make it free. No state is unsound meanwhile: until adoption
   the machine holds the old identity (or none), and the general gate
   applies.

During steps 1 to 3 nothing changes for the machine: trust, receiving and
verifications run against the identity the server still holds. A failed
or refused upload costs nothing but the staged record, which is deleted.

### What the binding must offer

- A call to generate an identity outside the machine, returning public
  keys, the upload body and a sealed private-key handle (sealed under a key
  the machine's store holds, so JavaScript carries it without reading it).
- A call on the machine to import that handle, refusing it unless its
  public master key equals the identity the machine has learned from the
  server.
- Both as members of the binding surface `test/architecture.test.ts`
  lists, so nothing else becomes reachable.

### What the binding must not expose to JavaScript

- The private keys in any readable form: the handle is opaque and sealed.
- A way to set the machine's identity to keys the server has not been
  seen to hold (the import refuses a mismatch; there is no "adopt now").
- `bootstrapCrossSigning(true)` on the live machine. The package's
  architecture test already forbids calling it with anything but `false`.

These are binding changes, which this package does not make (the patch
series and binding crate are out of its scope).

## Open questions

- **Can the library adopt keys made elsewhere?** Whether the crypto
  library at the pinned upstream commit can take externally generated
  cross-signing private keys into a machine at all, and only after it has
  learned the matching public identity from the server, is not known. Its
  secret import path is for keys whose public half is already the
  server's; whether it can be used, or must be extended, needs reading the
  pinned source.
- **Lines inside upstream.** If adoption needs code inside upstream files,
  it counts against the series' 2,000-line containment limit, of which
  1,693 lines are used (`packages/matrix-crypto/README.md`). Whether the
  generator and the import can live in the glue crate or the binding's own
  wrapper instead decides whether the limit holds.
- **The staged keys at rest.** A generator separate from the live machine
  has no store of its own. Between generation and adoption the private
  keys must survive a reload, sealed so that JavaScript carries them
  without reading them. Under which key, kept where, without the
  machine's store (or with it, without giving the live machine the keys
  early), is open.
- **A crash between acceptance and adoption.** The server holds the new
  identity and the device lost the staged keys: no device holds the
  private keys, so the person is where they started and needs another
  reset (one of the backend's three a day). Whether the staged handle can
  be made durable enough that this needs a loss of storage, not just a
  stop, and how the client tells the person, is open.

## Until then

A person who has lost every device cannot recover the account's chat
identity from this client. They can still sign in and make a new device,
but `bootstrapCrossSigning` answers `identity-exists` and no device
remains to verify it from, so the device stays unverified: contacts see
an unsigned device, and room keys shared only with signed devices do not
reach it. Clients should say this plainly at that point rather than offer
a way that does not exist.
