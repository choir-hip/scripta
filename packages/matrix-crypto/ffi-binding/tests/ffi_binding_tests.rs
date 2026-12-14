use std::{
    collections::BTreeMap,
    fs,
    path::Path,
    process::Command,
};

use hybrid_crypto_ffi::{
    FfiCryptoError, HybridCryptoClient, hybrid_destroy_store, hybrid_nse_decrypt_room_event,
    hybrid_room_algorithm,
};
use serde_json::{Map, Value, json};
use tempfile::TempDir;

#[derive(Default)]
struct MiniHomeserver {
    device_keys: BTreeMap<String, BTreeMap<String, Value>>,
    one_time_keys: BTreeMap<String, BTreeMap<String, BTreeMap<String, Value>>>,
    fallback_keys: BTreeMap<String, BTreeMap<String, BTreeMap<String, Value>>>,
    master_keys: BTreeMap<String, Value>,
    self_signing_keys: BTreeMap<String, Value>,
    user_signing_keys: BTreeMap<String, Value>,
    inbox: BTreeMap<(String, String), Vec<Value>>,
}

impl MiniHomeserver {
    fn counts(&self, user: &str, device: &str) -> BTreeMap<String, u64> {
        let mut counts = BTreeMap::new();
        if let Some(otks) = self
            .one_time_keys
            .get(user)
            .and_then(|d| d.get(device))
        {
            for key_id in otks.keys() {
                if let Some((alg, _)) = key_id.split_once(':') {
                    *counts.entry(alg.to_owned()).or_insert(0) += 1;
                }
            }
        }
        counts
    }

