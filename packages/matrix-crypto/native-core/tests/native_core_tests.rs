use std::collections::BTreeMap;

use base64::{Engine, engine::general_purpose::STANDARD};
use hybrid_crypto_core::{
    CRYPTO_DB_FILENAME, NativeErrorCode, NativeMachine, RoomEncryptionOptionsDto,
    STORE_READY_KEY, SyncInputDto, destroy_kv_store, destroy_store,
    error::NativeError,
    kv::{NativeKvStore, crypto_store_exists},
    types::{KvWriteEntry, OutgoingRequestDto},
};
use hybrid_olm_glue::ROOM_ALGORITHM;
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

    fn handle(&mut self, sender_user: &str, sender_device: &str, req: &OutgoingRequestDto) -> String {
        let body: Value = serde_json::from_str(&req.body).expect("valid request json");
        match req.kind.as_str() {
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
                                        if mk.get("keys").and_then(Value::as_object).is_some_and(|k| k.contains_key(key_id)) {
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
                let event_type = req.event_type.as_deref().unwrap_or("");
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

async fn flush(hs: &mut MiniHomeserver, m: &NativeMachine) {
    loop {
        let reqs = m.outgoing_requests().await.expect("outgoing_requests");
        if reqs.is_empty() {
            break;
        }
        for req in reqs {
            let resp = hs.handle(m.user_id(), m.device_id(), &req);
            if let Some(id) = req.id.as_deref() {
                m.mark_request_as_sent(id, &req.kind, &resp)
                    .await
                    .expect("mark_request_as_sent");
            }
        }
    }
}

async fn sync_machine(hs: &mut MiniHomeserver, m: &NativeMachine, changed: Vec<String>) {
    let to_device = hs.take_inbox(m.user_id(), m.device_id());
    let counts = hs.counts(m.user_id(), m.device_id());
    let unused_fallback = hs.unused_fallback(m.user_id(), m.device_id());
    m.receive_sync_changes(SyncInputDto {
        to_device,
        changed,
        left: vec![],
        counts,
        unused_fallback: Some(unused_fallback),
    })
    .await
    .expect("receive_sync_changes");
    flush(hs, m).await;
}

async fn bootstrap_and_flush(hs: &mut MiniHomeserver, m: &NativeMachine) {
    let boot = m.bootstrap_cross_signing().await.expect("bootstrap");
    if let Some(up) = &boot.keys_upload {
        let resp = hs.handle(m.user_id(), m.device_id(), up);
        m.mark_request_as_sent(up.id.as_deref().unwrap(), &up.kind, &resp)
            .await
            .expect("mark keys upload");
    }
    let _ = hs.handle(m.user_id(), m.device_id(), &boot.signing_keys);
    let sig_resp = hs.handle(m.user_id(), m.device_id(), &boot.signatures);
    if let Some(id) = boot.signatures.id.as_deref() {
        m.mark_request_as_sent(id, &boot.signatures.kind, &sig_resp)
            .await
            .expect("mark sig upload");
    }
    flush(hs, m).await;
}

#[tokio::test]
async fn sqlite_passphrase_and_wrong_passphrase_refusal() {
    let dir = TempDir::new().expect("tempdir");
    let store_path = dir.path().join("principal-a");

    let m = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("super-secret-pass"))
        .await
        .expect("initial open");
    assert!(crypto_store_exists(&store_path));
    let keys = m.identity_keys();
    drop(m);

    // Wrong passphrase must fail with WrongPassphrase
    let wrong = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("wrong-pass"))
        .await;
    match wrong {
        Err(NativeError { code: NativeErrorCode::WrongPassphrase, .. }) => {}
        other => panic!("expected WrongPassphrase, got: {:?}", other.err()),
    }

    // Missing passphrase on encrypted store must also fail with WrongPassphrase
    let missing = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", None).await;
    match missing {
        Err(NativeError { code: NativeErrorCode::WrongPassphrase, .. }) => {}
        other => panic!("expected WrongPassphrase for missing pass, got: {:?}", other.err()),
    }

    // Correct passphrase reopens the exact same identity keys
    let reopened =
        NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("super-secret-pass"))
            .await
            .expect("reopen with right pass");
    assert_eq!(reopened.identity_keys(), keys);
}

