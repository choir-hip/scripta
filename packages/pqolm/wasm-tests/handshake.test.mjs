// The handshake through the WebAssembly surface, both directions, and the
// section 10 refusals that the surface reaches. Errors are matched exactly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { shipped, kat } from './load.mjs';

const S = shipped();
const K = kat(); // adds kat_sign_object, to make objects that must be refused
const LOW_ORDER = 'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800';
const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '');
const only = (json) => Object.entries(JSON.parse(json))[0];
const NOW = 1765411200n; // the caller's clock, seconds since the Unix epoch
/** The reusable pair's two signed objects: [kem entry, fallback entry]. */
function reusable(bob, now = NOW) {
  const all = Object.entries(JSON.parse(bob.rotate_reusable_keys(now)));
  assert.equal(all.length, 2);
  return [all.find(([k]) => k.startsWith('x.mlkem768:')), all.find(([k]) => k.startsWith('signed_curve25519:'))];
}
/** Both phases: create, then commit. */
const accept = (bob, user, device, keys, content) => bob.commit_inbound(bob.create_inbound(user, device, keys, content));

function devices(W) {
  return { alice: new W.PqAccount('@a:x', 'A'), bob: new W.PqAccount('@b:y', 'B') };
}
/** bob publishes; alice claims and sends the first message. */
function exchange(W, { lastResort = false, fallback = false } = {}) {
  const { alice, bob } = devices(W);
  const pair = lastResort || fallback ? reusable(bob) : null;
  const [, otk] = fallback ? pair[1] : only(bob.generate_one_time_key());
  const [name, kem] = lastResort ? pair[0] : only(bob.generate_kem_prekey(NOW));
  const kid = name.split(':')[1];
  const out = alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(otk), kid, JSON.stringify(kem));
  const content = out.encrypt('room key');
  return { alice, bob, otk, kem, kid, out, content };
}
const refuses = (f, message) => assert.throws(f, (e) => { assert.equal(e.message, message); return true; });

test('names', () => {
  assert.equal(S.algorithm(), 'x.olm-mlkem768.v3');
  assert.equal(S.derivation_label(), 'x.olm-mlkem768.v3 root and chain');
  assert.equal(S.kem_key_algorithm(), 'x.mlkem768');
  assert.equal(S.room_algorithm(), 'x.megolm.v1.aes-sha2.olm-mlkem768');
});

test('round trip, records, and the ratchet, in the shipped build', () => {
  for (const [lastResort, fallback] of [[false, false], [true, false], [false, true], [true, true]]) {
    const { alice, bob, kid, out, content } = exchange(S, { lastResort, fallback });
    const c = JSON.parse(content);
    assert.equal(c.algorithm, 'x.olm-mlkem768.v3');
    assert.equal(c['x.kem'].key_id, kid);
    const held = bob.kem_prekeys_held();
    const pending = bob.create_inbound('@a:x', 'A', alice.device_keys(), content);
    assert.equal(bob.kem_prekeys_held(), held, 'nothing spent before the commit');
    assert.equal(pending.session_id(), out.session_id());
    assert.equal(JSON.parse(pending.record()).kem_key_id, kid);
    const inn = bob.commit_inbound(pending);
    assert.equal(inn.first_plaintext(), 'room key');
    assert.equal(inn.session_id(), out.session_id());
    for (const s of [out, inn]) {
      assert.equal(s.used_last_resort(), lastResort);
      assert.equal(s.used_fallback_key(), fallback);
      const r = JSON.parse(s.record());
      assert.equal(r.algorithm, 'x.olm-mlkem768.v3');
      assert.equal(r.kem_key_id, kid);
    }
    assert.equal(bob.kem_prekeys_held(), held - (lastResort ? 0 : 1));
    const reply = JSON.parse(inn.encrypt('ack'));
    assert.equal(reply.ciphertext[alice.curve25519_key()].type, 1);
    assert.equal(reply['x.kem'], undefined);
    assert.equal(out.decrypt(JSON.stringify(reply)), 'ack');
    assert.equal(inn.decrypt(out.encrypt('after the ratchet')), 'after the ratchet');
  }
});