    fn unused_fallback(&self, user: &str, device: &str) -> Vec<String> {
        self.fallback_keys
            .get(user)
            .and_then(|d| d.get(device))
            .map(|m| {
                m.keys()
                    .filter_map(|k| k.split_once(':').map(|(a, _)| a.to_owned()))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn handle(&mut self, sender_user: &str, sender_device: &str, req: &Value) -> String {
        let kind = req["kind"].as_str().unwrap_or("");
        let body_str = req["body"].as_str().unwrap_or("{}");
        let body: Value = serde_json::from_str(body_str).expect("valid request body json");
        match kind {
            "keys-upload" => {
                if let Some(dk) = body.get("device_keys").filter(|v| !v.is_null()) {
                    self.device_keys
                        .entry(sender_user.to_owned())
                        .or_default()
                        .insert(sender_device.to_owned(), dk.clone());
                }
                if let Some(otks) = body.get("one_time_keys").and_then(Value::as_object) {
                    let entry = self
                        .one_time_keys
                        .entry(sender_user.to_owned())
                        .or_default()
                        .entry(sender_device.to_owned())
                        .or_default();
                    for (k, v) in otks {
                        entry.insert(k.clone(), v.clone());
                    }
                }
                if let Some(fbs) = body.get("fallback_keys").and_then(Value::as_object) {
                    let entry = self
                        .fallback_keys
                        .entry(sender_user.to_owned())
                        .or_default()
                        .entry(sender_device.to_owned())
                        .or_default();
                    for (k, v) in fbs {
                        entry.insert(k.clone(), v.clone());
                    }
                }
                json!({ "one_time_key_counts": self.counts(sender_user, sender_device) }).to_string()
            }
            "signing-keys-upload" => {
                if let Some(m) = body.get("master_key") {
                    self.master_keys.insert(sender_user.to_owned(), m.clone());
                }
                if let Some(s) = body.get("self_signing_key") {
                    self.self_signing_keys.insert(sender_user.to_owned(), s.clone());
                }
                if let Some(u) = body.get("user_signing_key") {
                    self.user_signing_keys.insert(sender_user.to_owned(), u.clone());
                }
                "{}".to_owned()
            }
            "signature-upload" => {
                if let Some(obj) = body.as_object() {
                    for (user, keys_map) in obj {
                        if let Some(km) = keys_map.as_object() {
                            for (key_id, signed_obj) in km {
                                if let Some(sigs) = signed_obj.get("signatures").and_then(Value::as_object) {
                                    if let Some(dk) = self
                                        .device_keys
                                        .get_mut(user)
                                        .and_then(|d| d.get_mut(key_id))
                                    {
                                        merge_signatures(dk, sigs);
                                    }
                                    if let Some(mk) = self.master_keys.get_mut(user) {
                                        if mk
                                            .get("keys")
                                            .and_then(Value::as_object)
                                            .is_some_and(|k| k.contains_key(key_id))
                                        {
                                            merge_signatures(mk, sigs);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                json!({ "failures": {} }).to_string()
            }
            "keys-query" => {
                let mut dk_out = Map::new();
                let mut mk_out = Map::new();
                let mut ssk_out = Map::new();
                let mut usk_out = Map::new();
                if let Some(wanted) = body.get("device_keys").and_then(Value::as_object) {
                    for user in wanted.keys() {
                        if let Some(devs) = self.device_keys.get(user) {
                            let mut dev_map = Map::new();
                            for (d, val) in devs {
                                dev_map.insert(d.clone(), val.clone());
                            }
                            dk_out.insert(user.clone(), Value::Object(dev_map));
                        }
                        if let Some(mk) = self.master_keys.get(user) {
                            mk_out.insert(user.clone(), mk.clone());
                        }
                        if let Some(ssk) = self.self_signing_keys.get(user) {
                            ssk_out.insert(user.clone(), ssk.clone());
                        }
                        if user == sender_user {
                            if let Some(usk) = self.user_signing_keys.get(user) {
                                usk_out.insert(user.clone(), usk.clone());
                            }
                        }
                    }
                }
                json!({
                    "device_keys": dk_out,
                    "master_keys": mk_out,
                    "self_signing_keys": ssk_out,
                    "user_signing_keys": usk_out,
                })
                .to_string()
            }
            "keys-claim" => {
                let mut claimed = Map::new();
                if let Some(otk_req) = body.get("one_time_keys").and_then(Value::as_object) {
                    for (user, devs) in otk_req {
                        let mut user_map = Map::new();
                        if let Some(dev_obj) = devs.as_object() {
                            for (dev, alg_val) in dev_obj {
                                let alg = alg_val.as_str().unwrap_or("");
                                let mut dev_map = Map::new();
                                let prefix = format!("{alg}:");
                                let found = self
                                    .one_time_keys
                                    .get_mut(user)
                                    .and_then(|d| d.get_mut(dev))
                                    .and_then(|keys| {
                                        let k = keys.keys().find(|k| k.starts_with(&prefix))?.clone();
                                        keys.remove(&k).map(|v| (k, v))
                                    });
                                if let Some((k, v)) = found {
                                    dev_map.insert(k, v);
                                }
                                user_map.insert(dev.clone(), Value::Object(dev_map));
                            }
                        }
                        claimed.insert(user.clone(), Value::Object(user_map));
                    }
                }
                json!({ "one_time_keys": claimed }).to_string()
            }
            "to-device" => {
                let event_type = req["eventType"].as_str().unwrap_or("");
                if let Some(messages) = body.get("messages").and_then(Value::as_object) {
                    for (user, devs) in messages {
                        if let Some(dev_obj) = devs.as_object() {
                            for (dev, content) in dev_obj {
                                self.inbox
                                    .entry((user.clone(), dev.clone()))
                                    .or_default()
                                    .push(json!({
                                        "sender": sender_user,
                                        "type": event_type,
                                        "content": content,
                                    }));
                            }
                        }
                    }
                }
                "{}".to_owned()
            }
            other => panic!("unexpected outgoing request kind: {other}"),
        }
    }

    fn take_inbox(&mut self, user: &str, device: &str) -> Vec<Value> {
        self.inbox
            .remove(&(user.to_owned(), device.to_owned()))
            .unwrap_or_default()
    }
}

fn merge_signatures(target: &mut Value, sigs: &Map<String, Value>) {
    let Some(obj) = target.as_object_mut() else {
        return;
    };
    let sig_entry = obj
        .entry("signatures")
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(sig_map) = sig_entry.as_object_mut() else {
        return;
    };
    for (signer, key_sigs) in sigs {
        let signer_entry = sig_map
            .entry(signer.clone())
            .or_insert_with(|| Value::Object(Map::new()));
        if let (Some(dst), Some(src)) = (signer_entry.as_object_mut(), key_sigs.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
    }
}

fn client_ids(c: &HybridCryptoClient) -> (String, String) {
    let id: Value = serde_json::from_str(&c.identity_json().expect("identity_json")).unwrap();
    (
        id["userId"].as_str().unwrap().to_owned(),
        id["deviceId"].as_str().unwrap().to_owned(),
    )
}

fn flush(hs: &mut MiniHomeserver, c: &HybridCryptoClient) {
    let (user, dev) = client_ids(c);
    loop {
        let reqs_json = c.outgoing_requests_json().expect("outgoing_requests_json");
        let reqs: Vec<Value> = serde_json::from_str(&reqs_json).unwrap();
        if reqs.is_empty() {
            break;
        }
        for req in reqs {
            let resp = hs.handle(&user, &dev, &req);
            if let Some(id) = req["id"].as_str() {
                let kind = req["kind"].as_str().unwrap();
                c.mark_request_as_sent(id.to_owned(), kind.to_owned(), resp)
                    .expect("mark_request_as_sent");
            }
        }
    }
}

fn sync_client(hs: &mut MiniHomeserver, c: &HybridCryptoClient, changed: Vec<String>) {
    let (user, dev) = client_ids(c);
    let to_device = hs.take_inbox(&user, &dev);
    let counts = hs.counts(&user, &dev);
    let unused_fallback = hs.unused_fallback(&user, &dev);
    let input = json!({
        "toDevice": to_device,
        "changed": changed,
        "left": [],
        "counts": counts,
        "unusedFallback": unused_fallback,
    });
    c.receive_sync_changes(input.to_string())
        .expect("receive_sync_changes");
    flush(hs, c);
}

fn bootstrap_and_flush(hs: &mut MiniHomeserver, c: &HybridCryptoClient) {
    let (user, dev) = client_ids(c);
    let boot_json = c
        .bootstrap_cross_signing()
        .expect("bootstrap_cross_signing");
    let boot: Value = serde_json::from_str(&boot_json).unwrap();
    if let Some(up) = boot.get("keysUpload").filter(|v| !v.is_null()) {
        let resp = hs.handle(&user, &dev, up);
        c.mark_request_as_sent(
            up["id"].as_str().unwrap().to_owned(),
            up["kind"].as_str().unwrap().to_owned(),
            resp,
        )
        .expect("mark keysUpload");
    }
    let _ = hs.handle(&user, &dev, &boot["signingKeys"]);
    let sig_req = &boot["signatures"];
    let sig_resp = hs.handle(&user, &dev, sig_req);
    if let Some(id) = sig_req["id"].as_str() {
        c.mark_request_as_sent(
            id.to_owned(),
            sig_req["kind"].as_str().unwrap().to_owned(),
            sig_resp,
        )
        .expect("mark sigUpload");
    }
    flush(hs, c);
}

fn claim_missing(hs: &mut MiniHomeserver, c: &HybridCryptoClient, users: Vec<String>) {
    let (user, dev) = client_ids(c);
    while let Some(claim_json) = c
        .get_missing_sessions_json(users.clone())
        .expect("get_missing_sessions_json")
    {
        let claim: Value = serde_json::from_str(&claim_json).unwrap();
        let resp = hs.handle(&user, &dev, &claim);
        c.mark_request_as_sent(
            claim["id"].as_str().unwrap().to_owned(),
            claim["kind"].as_str().unwrap().to_owned(),
            resp,
        )
        .expect("mark claim");
    }
}

fn share_and_flush(
    hs: &mut MiniHomeserver,
    c: &HybridCryptoClient,
    room_id: &str,
    users: Vec<String>,
) {
    let (user, dev) = client_ids(c);
    let reqs_json = c
        .share_room_key(room_id.to_owned(), users, None)
        .expect("share_room_key");
    let reqs: Vec<Value> = serde_json::from_str(&reqs_json).unwrap();
    for req in reqs {
        let resp = hs.handle(&user, &dev, &req);
        c.mark_request_as_sent(
            req["id"].as_str().unwrap().to_owned(),
            req["kind"].as_str().unwrap().to_owned(),
            resp,
        )
        .expect("mark share");
    }
}

fn wrap_encrypted_event(event_id: &str, sender: &str, content_json: &str) -> String {
    let content: Value = serde_json::from_str(content_json).unwrap();
    json!({
        "event_id": event_id,
        "sender": sender,
        "origin_server_ts": 1_700_000_000_000u64,
        "type": "m.room.encrypted",
        "content": content,
    })
    .to_string()
}

#[test]
fn ffi_client_full_hybrid_roundtrip_and_refusals() {
    assert_eq!(hybrid_room_algorithm(), "x.megolm.v1.aes-sha2.olm-mlkem768");

    let dir = TempDir::new().expect("tempdir");
    let store_a = dir.path().join("alice").to_string_lossy().into_owned();
    let store_b = dir.path().join("bob").to_string_lossy().into_owned();
    let room_id = "!ffi-room:home.test";

    let mut hs = MiniHomeserver::default();

    let alice = HybridCryptoClient::open(
        store_a.clone(),
        "@alice:home.test".to_owned(),
        "ALICE1".to_owned(),
        Some("alice-secret-pass".to_owned()),
    )
    .expect("open alice");
    let bob = HybridCryptoClient::open(
        store_b.clone(),
        "@bob:home.test".to_owned(),
        "BOB1".to_owned(),
        Some("bob-secret-pass".to_owned()),
    )
    .expect("open bob");

    // KV roundtrip & sentinel presence
    assert_eq!(
        alice.kv_get("hybrid.store_ready".to_owned()).unwrap(),
        Some(b"1".to_vec())
    );
    alice.kv_set("driver:token".to_owned(), b"s123".to_vec()).unwrap();
    assert_eq!(
        alice.kv_get("driver:token".to_owned()).unwrap(),
        Some(b"s123".to_vec())
    );
    assert_eq!(
        alice.kv_keys_with_prefix("driver:".to_owned()).unwrap(),
        vec!["driver:token"]
    );
    alice.kv_delete("driver:token".to_owned()).unwrap();
    assert_eq!(alice.kv_get("driver:token".to_owned()).unwrap(), None);

    sync_client(&mut hs, &alice, vec![]);
    sync_client(&mut hs, &bob, vec![]);
    bootstrap_and_flush(&mut hs, &alice);
    bootstrap_and_flush(&mut hs, &bob);

    alice
        .update_tracked_users(vec!["@bob:home.test".to_owned()])
        .unwrap();
    flush(&mut hs, &alice);
    claim_missing(&mut hs, &alice, vec!["@bob:home.test".to_owned()]);

    // Checked encrypt refuses before room encryption is set
    let before_enc = alice.encrypt_room_event(
        room_id.to_owned(),
        "m.room.message".to_owned(),
        r#"{"body":"too early"}"#.to_owned(),
    );
    assert!(
        matches!(before_enc, Err(FfiCryptoError::UnencryptedRoom { .. })),
        "expected UnencryptedRoom, got: {before_enc:?}"
    );

    alice
        .set_room_encryption(room_id.to_owned(), None)
        .expect("set_room_encryption");
    let settings_json = alice
        .get_room_encryption_json(room_id.to_owned())
        .unwrap()
        .expect("room encryption settings");
    let settings_val: Value = serde_json::from_str(&settings_json).unwrap();
    assert_eq!(settings_val["algorithm"], hybrid_room_algorithm());

    // Checked encrypt refuses before share_room_key
    let before_share = alice.encrypt_room_event(
        room_id.to_owned(),
        "m.room.message".to_owned(),
        r#"{"body":"unshared"}"#.to_owned(),
    );
    assert!(
        matches!(before_share, Err(FfiCryptoError::UnsharedRoom { .. })),
        "expected UnsharedRoom, got: {before_share:?}"
    );

    // Share room key & encrypt
    share_and_flush(&mut hs, &alice, room_id, vec!["@bob:home.test".to_owned()]);
    let cipher0 = alice
        .encrypt_room_event(
            room_id.to_owned(),
            "m.room.message".to_owned(),
            r#"{"msgtype":"m.text","body":"hello hybrid ffi"}"#.to_owned(),
        )
        .expect("encrypt_room_event");

    // Bob syncs twice (keys query + release) and decrypts
    sync_client(&mut hs, &bob, vec![]);
    sync_client(&mut hs, &bob, vec![]);
    let wrapped0 = wrap_encrypted_event("$ev0", "@alice:home.test", &cipher0);
    let dec0_json = bob
        .decrypt_room_event(room_id.to_owned(), wrapped0)
        .expect("bob decrypt");
    let dec0: Value = serde_json::from_str(&dec0_json).unwrap();
    assert_eq!(dec0["algorithm"], hybrid_room_algorithm());
    assert_eq!(dec0["messageIndex"], 0);
    assert_eq!(dec0["event"]["content"]["body"], "hello hybrid ffi");

    // Classical Megolm event must be refused with AlgorithmRefused
    let classical_event = json!({
        "event_id": "$classical",
        "sender": "@alice:home.test",
        "type": "m.room.encrypted",
        "content": { "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "abc" }
    })
    .to_string();
    let refused = bob.decrypt_room_event(room_id.to_owned(), classical_event);
    assert!(
        matches!(refused, Err(FfiCryptoError::AlgorithmRefused { .. })),
        "expected AlgorithmRefused, got: {refused:?}"
    );

    // Classical Olm to-device event is not decrypted by hybrid receive_sync_changes
    let bob_id: Value = serde_json::from_str(&bob.identity_json().unwrap()).unwrap();
    let bob_c25519 = bob_id["identityKeys"]["curve25519"].as_str().unwrap();
    let alice_id: Value = serde_json::from_str(&alice.identity_json().unwrap()).unwrap();
    let alice_c25519 = alice_id["identityKeys"]["curve25519"].as_str().unwrap();
    let classical_to_device = json!({
        "toDevice": [{
            "sender": "@alice:home.test",
            "type": "m.room.encrypted",
            "content": {
                "algorithm": "m.olm.v1.curve25519-aes-sha2",
                "sender_key": alice_c25519,
                "ciphertext": {
                    bob_c25519: {
                        "type": 0,
                        "body": "AwAAAA"
                    }
                }
            }
        }],
        "changed": [],
        "left": [],
        "counts": {},
    })
    .to_string();
    let processed_td: Vec<Value> = serde_json::from_str(
        &bob.receive_sync_changes(classical_to_device).unwrap(),
    )
    .unwrap();
    assert_eq!(processed_td.len(), 1);
    assert!(
        matches!(processed_td[0]["kind"].as_str(), Some("undecryptable" | "invalid")),
        "classical Olm to-device must never decrypt: {:?}",
        processed_td[0]
    );

    // Key rotation via discard_room_key
    assert!(alice.discard_room_key(room_id.to_owned()).unwrap());
    let blocked_after_discard = alice.encrypt_room_event(
        room_id.to_owned(),
        "m.room.message".to_owned(),
        r#"{"body":"after discard"}"#.to_owned(),
    );
    assert!(
        matches!(blocked_after_discard, Err(FfiCryptoError::UnsharedRoom { .. })),
        "expected UnsharedRoom after discard"
    );

    share_and_flush(&mut hs, &alice, room_id, vec!["@bob:home.test".to_owned()]);
    let cipher1 = alice
        .encrypt_room_event(
            room_id.to_owned(),
            "m.room.message".to_owned(),
            r#"{"msgtype":"m.text","body":"rotated message"}"#.to_owned(),
        )
        .expect("encrypt after rotation");
    sync_client(&mut hs, &bob, vec![]);
    let wrapped1 = wrap_encrypted_event("$ev1", "@alice:home.test", &cipher1);
    let dec1: Value = serde_json::from_str(
        &bob.decrypt_room_event(room_id.to_owned(), wrapped1)
            .expect("decrypt rotated"),
    )
    .unwrap();
    assert_ne!(dec1["sessionId"], dec0["sessionId"]);
    assert_eq!(dec1["messageIndex"], 0);
    assert_eq!(dec1["event"]["content"]["body"], "rotated message");

    // Prekey health & retire_after_restore
    let health: Value = serde_json::from_str(&alice.prekey_health_json().unwrap()).unwrap();
    assert_eq!(health["needsRetirement"], false);
    assert!(
        matches!(alice.retire_after_restore(false), Err(FfiCryptoError::CryptoFailed { .. })),
        "retire_after_restore(false) must refuse when not needed"
    );
    alice.retire_after_restore(true).expect("forced retire_after_restore");

    // Room key counts
    let counts_a: Value = serde_json::from_str(&alice.room_key_counts_json().unwrap()).unwrap();
    assert_eq!(counts_a["total"], 2);
    assert_eq!(counts_a["backedUp"], 0);

    // Refuses destroy while open
    assert!(matches!(
        hybrid_destroy_store(store_a.clone()),
        Err(FfiCryptoError::StoreUnavailable { .. })
    ));

    // Close and verify Closed error + wrong passphrase refusal
    alice.close().unwrap();
    assert!(matches!(alice.identity_json(), Err(FfiCryptoError::Closed { .. })));

    let wrong = HybridCryptoClient::open(
        store_a.clone(),
        "@alice:home.test".to_owned(),
        "ALICE1".to_owned(),
        Some("wrong-passphrase".to_owned()),
    );
    match wrong {
        Err(FfiCryptoError::WrongPassphrase { message }) => {
            assert!(!message.contains("wrong-passphrase"));
            assert!(!message.contains("alice-secret-pass"));
        }
        other => panic!("expected WrongPassphrase, got: {:?}", other.err()),
    }

    bob.close().unwrap();
    hybrid_destroy_store(store_a.clone()).unwrap();
    hybrid_destroy_store(store_b.clone()).unwrap();
    assert!(!Path::new(&store_a).exists());
    assert!(!Path::new(&store_b).exists());
}

#[test]
fn nse_two_process_concurrent_decrypt_and_lock_enforcement() {
    let dir = TempDir::new().expect("tempdir");
    let store_a = dir.path().join("alice").to_string_lossy().into_owned();
    let store_b = dir.path().join("bob").to_string_lossy().into_owned();
    let uninit_store = dir.path().join("uninitialized").to_string_lossy().into_owned();
    let room_id = "!two-proc-room:home.test";
    let unshared_room_id = "!missing-key-room:home.test";

    let mut hs = MiniHomeserver::default();
    let alice = HybridCryptoClient::open(
        store_a.clone(),
        "@alice:home.test".to_owned(),
        "ALICE1".to_owned(),
        Some("pass-a".to_owned()),
    )
    .expect("open alice");
    let bob = HybridCryptoClient::open(
        store_b.clone(),
        "@bob:home.test".to_owned(),
        "BOB1".to_owned(),
        Some("pass-b".to_owned()),
    )
    .expect("open bob");

    sync_client(&mut hs, &alice, vec![]);
    sync_client(&mut hs, &bob, vec![]);
    bootstrap_and_flush(&mut hs, &alice);
    bootstrap_and_flush(&mut hs, &bob);

    alice
        .update_tracked_users(vec!["@bob:home.test".to_owned()])
        .unwrap();
    flush(&mut hs, &alice);
    claim_missing(&mut hs, &alice, vec!["@bob:home.test".to_owned()]);

    alice.set_room_encryption(room_id.to_owned(), None).unwrap();
    share_and_flush(&mut hs, &alice, room_id, vec!["@bob:home.test".to_owned()]);

    let cipher_committed = alice
        .encrypt_room_event(
            room_id.to_owned(),
            "m.room.message".to_owned(),
            r#"{"msgtype":"m.text","body":"hello from process A"}"#.to_owned(),
        )
        .expect("encrypt committed event");
    let event_committed = wrap_encrypted_event("$committed", "@alice:home.test", &cipher_committed);

    // Also create an encrypted event in another room whose key Bob has NOT received yet
    alice
        .set_room_encryption(unshared_room_id.to_owned(), None)
        .unwrap();
    share_and_flush(
        &mut hs,
        &alice,
        unshared_room_id,
        vec!["@alice:home.test".to_owned()],
    );
    let cipher_unshared = alice
        .encrypt_room_event(
            unshared_room_id.to_owned(),
            "m.room.message".to_owned(),
            r#"{"msgtype":"m.text","body":"secret not for bob yet"}"#.to_owned(),
        )
        .expect("encrypt unshared");
    let event_unshared = wrap_encrypted_event("$unshared", "@alice:home.test", &cipher_unshared);

    // Bob syncs twice so the room key for `room_id` is committed to Bob's SQLite store,
    // AND Bob keeps `HybridCryptoClient` OPEN holding `StoreLock` (simulating active Process A)!
    sync_client(&mut hs, &bob, vec![]);
    sync_client(&mut hs, &bob, vec![]);
    bob.kv_set("app:active".to_owned(), b"yes".to_vec()).unwrap();

    let exe = std::env::current_exe().expect("current_exe");

    // Child 1: Process B attempts HybridCryptoClient::open while Bob holds StoreLock -> MUST fail StoreUnavailable
    let out_lock = Command::new(&exe)
        .args(["--exact", "two_process_child_entrypoint", "--nocapture"])
        .env("HYBRID_FFI_CHILD_ROLE", "open_writer_expect_locked")
        .env("HYBRID_FFI_STORE_DIR", &store_b)
        .env("HYBRID_FFI_USER_ID", "@bob:home.test")
        .env("HYBRID_FFI_DEVICE_ID", "BOB1")
        .env("HYBRID_FFI_PASSPHRASE", "pass-b")
        .output()
        .expect("spawn child 1");
    assert!(
        out_lock.status.success(),
        "child 1 failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out_lock.stdout),
        String::from_utf8_lossy(&out_lock.stderr)
    );

    // Process A actively encrypts/syncs while Process B runs NSE decrypt concurrently!
    let cipher_while_nse = alice
        .encrypt_room_event(
            room_id.to_owned(),
            "m.room.message".to_owned(),
            r#"{"msgtype":"m.text","body":"active writer"}"#.to_owned(),
        )
        .expect("alice continues encrypting");
    bob.kv_set("app:heartbeat".to_owned(), b"1".to_vec()).unwrap();

    // Child 2: Process B calls hybrid_nse_decrypt_room_event on Bob's committed event WHILE Bob holds StoreLock -> MUST succeed!
    let out_nse = Command::new(&exe)
        .args(["--exact", "two_process_child_entrypoint", "--nocapture"])
        .env("HYBRID_FFI_CHILD_ROLE", "nse_decrypt_expect_ok")
        .env("HYBRID_FFI_STORE_DIR", &store_b)
        .env("HYBRID_FFI_USER_ID", "@bob:home.test")
        .env("HYBRID_FFI_DEVICE_ID", "BOB1")
        .env("HYBRID_FFI_PASSPHRASE", "pass-b")
        .env("HYBRID_FFI_ROOM_ID", room_id)
        .env("HYBRID_FFI_EVENT_JSON", &event_committed)
        .output()
        .expect("spawn child 2");
    assert!(
        out_nse.status.success(),
        "child 2 failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out_nse.stdout),
        String::from_utf8_lossy(&out_nse.stderr)
    );

    // Verify Bob's Process A store and lock are completely undisturbed after Child 2 ran
    assert_eq!(
        bob.kv_get("app:active".to_owned()).unwrap(),
        Some(b"yes".to_vec())
    );
    sync_client(&mut hs, &bob, vec![]);
    let dec_after = bob
        .decrypt_room_event(
            room_id.to_owned(),
            wrap_encrypted_event("$after", "@alice:home.test", &cipher_while_nse),
        )
        .expect("bob decrypts after NSE child ran");
    let dec_after_val: Value = serde_json::from_str(&dec_after).unwrap();
    assert_eq!(dec_after_val["event"]["content"]["body"], "active writer");
    assert_eq!(dec_after_val["messageIndex"], 1);

    // Child 3: Process B calls hybrid_nse_decrypt_room_event on an uninitialized store -> StoreNotReady + ZERO files written!
    fs::create_dir_all(&uninit_store).expect("create empty uninit dir");
    let out_uninit = Command::new(&exe)
        .args(["--exact", "two_process_child_entrypoint", "--nocapture"])
        .env("HYBRID_FFI_CHILD_ROLE", "nse_decrypt_expect_not_ready")
        .env("HYBRID_FFI_STORE_DIR", &uninit_store)
        .env("HYBRID_FFI_USER_ID", "@bob:home.test")
        .env("HYBRID_FFI_DEVICE_ID", "BOB1")
        .env("HYBRID_FFI_PASSPHRASE", "pass-b")
        .env("HYBRID_FFI_ROOM_ID", room_id)
        .env("HYBRID_FFI_EVENT_JSON", &event_committed)
        .output()
        .expect("spawn child 3");
    assert!(
        out_uninit.status.success(),
        "child 3 failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out_uninit.stdout),
        String::from_utf8_lossy(&out_uninit.stderr)
    );
    assert_eq!(
        fs::read_dir(&uninit_store).unwrap().count(),
        0,
        "NSE on uninitialized store must write ZERO files"
    );

    // Child 4: Process B calls hybrid_nse_decrypt_room_event on an event whose key hasn't arrived -> MissingKey!
    let out_missing = Command::new(&exe)
        .args(["--exact", "two_process_child_entrypoint", "--nocapture"])
        .env("HYBRID_FFI_CHILD_ROLE", "nse_decrypt_expect_missing_key")
        .env("HYBRID_FFI_STORE_DIR", &store_b)
        .env("HYBRID_FFI_USER_ID", "@bob:home.test")
        .env("HYBRID_FFI_DEVICE_ID", "BOB1")
        .env("HYBRID_FFI_PASSPHRASE", "pass-b")
        .env("HYBRID_FFI_ROOM_ID", unshared_room_id)
        .env("HYBRID_FFI_EVENT_JSON", &event_unshared)
        .output()
        .expect("spawn child 4");
    assert!(
        out_missing.status.success(),
        "child 4 failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out_missing.stdout),
        String::from_utf8_lossy(&out_missing.stderr)
    );

    alice.close().unwrap();
    bob.close().unwrap();
}

#[test]
fn two_process_child_entrypoint() {
    let Ok(role) = std::env::var("HYBRID_FFI_CHILD_ROLE") else {
        return;
    };
    let store_dir = std::env::var("HYBRID_FFI_STORE_DIR").expect("HYBRID_FFI_STORE_DIR");
    let user_id = std::env::var("HYBRID_FFI_USER_ID").expect("HYBRID_FFI_USER_ID");
    let device_id = std::env::var("HYBRID_FFI_DEVICE_ID").expect("HYBRID_FFI_DEVICE_ID");
    let passphrase = std::env::var("HYBRID_FFI_PASSPHRASE").ok();

    match role.as_str() {
        "open_writer_expect_locked" => {
            let res = HybridCryptoClient::open(store_dir, user_id, device_id, passphrase);
            assert!(
                matches!(res, Err(FfiCryptoError::StoreUnavailable { .. })),
                "expected StoreUnavailable in Process B, got: {:?}",
                res.err()
            );
        }
        "nse_decrypt_expect_ok" => {
            let room_id = std::env::var("HYBRID_FFI_ROOM_ID").expect("HYBRID_FFI_ROOM_ID");
            let event_json = std::env::var("HYBRID_FFI_EVENT_JSON").expect("HYBRID_FFI_EVENT_JSON");
            let dec_json = hybrid_nse_decrypt_room_event(
                store_dir,
                user_id,
                device_id,
                passphrase,
                room_id,
                event_json,
            )
            .expect("NSE decrypt should succeed concurrently");
            let dec: Value = serde_json::from_str(&dec_json).unwrap();
            assert_eq!(dec["algorithm"], hybrid_room_algorithm());
            assert_eq!(dec["event"]["content"]["body"], "hello from process A");
        }
        "nse_decrypt_expect_not_ready" => {
            let room_id = std::env::var("HYBRID_FFI_ROOM_ID").expect("HYBRID_FFI_ROOM_ID");
            let event_json = std::env::var("HYBRID_FFI_EVENT_JSON").expect("HYBRID_FFI_EVENT_JSON");
            let res = hybrid_nse_decrypt_room_event(
                store_dir,
                user_id,
                device_id,
                passphrase,
                room_id,
                event_json,
            );
            assert!(
                matches!(res, Err(FfiCryptoError::StoreNotReady { .. })),
                "expected StoreNotReady, got: {res:?}"
            );
        }
        "nse_decrypt_expect_missing_key" => {
            let room_id = std::env::var("HYBRID_FFI_ROOM_ID").expect("HYBRID_FFI_ROOM_ID");
            let event_json = std::env::var("HYBRID_FFI_EVENT_JSON").expect("HYBRID_FFI_EVENT_JSON");
            let res = hybrid_nse_decrypt_room_event(
                store_dir,
                user_id,
                device_id,
                passphrase,
                room_id,
                event_json,
            );
            assert!(
                matches!(res, Err(FfiCryptoError::MissingKey { .. })),
                "expected MissingKey, got: {res:?}"
            );
        }
        other => panic!("unknown child role: {other}"),
    }
}