#[tokio::test]
async fn single_writer_lock_refuses_concurrent_open() {
    let dir = TempDir::new().expect("tempdir");
    let store_path = dir.path().join("locked-store");

    let first = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("first open");

    let second = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("pass")).await;
    match second {
        Err(NativeError { code: NativeErrorCode::StoreUnavailable, .. }) => {}
        other => panic!("expected StoreUnavailable on concurrent open, got: {:?}", other.err()),
    }

    drop(first);

    // Once dropped, reopening succeeds
    let third = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("reopen after drop");
    assert_eq!(third.user_id(), "@alice:home.test");
}

#[tokio::test]
async fn durable_kv_persists_atomically_across_reopen() {
    let dir = TempDir::new().expect("tempdir");
    let store_path = dir.path().join("kv-store");

    {
        let kv = NativeKvStore::open(&store_path, None).expect("open kv");
        kv.set("sync:position", br#"{"expected":"b1"}"#).expect("set");
        kv.write_batch(&[
            ("identity:own".to_owned(), Some(br#"{"master":"mk1","accepted":true}"#.to_vec())),
            ("replay:s1:0".to_owned(), Some(br#"{"eventId":"$e1"}"#.to_vec())),
            ("sync:position".to_owned(), Some(br#"{"expected":"b2"}"#.to_vec())),
        ])
        .expect("batch");
        assert_eq!(
            kv.keys_with_prefix("identity:").expect("prefix"),
            vec!["identity:own"]
        );
    }

    // Reopen via NativeMachine and verify KV survived
    let m = NativeMachine::open(&store_path, "@agent:home.test", "AG1", Some("pass"))
        .await
        .expect("open machine");
    assert_eq!(
        m.kv_get("sync:position").expect("kv_get"),
        Some(br#"{"expected":"b2"}"#.to_vec())
    );
    m.kv_write_batch(&[
        KvWriteEntry {
            key: "replay:s1:0".to_owned(),
            value_base64: None,
        },
        KvWriteEntry {
            key: "dedupe:1".to_owned(),
            value_base64: Some(STANDARD.encode(b"seen")),
        },
    ])
    .expect("kv_write_batch");
    assert_eq!(m.kv_get("replay:s1:0").expect("deleted"), None);
    assert_eq!(m.kv_get("dedupe:1").expect("dedupe"), Some(b"seen".to_vec()));
    drop(m);

    let m2 = NativeMachine::open(&store_path, "@agent:home.test", "AG1", Some("pass"))
        .await
        .expect("reopen machine");
    assert_eq!(m2.kv_get("dedupe:1").expect("dedupe persisted"), Some(b"seen".to_vec()));
}

#[tokio::test]
async fn crash_restart_preserves_outbound_index_and_hybrid_decrypt() {
    let dir_a = TempDir::new().expect("dir a");
    let dir_b = TempDir::new().expect("dir b");
    let store_a = dir_a.path().join("agent");
    let store_b = dir_b.path().join("human");
    let room_id = "!room1:home.test";

    let mut hs = MiniHomeserver::default();

    let a = NativeMachine::open(&store_a, "@agent1:home.test", "AG1", Some("secret-a"))
        .await
        .expect("open a");
    let b = NativeMachine::open(&store_b, "@human1:home.test", "HU1", Some("secret-b"))
        .await
        .expect("open b");

    sync_machine(&mut hs, &a, vec![]).await;
    sync_machine(&mut hs, &b, vec![]).await;
    bootstrap_and_flush(&mut hs, &a).await;
    bootstrap_and_flush(&mut hs, &b).await;

    // Track B on A and claim missing hybrid Olm sessions
    a.update_tracked_users(&["@human1:home.test".to_owned()])
        .await
        .expect("track b");
    flush(&mut hs, &a).await;
    while let Some(claim) = a
        .get_missing_sessions(&["@human1:home.test".to_owned()])
        .await
        .expect("get_missing_sessions")
    {
        let resp = hs.handle(a.user_id(), a.device_id(), &claim);
        a.mark_request_as_sent(claim.id.as_deref().unwrap(), &claim.kind, &resp)
            .await
            .expect("mark claim");
    }

    let settings = RoomEncryptionOptionsDto {
        only_allow_trusted_devices: false,
        encrypt_state_events: false,
        rotation_period_ms: None,
        rotation_period_messages: None,
    };
    a.set_room_encryption(room_id, settings.clone())
        .await
        .expect("set room encryption");
    let stored_settings = a
        .get_room_encryption(room_id)
        .await
        .expect("get room encryption")
        .expect("settings present");
    assert_eq!(stored_settings.algorithm, ROOM_ALGORITHM);

    // Share room key from A to B
    let share_reqs = a
        .share_room_key(room_id, &["@human1:home.test".to_owned()], settings.clone())
        .await
        .expect("share_room_key");
    assert!(!share_reqs.is_empty());
    for req in share_reqs {
        let resp = hs.handle(a.user_id(), a.device_id(), &req);
        a.mark_request_as_sent(req.id.as_deref().unwrap(), &req.kind, &resp)
            .await
            .expect("mark share");
    }

    // Encrypt message 0 before crash/drop
    let cipher0 = a
        .encrypt_room_event(room_id, "x.artifact.embed", r#"{"v":1,"msg":"first"}"#)
        .await
        .expect("encrypt idx 0");

    // Simulate crash/restart by dropping A and reopening from disk
    drop(a);
    let a_restarted = NativeMachine::open(&store_a, "@agent1:home.test", "AG1", Some("secret-a"))
        .await
        .expect("reopen a");
    let cipher1 = a_restarted
        .encrypt_room_event(room_id, "x.artifact.embed", r#"{"v":1,"msg":"second"}"#)
        .await
        .expect("encrypt idx 1 after restart");

    // B receives sync #1 (holds room key until B queries A's keys), then sync #2 (releases key)
    sync_machine(&mut hs, &b, vec![]).await;
    sync_machine(&mut hs, &b, vec![]).await;

    let wrap = |id: &str, content_json: &str| -> String {
        let content: Value = serde_json::from_str(content_json).unwrap();
        json!({
            "event_id": id,
            "sender": "@agent1:home.test",
            "origin_server_ts": 1_700_000_000_000u64,
            "type": "m.room.encrypted",
            "content": content,
        })
        .to_string()
    };

    let dec0 = b
        .decrypt_room_event(room_id, &wrap("$e0", &cipher0))
        .await
        .expect("decrypt idx 0");
    let dec1 = b
        .decrypt_room_event(room_id, &wrap("$e1", &cipher1))
        .await
        .expect("decrypt idx 1");

    assert_eq!(dec0.message_index, 0);
    assert_eq!(dec1.message_index, 1);
    assert_eq!(dec0.session_id, dec1.session_id);
    assert_eq!(dec0.algorithm, ROOM_ALGORITHM);
    assert_eq!(dec0.trust, "unverified-identity");
    assert_eq!(dec0.event["content"]["msg"], "first");
    assert_eq!(dec1.event["content"]["msg"], "second");

    // Non-hybrid event is rejected with NotHybrid
    let non_hybrid = json!({
        "event_id": "$bad",
        "sender": "@agent1:home.test",
        "type": "m.room.encrypted",
        "content": { "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "x" }
    })
    .to_string();
    match b.decrypt_room_event(room_id, &non_hybrid).await {
        Err(NativeError { code: NativeErrorCode::NotHybrid, .. }) => {}
        other => panic!("expected NotHybrid, got: {:?}", other),
    }

    // Discard room key and share again -> new session_id starting at index 0
    assert!(a_restarted.discard_room_key(room_id).await.expect("discard"));
    let err_not_shared = a_restarted
        .encrypt_room_event(room_id, "x.artifact.embed", r#"{"v":1,"msg":"blocked"}"#)
        .await;
    match err_not_shared {
        Err(NativeError { code: NativeErrorCode::RoomKeyNotShared, .. }) => {}
        other => panic!("expected RoomKeyNotShared after discard, got: {:?}", other),
    }

    let share2 = a_restarted
        .share_room_key(room_id, &["@human1:home.test".to_owned()], settings)
        .await
        .expect("share after discard");
    for req in share2 {
        let resp = hs.handle(a_restarted.user_id(), a_restarted.device_id(), &req);
        a_restarted
            .mark_request_as_sent(req.id.as_deref().unwrap(), &req.kind, &resp)
            .await
            .expect("mark share2");
    }
    let cipher2 = a_restarted
        .encrypt_room_event(room_id, "x.artifact.embed", r#"{"v":1,"msg":"rotated"}"#)
        .await
        .expect("encrypt rotated");
    sync_machine(&mut hs, &b, vec![]).await;
    let dec2 = b
        .decrypt_room_event(room_id, &wrap("$e2", &cipher2))
        .await
        .expect("decrypt rotated");
    assert_ne!(dec2.session_id, dec1.session_id);
    assert_eq!(dec2.message_index, 0);

    // Key isolation check: A holds only its own paired inbound sessions, never any from B
    let counts_a = a_restarted.room_key_counts().await.expect("room_key_counts");
    assert_eq!(counts_a.total, 2);
    assert_eq!(counts_a.backed_up, 0);
}

#[tokio::test]
async fn read_only_kv_cannot_bypass_store_lock() {
    let dir = TempDir::new().expect("tempdir");
    let store_path = dir.path().join("ro-bypass-store");

    let first = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("first open");

    let ro_kv = NativeKvStore::open_read_only(&store_path).expect("open read-only kv");
    assert!(ro_kv.is_read_only());
    assert!(ro_kv.lock().is_none());

    // Even with a read-only NativeKvStore in hand, open_with_existing_kv must reject it
    let while_open = NativeMachine::open_with_existing_kv(
        &store_path,
        "@alice:home.test",
        "DEV1",
        Some("pass"),
        Some(ro_kv.clone()),
    )
    .await;
    match while_open {
        Err(NativeError { code: NativeErrorCode::StoreUnavailable, .. }) => {}
        other => panic!("expected StoreUnavailable while locked, got: {:?}", other.err()),
    }

    drop(first);

    // Even after the writer closes, a read-only/lockless NativeKvStore is still refused
    let after_drop = NativeMachine::open_with_existing_kv(
        &store_path,
        "@alice:home.test",
        "DEV1",
        Some("pass"),
        Some(ro_kv),
    )
    .await;
    match after_drop {
        Err(NativeError { code: NativeErrorCode::StoreUnavailable, .. }) => {}
        other => panic!("expected StoreUnavailable for read-only kv, got: {:?}", other.err()),
    }
}

#[tokio::test]
async fn destroy_respects_store_lock_and_nonexistent_dirs() {
    let dir = TempDir::new().expect("tempdir");
    let nonexistent = dir.path().join("never-created");

    destroy_kv_store(&nonexistent).expect("destroy_kv_store on missing dir");
    destroy_store(&nonexistent).expect("destroy_store on missing dir");
    assert!(!nonexistent.exists(), "destroy on missing dir must not create it");

    let store_path = dir.path().join("active-store");
    let machine = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("open machine");

    match destroy_kv_store(&store_path) {
        Err(NativeError { code: NativeErrorCode::StoreUnavailable, .. }) => {}
        other => panic!("expected StoreUnavailable from destroy_kv_store, got: {:?}", other),
    }
    match destroy_store(&store_path) {
        Err(NativeError { code: NativeErrorCode::StoreUnavailable, .. }) => {}
        other => panic!("expected StoreUnavailable from destroy_store, got: {:?}", other),
    }
    assert!(store_path.join(".writer.lock").exists());
    assert!(store_path.join("driver-kv.sqlite3").exists());
    assert!(store_path.join(CRYPTO_DB_FILENAME).exists());

    drop(machine);
    destroy_store(&store_path).expect("destroy_store after drop");
    assert!(!store_path.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn unix_store_permissions_are_0700_and_0600() {
    use std::os::unix::fs::PermissionsExt;

    let dir = TempDir::new().expect("tempdir");
    let store_path = dir.path().join("perm-store");

    let machine = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("open machine");
    machine.kv_set("k", b"v").expect("kv_set");

    let dir_mode = std::fs::metadata(&store_path)
        .expect("store dir metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(dir_mode, 0o700, "store_dir must be 0700");

    let lock_mode = std::fs::metadata(store_path.join(".writer.lock"))
        .expect("lock file metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(lock_mode, 0o600, ".writer.lock must be 0600");

    for base in ["driver-kv.sqlite3", CRYPTO_DB_FILENAME] {
        let main_path = store_path.join(base);
        assert!(main_path.exists(), "{base} should exist");
        for suffix in ["", "-wal", "-shm"] {
            let p = store_path.join(format!("{base}{suffix}"));
            if p.exists() {
                let mode = std::fs::metadata(&p)
                    .expect("db metadata")
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(mode, 0o600, "{base}{suffix} must be 0600");
            }
        }
    }
}

#[tokio::test]
async fn open_decrypt_only_requires_store_ready_and_forbids_mutations() {
    let dir = TempDir::new().expect("tempdir");
    let store_path = dir.path().join("decrypt-only-store");

    // 1. Missing store fails with StoreIncomplete and writes nothing
    let missing = NativeMachine::open_decrypt_only(&store_path, "@alice:home.test", "DEV1", Some("pass")).await;
    assert!(matches!(missing, Err(NativeError { code: NativeErrorCode::StoreIncomplete, .. })));
    assert!(!store_path.exists());

    // 2. Store initialized without STORE_READY_KEY also fails with StoreIncomplete
    let rw = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("open rw");
    let without_sentinel = NativeMachine::open_decrypt_only(&store_path, "@alice:home.test", "DEV1", Some("pass")).await;
    assert!(matches!(without_sentinel, Err(NativeError { code: NativeErrorCode::StoreIncomplete, .. })));

    // 3. Setting STORE_READY_KEY allows concurrent open_decrypt_only even while rw holds StoreLock
    rw.kv_set(STORE_READY_KEY, b"1").expect("set store ready");

    let wrong_pass = NativeMachine::open_decrypt_only(&store_path, "@alice:home.test", "DEV1", Some("wrong")).await;
    assert!(matches!(wrong_pass, Err(NativeError { code: NativeErrorCode::WrongPassphrase, .. })));

    let ro = NativeMachine::open_decrypt_only(&store_path, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("open decrypt only");
    assert!(ro.is_decrypt_only());
    assert_eq!(ro.identity_keys(), rw.identity_keys());

    // Mutating operations are refused on decrypt-only machine
    assert!(ro.outgoing_requests().await.is_err());
    assert!(ro.receive_sync_changes(SyncInputDto {
        to_device: vec![],
        changed: vec![],
        left: vec![],
        counts: BTreeMap::new(),
        unused_fallback: None,
    }).await.is_err());
    assert!(ro.mark_request_as_sent("req1", "keys-upload", "{}").await.is_err());
    assert!(ro.update_tracked_users(&["@bob:home.test".to_owned()]).await.is_err());
    assert!(ro.query_keys_for_users(&["@bob:home.test".to_owned()]).await.is_err());
    assert!(ro.get_missing_sessions(&["@bob:home.test".to_owned()]).await.is_err());
    assert!(ro.set_room_encryption("!r:home.test", RoomEncryptionOptionsDto {
        only_allow_trusted_devices: false,
        encrypt_state_events: false,
        rotation_period_ms: None,
        rotation_period_messages: None,
    }).await.is_err());
    assert!(ro.share_room_key("!r:home.test", &["@bob:home.test".to_owned()], RoomEncryptionOptionsDto {
        only_allow_trusted_devices: false,
        encrypt_state_events: false,
        rotation_period_ms: None,
        rotation_period_messages: None,
    }).await.is_err());
    assert!(ro.encrypt_room_event("!r:home.test", "m.room.message", r#"{"body":"x"}"#).await.is_err());
    assert!(ro.encrypt_state_event("!r:home.test", "m.room.name", "", r#"{"name":"x"}"#).await.is_err());
    assert!(ro.discard_room_key("!r:home.test").await.is_err());
    assert!(ro.pin_identity("@bob:home.test").await.is_err());
    assert!(ro.withdraw_verification("@bob:home.test").await.is_err());
    assert!(ro.bootstrap_cross_signing().await.is_err());
    assert!(ro.request_missing_secrets().await.is_err());
    assert!(ro.request_verification("@bob:home.test", "DEV2").await.is_err());
    assert!(ro.accept_verification("@bob:home.test", "flow1").is_err());
    assert!(ro.start_sas("@bob:home.test", "flow1").await.is_err());
    assert!(ro.accept_sas("@bob:home.test", "flow1").is_err());
    assert!(ro.confirm_sas("@bob:home.test", "flow1").await.is_err());
    assert!(ro.cancel_verification("@bob:home.test", "flow1", None).is_err());
    assert!(ro.show_qr_code("@bob:home.test", "flow1").await.is_err());
    assert!(ro.scan_qr_code("@bob:home.test", "flow1", &[1, 2, 3]).await.is_err());
    assert!(ro.confirm_qr_scanned("@bob:home.test", "flow1").is_err());
    assert!(ro.retire_after_restore(false).await.is_err());
    assert!(ro.kv_set("k", b"v").is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn open_decrypt_only_succeeds_on_kernel_read_only_store_and_dir() {
    use std::os::unix::fs::PermissionsExt;

    struct RestorePermissionsGuard {
        dir: std::path::PathBuf,
        files: Vec<std::path::PathBuf>,
    }

    impl Drop for RestorePermissionsGuard {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o700));
            for f in &self.files {
                if f.exists() {
                    let _ = std::fs::set_permissions(f, std::fs::Permissions::from_mode(0o600));
                }
            }
        }
    }

    let dir = TempDir::new().expect("tempdir");
    let store_a = dir.path().join("sender");
    let store_b = dir.path().join("reader");
    let room_id = "!ro-kernel-room:home.test";
    let mut hs = MiniHomeserver::default();

    let a = NativeMachine::open(&store_a, "@sender:home.test", "SND1", Some("pass-a"))
        .await
        .expect("open sender");
    let b = NativeMachine::open(&store_b, "@reader:home.test", "RDR1", Some("pass-b"))
        .await
        .expect("open reader");

    sync_machine(&mut hs, &a, vec![]).await;
    sync_machine(&mut hs, &b, vec![]).await;
    bootstrap_and_flush(&mut hs, &a).await;
    bootstrap_and_flush(&mut hs, &b).await;

    a.update_tracked_users(&["@reader:home.test".to_owned()])
        .await
        .expect("track reader");
    flush(&mut hs, &a).await;
    while let Some(claim) = a
        .get_missing_sessions(&["@reader:home.test".to_owned()])
        .await
        .expect("get_missing_sessions")
    {
        let resp = hs.handle(a.user_id(), a.device_id(), &claim);
        a.mark_request_as_sent(claim.id.as_deref().unwrap(), &claim.kind, &resp)
            .await
            .expect("mark claim");
    }

    let settings = RoomEncryptionOptionsDto {
        only_allow_trusted_devices: false,
        encrypt_state_events: false,
        rotation_period_ms: None,
        rotation_period_messages: None,
    };
    a.set_room_encryption(room_id, settings.clone())
        .await
        .expect("set room encryption");
    let share_reqs = a
        .share_room_key(room_id, &["@reader:home.test".to_owned()], settings)
        .await
        .expect("share room key");
    for req in share_reqs {
        let resp = hs.handle(a.user_id(), a.device_id(), &req);
        a.mark_request_as_sent(req.id.as_deref().unwrap(), &req.kind, &resp)
            .await
            .expect("mark share");
    }

    let cipher = a
        .encrypt_room_event(room_id, "m.room.message", r#"{"msgtype":"m.text","body":"zero-write-ok"}"#)
        .await
        .expect("encrypt event");
    let event_json = json!({
        "event_id": "$ro_evt_1",
        "sender": "@sender:home.test",
        "origin_server_ts": 1_700_000_000_000u64,
        "type": "m.room.encrypted",
        "content": serde_json::from_str::<Value>(&cipher).unwrap(),
    })
    .to_string();

    // Deliver room key and sender keys to reader, mark store ready, then close reader cleanly.
    sync_machine(&mut hs, &b, vec![]).await;
    sync_machine(&mut hs, &b, vec![]).await;
    b.kv_set(STORE_READY_KEY, b"1").expect("set store ready");
    drop(b);

    // Ensure background connection drops complete and checkpoint both SQLite DBs cleanly.
    for db_name in [CRYPTO_DB_FILENAME, "driver-kv.sqlite3"] {
        let db_path = store_b.join(db_name);
        let wal_path = store_b.join(format!("{db_name}-wal"));
        let shm_path = store_b.join(format!("{db_name}-shm"));
        for _ in 0..50 {
            if !wal_path.exists() && !shm_path.exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let conn = rusqlite::Connection::open(&db_path).expect("open db for checkpoint");
        conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);")
            .expect("wal_checkpoint(TRUNCATE)");
        drop(conn);
        assert!(!wal_path.exists(), "{db_name}-wal must be gone after checkpoint/close");
        assert!(!shm_path.exists(), "{db_name}-shm must be gone after checkpoint/close");
    }

    let crypto_db = store_b.join(CRYPTO_DB_FILENAME);
    let kv_db = store_b.join("driver-kv.sqlite3");
    let lock_file = store_b.join(".writer.lock");
    let _guard = RestorePermissionsGuard {
        dir: store_b.clone(),
        files: vec![crypto_db.clone(), kv_db.clone(), lock_file.clone()],
    };

    std::fs::set_permissions(&crypto_db, std::fs::Permissions::from_mode(0o444))
        .expect("chmod 0444 crypto db");
    std::fs::set_permissions(&kv_db, std::fs::Permissions::from_mode(0o444))
        .expect("chmod 0444 kv db");
    std::fs::set_permissions(&lock_file, std::fs::Permissions::from_mode(0o444))
        .expect("chmod 0444 lock file");
    std::fs::set_permissions(&store_b, std::fs::Permissions::from_mode(0o500))
        .expect("chmod 0500 store_dir");

    let ro = NativeMachine::open_decrypt_only(
        &store_b,
        "@reader:home.test",
        "RDR1",
        Some("pass-b"),
    )
    .await
    .expect("open_decrypt_only must succeed with 0444 DBs and 0500 dir");

    let decrypted = ro
        .decrypt_room_event(room_id, &event_json)
        .await
        .expect("decrypt_room_event must succeed on kernel read-only store");
    assert_eq!(decrypted.algorithm, ROOM_ALGORITHM);
    assert_eq!(decrypted.sender, "@sender:home.test");
    assert_eq!(decrypted.message_index, 0);
    assert_eq!(decrypted.event["content"]["body"], "zero-write-ok");

    // Verify read-only inspection methods also succeed without disk writes.
    assert!(ro.identity("@sender:home.test").await.is_ok());
    assert!(!ro.devices("@sender:home.test").await.expect("devices").is_empty());
    assert_eq!(ro.room_key_counts().await.expect("room_key_counts").total, 1);
    let _ = ro.prekey_health().await.expect("prekey_health");
    let _ = ro.cross_signing_status().await;
    assert!(ro.get_room_encryption(room_id).await.expect("get_room_encryption").is_none());

    // Verify zero -wal/-shm files were created.
    assert!(!store_b.join(format!("{CRYPTO_DB_FILENAME}-wal")).exists());
    assert!(!store_b.join(format!("{CRYPTO_DB_FILENAME}-shm")).exists());
    assert!(!store_b.join("driver-kv.sqlite3-wal").exists());
    assert!(!store_b.join("driver-kv.sqlite3-shm").exists());
}

#[tokio::test]
async fn open_decrypt_only_enforces_busy_timeout_and_propagates_sqlite_errors() {
    let dir = TempDir::new().expect("tempdir");
    let store_path = dir.path().join("busy-and-error-store");

    let rw = NativeMachine::open(&store_path, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("open rw");
    rw.kv_set(STORE_READY_KEY, b"1").expect("set ready");
    drop(rw);

    // 1. Brief EXCLUSIVE transaction held by another connection is waited out via busy_timeout = 5000.
    let db_path = store_path.join(CRYPTO_DB_FILENAME);
    let handle = std::thread::spawn(move || {
        let conn = rusqlite::Connection::open(&db_path).expect("open exclusive");
        conn.execute_batch("BEGIN EXCLUSIVE;").expect("begin exclusive");
        std::thread::sleep(std::time::Duration::from_millis(120));
        conn.execute_batch("COMMIT;").expect("commit");
    });
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    let ro = NativeMachine::open_decrypt_only(&store_path, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("open_decrypt_only should wait out brief lock via busy_timeout");
    drop(ro);
    handle.join().expect("lock thread");

    // 2. Corrupt SQLite file propagates StoreUnavailable instead of being masked as StoreIncomplete/WrongPassphrase.
    let corrupt_dir = dir.path().join("corrupt-store");
    let rw2 = NativeMachine::open(&corrupt_dir, "@alice:home.test", "DEV1", Some("pass"))
        .await
        .expect("open rw2");
    rw2.kv_set(STORE_READY_KEY, b"1").expect("set ready 2");
    drop(rw2);
    std::fs::write(corrupt_dir.join(CRYPTO_DB_FILENAME), b"not a sqlite database")
        .expect("overwrite with corrupt bytes");

    let res = NativeMachine::open_decrypt_only(&corrupt_dir, "@alice:home.test", "DEV1", Some("pass")).await;
    assert!(
        matches!(res, Err(NativeError { code: NativeErrorCode::StoreUnavailable, .. })),
        "expected StoreUnavailable for corrupt sqlite file, got: {:?}",
        res.err()
    );
    let rw_res = NativeMachine::open(&corrupt_dir, "@alice:home.test", "DEV1", Some("pass")).await;
    assert!(
        matches!(rw_res, Err(NativeError { code: NativeErrorCode::StoreUnavailable, .. })),
        "expected StoreUnavailable for corrupt sqlite file on rw open, got: {:?}",
        rw_res.err()
    );
}