test('6.1: a device object for another user or device is refused', () => {
  const { alice, bob } = devices(S);
  const [, otk] = only(bob.generate_one_time_key());
  const [name, kem] = only(bob.generate_kem_prekey(NOW));
  const kid = name.split(':')[1];
  refuses(() => alice.create_outbound('@m:y', 'B', bob.device_keys(), JSON.stringify(otk), kid, JSON.stringify(kem)), 'WrongUser');
  refuses(() => alice.create_outbound('@b:y', 'C', bob.device_keys(), JSON.stringify(otk), kid, JSON.stringify(kem)), 'WrongDevice');
});

test('6.2: a device that does not list the algorithm is refused; no classical session instead', () => {
  const { alice, bob } = devices(K);
  const [, otk] = only(bob.generate_one_time_key());
  const [name, kem] = only(bob.generate_kem_prekey(NOW));
  const dk = JSON.parse(bob.device_keys());
  delete dk.signatures;
  for (const algorithms of [['m.olm.v1.curve25519-aes-sha2', 'm.megolm.v1.aes-sha2'], ['x.olm-mlkem768.v2']]) {
    const stock = bob.kat_sign_object(JSON.stringify({ ...dk, algorithms }));
    refuses(() => alice.create_outbound('@b:y', 'B', stock, JSON.stringify(otk), name.split(':')[1], JSON.stringify(kem)), 'AlgorithmNotOffered');
  }
});

test('6.4 to 6.6: altered or foreign signatures are refused', () => {
  const { alice, bob } = devices(S);
  const mallory = new S.PqAccount('@b:y', 'B');
  const [, otk] = only(bob.generate_one_time_key());
  const [[name, kem], [, fb]] = reusable(bob);
  const kid = name.split(':')[1];
  const dk = JSON.parse(bob.device_keys());
  const changed = JSON.stringify({ ...dk, keys: { ...dk.keys, 'curve25519:B': mallory.curve25519_key() } });
  refuses(() => alice.create_outbound('@b:y', 'B', changed, JSON.stringify(otk), kid, JSON.stringify(kem)), 'BadSignature("device keys")');
  const [, motk] = only(mallory.generate_one_time_key());
  refuses(() => alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(motk), kid, JSON.stringify(kem)), 'BadSignature("one-time key")');
  const flipped = { ...kem, key: (kem.key[0] === 'A' ? 'B' : 'A') + kem.key.slice(1) };
  refuses(() => alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(otk), kid, JSON.stringify(flipped)), 'BadSignature("kem prekey")');
  const { fallback, ...stripped } = kem;
  assert.equal(fallback, true);
  refuses(() => alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(otk), kid, JSON.stringify(stripped)), 'BadSignature("kem prekey")');
  // A home cannot strip the fallback mark from the Curve25519 fallback key either.
  const { fallback: mark, ...unmarked } = fb;
  assert.equal(mark, true);
  refuses(() => alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(unmarked), kid, JSON.stringify(kem)), 'BadSignature("one-time key")');
});

test('6.7: a prekey under another id, for another device, or not a prekey, is refused', () => {
  const { alice, bob } = devices(K);
  const [, otk] = only(bob.generate_one_time_key());
  const [name, kem] = only(bob.generate_kem_prekey(NOW));
  refuses(() => alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(otk), 'AAAAAAAAAAA', JSON.stringify(kem)), 'PrekeyFieldMismatch("key_id")');
  refuses(() => alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(otk), name.split(':')[1], JSON.stringify(otk)), 'Malformed("a required string member is missing")');
  const { signatures, ...body } = kem;
  const other = bob.kat_sign_object(JSON.stringify({ ...body, device_id: 'C' }));
  refuses(() => alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(otk), name.split(':')[1], other), 'PrekeyFieldMismatch("device_id")');
  assert.ok(signatures);
});

test('6.8: an encapsulation key failing the modulus check is refused', () => {
  const { alice, bob } = devices(K);
  const [, otk] = only(bob.generate_one_time_key());
  const [name, kem] = only(bob.generate_kem_prekey(NOW));
  const key = Buffer.from(kem.key, 'base64');
  key[0] = 0xff;
  key[1] |= 0x0f;
  const { signatures, ...body } = kem;
  const bad = bob.kat_sign_object(JSON.stringify({ ...body, key: key.toString('base64').replace(/=+$/, '') }));
  refuses(() => alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(otk), name.split(':')[1], bad), 'InvalidKemKey');
  assert.ok(signatures);
});

test('6.9: a low-order one-time key is refused before anything is sent', () => {
  const { alice, bob } = devices(K);
  const [name, kem] = only(bob.generate_kem_prekey(NOW));
  const weak = bob.kat_sign_object(JSON.stringify({ key: b64(LOW_ORDER) }));
  refuses(() => alice.create_outbound('@b:y', 'B', bob.device_keys(), weak, name.split(':')[1], JSON.stringify(kem)), 'NonContributory');
});

test('9.2, 9.3, 9.4, 9.10: refusals at the responder spend nothing', () => {
  const { alice, bob, kid, content } = exchange(S);
  const c = JSON.parse(content);
  const eve = new S.PqAccount('@a:x', 'A');
  refuses(() => bob.create_inbound('@a:x', 'A', eve.device_keys(), content), 'IdentityMismatch');
  const ct = Buffer.from(c['x.kem'].ciphertext, 'base64');
  const short = { ...c, 'x.kem': { ...c['x.kem'], ciphertext: ct.subarray(1).toString('base64').replace(/=+$/, '') } };
  refuses(() => bob.create_inbound('@a:x', 'A', alice.device_keys(), JSON.stringify(short)), 'BadKemCiphertextLength');
  refuses(() => bob.create_inbound('@a:x', 'A', alice.device_keys(), JSON.stringify({ ...c, 'x.kem': { ...c['x.kem'], key_id: 'nope' } })), 'UnknownKemPrekey');
  const flipped = Buffer.from(ct);
  flipped[5] ^= 1;
  const altered = { ...c, 'x.kem': { ...c['x.kem'], ciphertext: flipped.toString('base64').replace(/=+$/, '') } };
  refuses(() => bob.create_inbound('@a:x', 'A', alice.device_keys(), JSON.stringify(altered)), 'FirstMessage');
  refuses(() => bob.create_inbound('@a:x', 'A2', alice.device_keys(), content), 'WrongDevice');
  assert.equal(bob.kem_prekeys_held(), 1, 'nothing spent');
  assert.equal(accept(bob, '@a:x', 'A', alice.device_keys(), content).first_plaintext(), 'room key');
  assert.ok(kid);
});

test('section 9: wrong algorithm and missing x.kem are not processed', () => {
  const { alice, bob, content } = exchange(S);
  const c = JSON.parse(content);
  refuses(() => bob.create_inbound('@a:x', 'A', alice.device_keys(), JSON.stringify({ ...c, algorithm: 'm.olm.v1.curve25519-aes-sha2' })), 'WrongAlgorithm');
  refuses(() => bob.create_inbound('@a:x', 'A', alice.device_keys(), JSON.stringify({ ...c, algorithm: 'x.olm-mlkem768.v2' })), 'WrongAlgorithm');
  const { 'x.kem': _, ...bare } = c;
  refuses(() => bob.create_inbound('@a:x', 'A', alice.device_keys(), JSON.stringify(bare)), 'MissingKem');
  refuses(() => bob.create_inbound('@a:x', 'A', alice.device_keys(), JSON.stringify({ ...c, sender_key: bob.curve25519_key() })), 'IdentityMismatch');
  assert.equal(bob.kem_prekeys_held(), 1);
});

test('replays are refused: one-time keys at 9.4, reusable keys at 9.5', () => {
  const one = exchange(S);
  accept(one.bob, '@a:x', 'A', one.alice.device_keys(), one.content);
  refuses(() => one.bob.create_inbound('@a:x', 'A', one.alice.device_keys(), one.content), 'UnknownKemPrekey');
  const lr = exchange(S, { lastResort: true, fallback: true });
  accept(lr.bob, '@a:x', 'A', lr.alice.device_keys(), lr.content);
  refuses(() => lr.bob.create_inbound('@a:x', 'A', lr.alice.device_keys(), lr.content), 'Replay');
  lr.bob.retire_after_restore(NOW);
  refuses(() => lr.bob.create_inbound('@a:x', 'A', lr.alice.device_keys(), lr.content), 'UnknownKemPrekey');
});

test('two phases: a pending exchange spends nothing until committed, and commits once', () => {
  for (const [lastResort, fallback] of [[false, false], [true, false], [false, true], [true, true]]) {
    const { alice, bob, otk, kem, kid, content } = exchange(S, { lastResort, fallback });
    const held = bob.kem_prekeys_held();
    // A failed write: the pending exchange is freed, and nothing was spent.
    const dropped = bob.create_inbound('@a:x', 'A', alice.device_keys(), content);
    assert.equal(typeof dropped.first_plaintext, 'undefined', 'no plaintext before the commit');
    dropped.free();
    assert.equal(bob.kem_prekeys_held(), held);
    // A second sender's first message to keys of the same kind.
    const carol = new S.PqAccount('@c:x', 'C');
    const [, otk2] = fallback ? [null, otk] : only(bob.generate_one_time_key());
    const [name2, kem2] = lastResort ? [`x.mlkem768:${kid}`, kem] : only(bob.generate_kem_prekey(NOW));
    const kid2 = name2.split(':')[1];
    const other = carol.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(otk2), kid2, JSON.stringify(kem2)).encrypt('other');
    const before = bob.kem_prekeys_held();
    // Three pending from one state: alice's twice and carol's once.
    const first = bob.create_inbound('@a:x', 'A', alice.device_keys(), content);
    const again = bob.create_inbound('@a:x', 'A', alice.device_keys(), content);
    const carols = bob.create_inbound('@c:x', 'C', carol.device_keys(), other);
    assert.equal(bob.commit_inbound(first).first_plaintext(), 'room key');
    refuses(() => bob.commit_inbound(first), 'already committed');
    const after = bob.kem_prekeys_held();
    assert.equal(after, before - (lastResort ? 0 : 1));
    // The same message again is a duplicate, and spends nothing ...
    refuses(() => bob.commit_inbound(again), lastResort ? 'Replay' : 'UnknownKemPrekey');
    assert.equal(bob.kem_prekeys_held(), after);
    assert.equal(again.session_id().length > 0, true, 'a refused pending value is kept');
    // ... and a different message read from the same state still goes through.
    assert.equal(bob.commit_inbound(carols).first_plaintext(), 'other', `LR=${lastResort} FB=${fallback}`);
    refuses(() => bob.create_inbound('@a:x', 'A', alice.device_keys(), content), lastResort ? 'Replay' : 'UnknownKemPrekey');
  }
});

test('section 11: the reusable pair is made, replaced and retired together', () => {
  const { alice, bob } = devices(S);
  const [[kid1, kem1], [, fb1]] = reusable(bob, NOW);
  assert.equal(kem1.fallback, true);
  assert.equal(fb1.fallback, true);
  assert.equal(bob.kem_prekeys_held(), 1);
  const [[name2, kem2], [, fb2]] = reusable(bob, NOW + 86400n);
  assert.notEqual(name2, kid1);
  assert.equal(bob.kem_prekeys_held(), 2, 'the previous pair is kept for its grace');
  // A first message to the second pair, sent before two more rotations.
  const out = alice.create_outbound('@b:y', 'B', bob.device_keys(), JSON.stringify(fb2), name2.split(':')[1], JSON.stringify(kem2));
  const content = out.encrypt('in flight');
  reusable(bob, NOW + 2n * 86400n);
  assert.equal(bob.kem_prekeys_held(), 2);
  assert.equal(accept(bob, '@a:x', 'A', alice.device_keys(), content).first_plaintext(), 'in flight', 'in its grace period');
  reusable(bob, NOW + 3n * 86400n);
  assert.equal(bob.kem_prekeys_held(), 2, 'at most two: the oldest went at once');
  const fresh = Object.keys(JSON.parse(bob.retire_after_restore(NOW + 4n * 86400n)));
  assert.equal(fresh.length, 2);
  assert.equal(bob.kem_prekeys_held(), 1, 'after a restore: both pairs gone, one new');
  assert.equal(bob.retire_kem_prekey(fresh.find((k) => k.startsWith('x.mlkem768:')).split(':')[1]), false, 'a last-resort prekey is not removed alone');
});
