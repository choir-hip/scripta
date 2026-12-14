use std::{
    collections::{BTreeMap, HashSet},
    ops::Deref,
    path::Path,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hkdf::Hkdf;
use matrix_sdk_common::{
    deserialized_responses::{
        AlgorithmInfo, DeviceLinkProblem, ProcessedToDeviceEvent, ShieldState, VerificationLevel,
        VerificationState,
    },
    ruma::{
        self, OwnedDeviceId, OwnedRoomId, OwnedTransactionId, OwnedUserId, RoomId,
        SecondsSinceUnixEpoch, UInt, UserId,
        api::IncomingResponseExt,
        api::client::{
            keys::{
                claim_keys::v3::Response as KeysClaimResponse,
                get_keys::v3::Response as KeysQueryResponse,
                upload_keys::v3::Response as KeysUploadResponse,
                upload_signatures::v3::{
                    Request as OriginalSignatureUploadRequest, Response as SignatureUploadResponse,
                },
            },
            message::send_message_event::v3::Response as RoomMessageResponse,
            sync::sync_events::DeviceLists,
            to_device::send_event_to_device::v3::Response as ToDeviceResponse,
        },
        events::{
            AnyMessageLikeEventContent, AnyStateEventContent, AnyToDeviceEvent,
            MessageLikeEventContent, key::verification::VerificationMethod,
        },
        serde::Raw,
    },
};
use matrix_sdk_crypto::{
    CollectStrategy, CrossSigningBootstrapRequests, CryptoStoreError, DecryptionSettings,
    EncryptionSyncChanges, MegolmError, OlmError, OlmMachine, OlmMachineBuilder,
    QrVerificationState, SessionRecipientCollectionError, SetRoomSettingsError, TrustRequirement,
    UserIdentity, Verification, VerificationRequest, VerificationRequestState,
    hybrid_olm_glue::ROOM_ALGORITHM,
    olm::{EncryptionSettings, SenderData},
    store::{MemoryStore, types::RoomSettings},
    types::{
        EventEncryptionAlgorithm,
        events::room::encrypted::{EncryptedEvent, RoomEventEncryptionScheme},
        requests::{
            AnyIncomingResponse, AnyOutgoingRequest, OutgoingRequest, OutgoingVerificationRequest,
            RoomMessageRequest as OriginalRoomMessageRequest,
            ToDeviceRequest as OriginalToDeviceRequest, UploadSigningKeysRequest,
        },
    },
};
use matrix_sdk_qrcode::QrVerificationData;
use matrix_sdk_sqlite::{OpenStoreError, SqliteCryptoStore, SqliteStoreConfig};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value, value::to_raw_value};
use sha2::Sha256;
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

use crate::{
    error::{NativeError, NativeErrorCode},
    kv::{
        CRYPTO_DB_FILENAME, NativeKvStore, STORE_READY_KEY, StoreLock, crypto_store_exists,
        enforce_sqlite_file_permissions, kv_store_exists, open_sqlite_read_only,
    },
    read_only_store::{ReadOnlySqliteCryptoStore, ReadOnlyStoreError},
    types::{
        CoreBootstrapDto, CoreCrossSigningDto, CoreDecryptedDto, CoreDeviceDto, CoreIdentityDto,
        CorePrekeyHealthDto, CoreToDeviceDto, CoreVerificationDto, IdentityKeysDto, KvWriteEntry,
        OpenInfoDto, OutgoingRequestDto, RequestVerificationResultDto, RoomEncryptionOptionsDto,
        RoomEncryptionSettingsDto, RoomKeyCountsDto, ShieldDto, SyncInputDto,
        VerificationEmojiDto,
    },
};

const EXPIRY_MARGIN: Duration = Duration::from_secs(60);
const MIN_ROTATION_PERIOD: Duration = Duration::from_secs(60 * 60);
const MAX_QR_BYTES: usize = 4096;

/// Shared native hybrid crypto core wrapping `OlmMachine` + `SqliteCryptoStore` + `NativeKvStore`.
pub struct NativeMachine {
    machine: OlmMachine,
    kv: Option<NativeKvStore>,
    encrypt_gate: AsyncMutex<()>,
    unsaved_sessions: StdMutex<HashSet<String>>,
    _lock: Option<Arc<StoreLock>>,
    decrypt_only: bool,
}

impl NativeMachine {
    /// Opens (or creates) a persistent SQLite-backed `NativeMachine` in `store_dir`.
    /// Acquires the exclusive single-writer `StoreLock` and opens `driver_kv`.
    pub async fn open(
        store_dir: &Path,
        user_id: &str,
        device_id: &str,
        passphrase: Option<&str>,
    ) -> Result<Self, NativeError> {
        Self::open_with_existing_kv(store_dir, user_id, device_id, passphrase, None).await
    }

    /// Opens a persistent SQLite-backed `NativeMachine` reusing an already-opened
    /// `NativeKvStore` (used when `NativeDriverStorage` opened the store directory first
    /// inside the same host process).
    pub async fn open_with_existing_kv(
        store_dir: &Path,
        user_id: &str,
        device_id: &str,
        passphrase: Option<&str>,
        existing_kv: Option<NativeKvStore>,
    ) -> Result<Self, NativeError> {
        let parsed_user = parse_user_id(user_id)?;
        let parsed_device = parse_device_id(device_id)?;

        let kv = match existing_kv {
            Some(kv) => {
                if kv.is_read_only() {
                    return Err(NativeError::store_unavailable(
                        "cannot open read-write machine with a read-only KV store",
                    ));
                }
                let lock = kv.lock().ok_or_else(|| {
                    NativeError::store_unavailable("existing KV store does not hold a writer lock")
                })?;
                let canonical = std::fs::canonicalize(store_dir).map_err(|e| {
                    NativeError::store_unavailable(format!("failed to resolve store dir: {e}"))
                })?;
                if lock.canonical_dir() != canonical {
                    return Err(NativeError::store_unavailable(
                        "existing KV store does not match store directory",
                    ));
                }
                kv
            }
            None => NativeKvStore::open(store_dir, None)?,
        };
        let lock = kv.lock().ok_or_else(|| {
            NativeError::store_unavailable("KV store does not hold a writer lock")
        })?;
        let dir_for_db = lock.canonical_dir().to_path_buf();

        verify_passphrase_mode(&dir_for_db, passphrase)?;

        let derived_key = passphrase.map(derive_sqlite_key).transpose()?;
        let config = match derived_key.as_ref() {
            Some(k) => SqliteStoreConfig::new(&dir_for_db).key(Some(k.as_slice())),
            None => SqliteStoreConfig::new(&dir_for_db),
        };

        let sqlite_store = SqliteCryptoStore::open_with_config(&config)
            .await
            .map_err(map_open_store_error)?;

        let machine = OlmMachineBuilder::new(&parsed_user, &parsed_device)
            .with_crypto_store(sqlite_store)
            .build()
            .await
            .map_err(map_crypto_store_error)?;

        enforce_sqlite_file_permissions(&dir_for_db, CRYPTO_DB_FILENAME)?;

        Ok(Self {
            machine,
            kv: Some(kv),
            encrypt_gate: AsyncMutex::new(()),
            unsaved_sessions: StdMutex::new(HashSet::new()),
            _lock: Some(lock),
            decrypt_only: false,
        })
    }

    /// Opens an existing, initialized SQLite-backed `NativeMachine` in decrypt-only
    /// mode (e.g. for a notification service extension running alongside the main writer).
    /// Does not acquire `StoreLock`, fails closed with `StoreIncomplete` if the store
    /// is uninitialized or missing the `"hybrid.store_ready"` sentinel, and refuses all
    /// mutating/encrypt/sync/share operations.
    pub async fn open_decrypt_only(
        store_dir: &Path,
        user_id: &str,
        device_id: &str,
        passphrase: Option<&str>,
    ) -> Result<Self, NativeError> {
        let parsed_user = parse_user_id(user_id)?;
        let parsed_device = parse_device_id(device_id)?;

        if !store_dir.is_dir() {
            return Err(NativeError::store_incomplete("store directory does not exist"));
        }

        if !kv_store_exists(store_dir) {
            return Err(NativeError::store_incomplete("driver KV database does not exist"));
        }

        let kv = NativeKvStore::open_read_only(store_dir)?;
        let ready = kv.get(STORE_READY_KEY)?;
        if ready.as_deref() != Some(b"1") {
            return Err(NativeError::store_incomplete(
                "store is not ready for decrypt-only access",
            ));
        }

        if !crypto_store_exists(store_dir) {
            return Err(NativeError::store_incomplete(
                "crypto store database does not exist",
            ));
        }

        verify_decrypt_only_crypto_db(store_dir, passphrase)?;

        let derived_key = passphrase.map(derive_sqlite_key).transpose()?;
        let read_only_store = ReadOnlySqliteCryptoStore::open(
            store_dir,
            derived_key.as_ref().map(|k| k.as_slice()),
        )?;

        let machine = OlmMachineBuilder::new(&parsed_user, &parsed_device)
            .with_crypto_store(read_only_store)
            .build()
            .await
            .map_err(map_crypto_store_error)?;

        Ok(Self {
            machine,
            kv: None,
            encrypt_gate: AsyncMutex::new(()),
            unsaved_sessions: StdMutex::new(HashSet::new()),
            _lock: None,
            decrypt_only: true,
        })
    }

    /// Opens an in-memory `NativeMachine` (for tests with `storeName: null`).
    pub async fn open_in_memory(user_id: &str, device_id: &str) -> Result<Self, NativeError> {
        let parsed_user = parse_user_id(user_id)?;
        let parsed_device = parse_device_id(device_id)?;
        let machine = OlmMachineBuilder::new(&parsed_user, &parsed_device)
            .with_crypto_store(MemoryStore::new())
            .build()
            .await
            .map_err(map_crypto_store_error)?;

        Ok(Self {
            machine,
            kv: None,
            encrypt_gate: AsyncMutex::new(()),
            unsaved_sessions: StdMutex::new(HashSet::new()),
            _lock: None,
            decrypt_only: false,
        })
    }

    pub fn is_decrypt_only(&self) -> bool {
        self.decrypt_only
    }

    fn ensure_read_write(&self, op: &str) -> Result<(), NativeError> {
        if self.decrypt_only {
            return Err(NativeError::failed(format!(
                "cannot {op} on a decrypt-only machine"
            )));
        }
        Ok(())
    }

    pub fn user_id(&self) -> &str {
        self.machine.user_id().as_str()
    }

    pub fn device_id(&self) -> &str {
        self.machine.device_id().as_str()
    }

    pub fn open_info(&self) -> OpenInfoDto {
        OpenInfoDto {
            user_id: self.machine.user_id().to_string(),
            device_id: self.machine.device_id().to_string(),
            identity_keys: self.identity_keys(),
        }
    }

    pub fn identity_keys(&self) -> IdentityKeysDto {
        let keys = self.machine.identity_keys();
        IdentityKeysDto {
            ed25519: keys.ed25519.to_base64(),
            curve25519: keys.curve25519.to_base64(),
        }
    }

    pub async fn receive_sync_changes(
        &self,
        input: SyncInputDto,
    ) -> Result<Vec<CoreToDeviceDto>, NativeError> {
        self.ensure_read_write("receive sync changes")?;
        let to_device_events: Vec<Raw<AnyToDeviceEvent>> = input
            .to_device
            .into_iter()
            .map(|v| {
                let raw = serde_json::to_string(&v)
                    .map_err(|e| NativeError::invalid_argument(format!("invalid to-device event: {e}")))?;
                serde_json::from_str(&raw)
                    .map_err(|e| NativeError::invalid_argument(format!("invalid to-device event: {e}")))
            })
            .collect::<Result<_, _>>()?;

        let mut device_lists = DeviceLists::default();
        device_lists.changed = input
            .changed
            .iter()
            .map(|u| parse_user_id(u))
            .collect::<Result<Vec<_>, _>>()?;
        device_lists.left = input
            .left
            .iter()
            .map(|u| parse_user_id(u))
            .collect::<Result<Vec<_>, _>>()?;

        let mut counts = BTreeMap::new();
        for (k, v) in input.counts {
            let uint = UInt::new(v).ok_or_else(|| {
                NativeError::invalid_argument(format!("count for {k} exceeds UInt max"))
            })?;
            counts.insert(ruma::OneTimeKeyAlgorithm::from(k), uint);
        }

        let unused_fallback = input.unused_fallback.map(|list| {
            list.into_iter()
                .map(ruma::OneTimeKeyAlgorithm::from)
                .collect::<Vec<_>>()
        });

        let sync_changes = EncryptionSyncChanges {
            to_device_events,
            changed_devices: &device_lists,
            one_time_keys_counts: &counts,
            unused_fallback_keys: unused_fallback.as_deref(),
            next_batch_token: None,
        };

        let decryption_settings = DecryptionSettings {
            sender_device_trust_requirement: TrustRequirement::Untrusted,
        };

        let (processed, _room_keys) = self
            .machine
            .receive_sync_changes(sync_changes, &decryption_settings)
            .await
            .map_err(map_olm_error)?;

        let mut out = Vec::with_capacity(processed.len());
        for item in processed {
            let raw_str = item.as_raw().json().get();
            let parsed_event: Value = serde_json::from_str(raw_str)
                .map_err(|e| NativeError::failed(format!("failed to parse processed event: {e}")))?;
            let scrubbed = scrub_to_device_event(parsed_event);
            match item {
                ProcessedToDeviceEvent::Decrypted { encryption_info, .. } => {
                    out.push(CoreToDeviceDto::Decrypted {
                        event: scrubbed,
                        sender: encryption_info.sender.to_string(),
                        sender_device: encryption_info.sender_device.map(|d| d.to_string()),
                    });
                }
                ProcessedToDeviceEvent::PlainText(_) => {
                    out.push(CoreToDeviceDto::Plaintext { event: scrubbed });
                }
                ProcessedToDeviceEvent::UnableToDecrypt { .. } => {
                    out.push(CoreToDeviceDto::Undecryptable { event: scrubbed });
                }
                ProcessedToDeviceEvent::Invalid(_) => {
                    out.push(CoreToDeviceDto::Invalid { event: scrubbed });
                }
            }
        }
        Ok(out)
    }

    pub async fn outgoing_requests(&self) -> Result<Vec<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("read outgoing requests")?;
        let requests = self
            .machine
            .outgoing_requests()
            .await
            .map_err(map_crypto_store_error)?;
        requests.into_iter().map(outgoing_request_dto).collect()
    }

    pub async fn mark_request_as_sent(
        &self,
        id: &str,
        kind: &str,
        response_body: &str,
    ) -> Result<(), NativeError> {
        self.ensure_read_write("mark request as sent")?;
        if id.is_empty() {
            return Err(NativeError::invalid_argument("request id must not be empty"));
        }
        let http_resp = http::Response::builder()
            .status(200)
            .body(response_body.as_bytes())
            .map_err(|e| NativeError::invalid_argument(format!("invalid response: {e}")))?;
        let txn_id = OwnedTransactionId::from(id);

        match kind {
            "keys-upload" => {
                let r = KeysUploadResponse::try_from_http_response(http_resp)
                    .map_err(|e| NativeError::invalid_argument(format!("invalid keys-upload response: {e}")))?;
                self.machine
                    .mark_request_as_sent(&txn_id, AnyIncomingResponse::KeysUpload(&r))
                    .await
                    .map_err(map_olm_error)
            }
            "keys-query" => {
                let r = KeysQueryResponse::try_from_http_response(http_resp)
                    .map_err(|e| NativeError::invalid_argument(format!("invalid keys-query response: {e}")))?;
                self.machine
                    .mark_request_as_sent(&txn_id, AnyIncomingResponse::KeysQuery(&r))
                    .await
                    .map_err(map_olm_error)
            }
            "keys-claim" => {
                let r = KeysClaimResponse::try_from_http_response(http_resp)
                    .map_err(|e| NativeError::invalid_argument(format!("invalid keys-claim response: {e}")))?;
                self.machine
                    .mark_request_as_sent(&txn_id, AnyIncomingResponse::KeysClaim(&r))
                    .await
                    .map_err(map_olm_error)
            }
            "to-device" => {
                let r = ToDeviceResponse::try_from_http_response(http_resp)
                    .map_err(|e| NativeError::invalid_argument(format!("invalid to-device response: {e}")))?;
                self.machine
                    .mark_request_as_sent(&txn_id, AnyIncomingResponse::ToDevice(&r))
                    .await
                    .map_err(map_olm_error)
            }
            "signature-upload" => {
                let r = SignatureUploadResponse::try_from_http_response(http_resp)
                    .map_err(|e| NativeError::invalid_argument(format!("invalid signature-upload response: {e}")))?;
                self.machine
                    .mark_request_as_sent(&txn_id, AnyIncomingResponse::SignatureUpload(&r))
                    .await
                    .map_err(map_olm_error)
            }
            "room-message" => {
                let r = RoomMessageResponse::try_from_http_response(http_resp)
                    .map_err(|e| NativeError::invalid_argument(format!("invalid room-message response: {e}")))?;
                self.machine
                    .mark_request_as_sent(&txn_id, AnyIncomingResponse::RoomMessage(&r))
                    .await
                    .map_err(map_olm_error)
            }
            _ => Ok(()),
        }
    }

    pub async fn update_tracked_users(&self, users: &[String]) -> Result<(), NativeError> {
        self.ensure_read_write("update tracked users")?;
        let parsed = parse_users(users)?;
        self.machine
            .update_tracked_users(parsed.iter().map(AsRef::as_ref))
            .await
            .map_err(map_crypto_store_error)
    }

    pub async fn query_keys_for_users(
        &self,
        users: &[String],
    ) -> Result<OutgoingRequestDto, NativeError> {
        self.ensure_read_write("query keys for users")?;
        let parsed = parse_users(users)?;
        let (req_id, req) = self
            .machine
            .query_keys_for_users(parsed.iter().map(AsRef::as_ref));
        keys_query_dto(req_id.to_string(), &req)
    }

    pub async fn get_missing_sessions(
        &self,
        users: &[String],
    ) -> Result<Option<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("get missing sessions")?;
        let parsed = parse_users(users)?;
        match self
            .machine
            .get_missing_sessions(parsed.iter().map(AsRef::as_ref))
            .await
            .map_err(map_crypto_store_error)?
        {
            Some((txn_id, req)) => Ok(Some(keys_claim_dto(txn_id.to_string(), &req)?)),
            None => Ok(None),
        }
    }

    pub async fn set_room_encryption(
        &self,
        room_id: &str,
        options: RoomEncryptionOptionsDto,
    ) -> Result<(), NativeError> {
        self.ensure_read_write("set room encryption")?;
        let room = parse_room_id(room_id)?;
        let settings = RoomSettings {
            algorithm: EventEncryptionAlgorithm::from(ROOM_ALGORITHM),
            encrypt_state_events: options.encrypt_state_events,
            only_allow_trusted_devices: options.only_allow_trusted_devices,
            session_rotation_period: options.rotation_period_ms.map(Duration::from_millis),
            session_rotation_period_messages: options
                .rotation_period_messages
                .map(|n| usize::try_from(n).unwrap_or(usize::MAX)),
        };
        self.machine
            .set_room_settings(&room, &settings)
            .await
            .map_err(|e| match e {
                SetRoomSettingsError::EncryptionDowngrade => {
                    NativeError::new(NativeErrorCode::SettingsWritten, e.to_string())
                }
                SetRoomSettingsError::InvalidSettings => NativeError::invalid_argument(e.to_string()),
                SetRoomSettingsError::Store(se) => map_crypto_store_error(se),
            })
    }

    pub async fn get_room_encryption(
        &self,
        room_id: &str,
    ) -> Result<Option<RoomEncryptionSettingsDto>, NativeError> {
        let room = parse_room_id(room_id)?;
        let settings = self
            .machine
            .room_settings(&room)
            .await
            .map_err(map_crypto_store_error)?;
        Ok(settings.map(|s| RoomEncryptionSettingsDto {
            algorithm: s.algorithm.as_str().to_owned(),
            only_allow_trusted_devices: s.only_allow_trusted_devices,
            encrypt_state_events: s.encrypt_state_events,
            rotation_period_ms: s
                .session_rotation_period
                .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX)),
            rotation_period_messages: s
                .session_rotation_period_messages
                .map(|n| u64::try_from(n).unwrap_or(u64::MAX)),
        }))
    }

    pub async fn share_room_key(
        &self,
        room_id: &str,
        users: &[String],
        options: RoomEncryptionOptionsDto,
    ) -> Result<Vec<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("share room key")?;
        let room = parse_room_id(room_id)?;
        let parsed_users = parse_users(users)?;
        let mut settings = EncryptionSettings::default();
        settings.algorithm = EventEncryptionAlgorithm::from(ROOM_ALGORITHM);
        settings.encrypt_state_events = options.encrypt_state_events;
        if options.only_allow_trusted_devices {
            settings.sharing_strategy = CollectStrategy::OnlyTrustedDevices;
        }
        if let Some(ms) = options.rotation_period_ms {
            settings.rotation_period = Duration::from_millis(ms);
        }
        if let Some(msgs) = options.rotation_period_messages {
            settings.rotation_period_msgs = msgs;
        }

        let requests = self
            .machine
            .share_room_key(&room, parsed_users.iter().map(AsRef::as_ref), settings)
            .await
            .map_err(map_olm_error)?;

        requests
            .into_iter()
            .map(|r| to_device_dto(r.txn_id.to_string(), r.deref()))
            .collect()
    }

    async fn usable_session(&self, room_id: &RoomId) -> Result<String, NativeError> {
        let settings = self
            .machine
            .room_settings(room_id)
            .await
            .map_err(map_crypto_store_error)?;
        if settings.is_some_and(|s| s.algorithm.as_str() != ROOM_ALGORITHM) {
            return Err(NativeError::new(
                NativeErrorCode::NotHybrid,
                "the room's settings name another algorithm than the hybrid room algorithm",
            ));
        }

        let session = match self.machine.store().get_outbound_group_session(room_id).await {
            Ok(Some(s)) => s,
            Ok(None) => {
                return Err(NativeError::new(
                    NativeErrorCode::RoomKeyNotShared,
                    "no room key was shared in this room: share first",
                ));
            }
            Err(e) => return Err(map_crypto_store_error(e)),
        };

        let id = session.session_id().to_owned();
        if !session.shared() {
            return Err(NativeError::new(
                NativeErrorCode::RoomKeyNotShared,
                "the room key's share is not complete: send its requests first",
            ));
        }
        let is_unsaved = self
            .unsaved_sessions
            .lock()
            .map(|u| u.contains(&id))
            .unwrap_or(false);
        if session.invalidated() || session.expired() || is_unsaved {
            return Err(NativeError::new(
                NativeErrorCode::RoomKeyNotShared,
                "the room key must be replaced: share again",
            ));
        }

        let pickle = session.pickle().await;
        let period = session.settings().rotation_period.max(MIN_ROTATION_PERIOD);
        let created = u64::from(pickle.creation_time.get());
        let now = u64::from(SecondsSinceUnixEpoch::now().get());
        if now + EXPIRY_MARGIN.as_secs() >= created.saturating_add(period.as_secs()) {
            return Err(NativeError::new(
                NativeErrorCode::RoomKeyNotShared,
                "the room key is about to expire: share again",
            ));
        }

        Ok(id)
    }

    pub async fn encrypt_room_event(
        &self,
        room_id: &str,
        event_type: &str,
        content_json: &str,
    ) -> Result<String, NativeError> {
        self.ensure_read_write("encrypt room event")?;
        let room = parse_room_id(room_id)?;
        if event_type.is_empty() {
            return Err(NativeError::invalid_argument("event type must not be empty"));
        }
        let content = parse_content_object::<AnyMessageLikeEventContent>(content_json)?;
        let _held = self.encrypt_gate.lock().await;
        let session_id = self.usable_session(&room).await?;
        match self
            .machine
            .encrypt_room_event_raw(&room, event_type, &content)
            .await
        {
            Ok(res) => serde_json::to_string(&res.content)
                .map_err(|e| NativeError::failed(format!("failed to serialize encrypted event: {e}"))),
            Err(err) => {
                if let Ok(mut unsaved) = self.unsaved_sessions.lock() {
                    unsaved.insert(session_id);
                }
                let _ = self.machine.discard_room_key(&room).await;
                Err(map_megolm_error(err))
            }
        }
    }

    pub async fn encrypt_state_event(
        &self,
        room_id: &str,
        event_type: &str,
        state_key: &str,
        content_json: &str,
    ) -> Result<String, NativeError> {
        self.ensure_read_write("encrypt state event")?;
        let room = parse_room_id(room_id)?;
        if event_type.is_empty() {
            return Err(NativeError::invalid_argument("event type must not be empty"));
        }
        let content = parse_content_object::<AnyStateEventContent>(content_json)?;
        let _held = self.encrypt_gate.lock().await;
        let session_id = self.usable_session(&room).await?;
        match self
            .machine
            .encrypt_state_event_raw(&room, event_type, state_key, &content)
            .await
        {
            Ok(res) => serde_json::to_string(&res)
                .map_err(|e| NativeError::failed(format!("failed to serialize encrypted state: {e}"))),
            Err(err) => {
                if let Ok(mut unsaved) = self.unsaved_sessions.lock() {
                    unsaved.insert(session_id);
                }
                let _ = self.machine.discard_room_key(&room).await;
                Err(map_megolm_error(err))
            }
        }
    }

    pub async fn discard_room_key(&self, room_id: &str) -> Result<bool, NativeError> {
        self.ensure_read_write("discard room key")?;
        let room = parse_room_id(room_id)?;
        self.machine
            .discard_room_key(&room)
            .await
            .map_err(map_crypto_store_error)
    }

    pub async fn decrypt_room_event(
        &self,
        room_id: &str,
        event_json: &str,
    ) -> Result<CoreDecryptedDto, NativeError> {
        let room = parse_room_id(room_id)?;
        let label: Value = serde_json::from_str(event_json)
            .map_err(|e| NativeError::invalid_argument(format!("the event must be JSON: {e}")))?;
        let raw: Raw<EncryptedEvent> = serde_json::from_str(event_json)
            .map_err(|e| NativeError::invalid_argument(format!("the event must be JSON: {e}")))?;

        if label["content"]["algorithm"] != ROOM_ALGORITHM {
            return Err(NativeError::new(
                NativeErrorCode::NotHybrid,
                "not a hybrid room event",
            ));
        }

        let settings = DecryptionSettings {
            sender_device_trust_requirement: TrustRequirement::Untrusted,
        };
        let decrypted = self
            .machine
            .decrypt_room_event(&raw, &room, &settings)
            .await
            .map_err(map_megolm_error)?;

        let info = &decrypted.encryption_info;
        let AlgorithmInfo::MegolmV1AesSha2 {
            curve25519_key,
            session_id: Some(session_id),
            ..
        } = &info.algorithm_info
        else {
            return Err(NativeError::new(
                NativeErrorCode::NotHybrid,
                "the event names no room key",
            ));
        };

        let session = self
            .machine
            .store()
            .get_inbound_group_session(&room, session_id)
            .await
            .map_err(map_crypto_store_error)?;
        let Some(session) = session.filter(|s| s.algorithm().as_str() == ROOM_ALGORITHM) else {
            return Err(NativeError::new(
                NativeErrorCode::NotHybrid,
                "the room key does not record the hybrid room algorithm",
            ));
        };

        let owner = room_key_owner(&session.sender_data);
        let trust = sender_trust(&info.verification_state);
        let (Some(owner), Some(trust)) = (owner, trust) else {
            return Err(NativeError::new(
                NativeErrorCode::SenderMismatch,
                "the room key's sender is not known: the event's sender cannot be confirmed",
            ));
        };
        if owner != info.sender {
            return Err(NativeError::new(
                NativeErrorCode::SenderMismatch,
                format!(
                    "the event claims sender {}, but its room key was sent by {owner}",
                    info.sender
                ),
            ));
        }

        let message_index = match raw.deserialize().map(|e| e.content.scheme) {
            Ok(RoomEventEncryptionScheme::XMegolmV1AesSha2OlmMlkem768(c)) => {
                c.ciphertext.message_index()
            }
            _ => {
                return Err(NativeError::new(
                    NativeErrorCode::NotHybrid,
                    "not a hybrid room event",
                ));
            }
        };

        let plaintext_event: Value = serde_json::from_str(decrypted.event.json().get())
            .map_err(|e| NativeError::failed(format!("failed to parse decrypted event: {e}")))?;

        Ok(CoreDecryptedDto {
            event: plaintext_event,
            sender: info.sender.to_string(),
            sender_device: info.sender_device.as_ref().map(|d| d.to_string()),
            algorithm: ROOM_ALGORITHM.to_owned(),
            trust: trust.to_owned(),
            shield_strict: shield_dto(info.verification_state.to_shield_state_strict()),
            shield_lax: shield_dto(info.verification_state.to_shield_state_lax()),
            session_id: session_id.clone(),
            message_index,
            sender_curve25519_key: curve25519_key.clone(),
        })
    }

    pub async fn identity(&self, user_id: &str) -> Result<Option<CoreIdentityDto>, NativeError> {
        let user = parse_user_id(user_id)?;
        let id = self
            .machine
            .get_identity(&user, Some(Duration::from_secs(1)))
            .await
            .map_err(map_crypto_store_error)?;
        let Some(id) = id else {
            return Ok(None);
        };
        match id {
            UserIdentity::Own(own) => {
                let master_key = own
                    .master_key()
                    .get_first_key()
                    .map(|k| k.to_base64())
                    .unwrap_or_default();
                Ok(Some(CoreIdentityDto {
                    own: true,
                    master_key,
                    verified: own.is_verified(),
                    needs_approval: false,
                    verification_violation: own.has_verification_violation(),
                }))
            }
            UserIdentity::Other(other) => {
                let master_key = other
                    .master_key()
                    .get_first_key()
                    .map(|k| k.to_base64())
                    .unwrap_or_default();
                Ok(Some(CoreIdentityDto {
                    own: false,
                    master_key,
                    verified: other.is_verified(),
                    needs_approval: other.identity_needs_user_approval(),
                    verification_violation: other.has_verification_violation(),
                }))
            }
        }
    }

    pub async fn pin_identity(&self, user_id: &str) -> Result<(), NativeError> {
        self.ensure_read_write("pin identity")?;
        let user = parse_user_id(user_id)?;
        let id = self
            .machine
            .get_identity(&user, Some(Duration::from_secs(1)))
            .await
            .map_err(map_crypto_store_error)?;
        let Some(UserIdentity::Other(other)) = id else {
            return Err(NativeError::failed("no other user's identity to pin"));
        };
        other
            .pin_current_master_key()
            .await
            .map_err(map_crypto_store_error)
    }

    pub async fn withdraw_verification(&self, user_id: &str) -> Result<(), NativeError> {
        self.ensure_read_write("withdraw verification")?;
        let user = parse_user_id(user_id)?;
        let id = self
            .machine
            .get_identity(&user, Some(Duration::from_secs(1)))
            .await
            .map_err(map_crypto_store_error)?;
        let Some(id) = id else {
            return Err(NativeError::failed("no identity to withdraw the verification of"));
        };
        match id {
            UserIdentity::Own(own) => own
                .withdraw_verification()
                .await
                .map_err(map_crypto_store_error),
            UserIdentity::Other(other) => other
                .withdraw_verification()
                .await
                .map_err(map_crypto_store_error),
        }
    }

    pub async fn devices(&self, user_id: &str) -> Result<Vec<CoreDeviceDto>, NativeError> {
        let user = parse_user_id(user_id)?;
        let devices = self
            .machine
            .get_user_devices(&user, None)
            .await
            .map_err(map_crypto_store_error)?;
        Ok(devices
            .devices()
            .filter(|d| !d.is_deleted())
            .map(|d| CoreDeviceDto {
                device_id: d.device_id().to_string(),
                display_name: d.display_name().map(ToOwned::to_owned),
                signed_by_owner: d.is_cross_signed_by_owner(),
                verified: d.is_verified(),
                blacklisted: d.is_blacklisted(),
            })
            .collect())
    }

    pub async fn cross_signing_status(&self) -> CoreCrossSigningDto {
        let s = self.machine.cross_signing_status().await;
        CoreCrossSigningDto {
            has_master: s.has_master,
            has_self_signing: s.has_self_signing,
            has_user_signing: s.has_user_signing,
        }
    }

    pub async fn bootstrap_cross_signing(&self) -> Result<CoreBootstrapDto, NativeError> {
        self.ensure_read_write("bootstrap cross-signing")?;
        // Never reset: keys this device already holds are reused.
        let CrossSigningBootstrapRequests {
            upload_keys_req,
            upload_signing_keys_req,
            upload_signatures_req,
        } = self
            .machine
            .bootstrap_cross_signing(false)
            .await
            .map_err(|e| NativeError::failed(e.to_string()))?;

        let keys_upload = upload_keys_req.map(outgoing_request_dto).transpose()?;
        let signing_keys = upload_signing_keys_dto(&upload_signing_keys_req)?;
        let signatures = signature_upload_dto(None, &upload_signatures_req)?;
        Ok(CoreBootstrapDto { keys_upload, signing_keys, signatures })
    }

    pub async fn request_missing_secrets(&self) -> Result<bool, NativeError> {
        self.ensure_read_write("request missing secrets")?;
        self.machine
            .query_missing_secrets_from_other_sessions()
            .await
            .map_err(map_crypto_store_error)
    }

    pub async fn request_verification(
        &self,
        user_id: &str,
        device_id: &str,
    ) -> Result<RequestVerificationResultDto, NativeError> {
        self.ensure_read_write("request verification")?;
        let user = parse_user_id(user_id)?;
        let methods = supported_verification_methods();
        let (req, out) = if device_id.is_empty() {
            if user != self.machine.user_id() {
                return Err(NativeError::invalid_argument(
                    "a device is needed to verify another user",
                ));
            }
            let id = self
                .machine
                .get_identity(&user, Some(Duration::from_secs(1)))
                .await
                .map_err(map_crypto_store_error)?;
            let Some(UserIdentity::Own(own)) = id else {
                return Err(NativeError::failed("our own identity is not known yet"));
            };
            own.request_verification_with_methods(methods)
                .await
                .map_err(map_crypto_store_error)?
        } else {
            let dev = parse_device_id(device_id)?;
            let device = self
                .machine
                .get_device(&user, &dev, None)
                .await
                .map_err(map_crypto_store_error)?
                .ok_or_else(|| NativeError::invalid_argument("unknown device"))?;
            device.request_verification_with_methods(methods)
        };
        Ok(RequestVerificationResultDto {
            flow_id: req.flow_id().as_str().to_owned(),
            request: outgoing_verification_request_dto(out)?,
        })
    }

    pub fn verification(
        &self,
        user_id: &str,
        flow_id: &str,
    ) -> Result<Option<CoreVerificationDto>, NativeError> {
        let user = parse_user_id(user_id)?;
        if flow_id.is_empty() {
            return Err(NativeError::invalid_argument("flowId must not be empty"));
        }
        let req = self.machine.get_verification_request(&user, flow_id);
        let from_req = req.as_ref().and_then(|r| match r.state() {
            VerificationRequestState::Transitioned { verification, .. } => Some(verification),
            _ => None,
        });
        let verif = from_req.or_else(|| self.machine.get_verification(&user, flow_id));

        if req.is_none() && verif.is_none() {
            return Ok(None);
        }

        let (sas, qr) = match verif {
            Some(Verification::SasV1(s)) => (Some(*s), None),
            Some(Verification::QrV1(q)) => (None, Some(*q)),
            _ => (None, None),
        };

        let phase = verification_phase(req.as_ref(), sas.as_ref(), qr.as_ref());
        let cancel_info = req
            .as_ref()
            .and_then(|r| r.cancel_info())
            .or_else(|| sas.as_ref().and_then(|s| s.cancel_info()))
            .or_else(|| qr.as_ref().and_then(|q| q.cancel_info()));

        let emoji = if (phase == "emoji" || phase == "confirmed") && sas.is_some() {
            sas.as_ref().and_then(|s| s.emoji()).map(|list| {
                list.into_iter()
                    .map(|e| VerificationEmojiDto {
                        symbol: e.symbol.to_owned(),
                        description: e.description.to_owned(),
                    })
                    .collect()
            })
        } else {
            None
        };

        let qr_code = if phase == "qr-shown" {
            qr.as_ref()
                .and_then(|q| q.to_bytes().ok())
                .map(|bytes| URL_SAFE_NO_PAD.encode(bytes))
        } else {
            None
        };

        Ok(Some(CoreVerificationDto {
            flow_id: flow_id.to_owned(),
            other_user_id: req
                .as_ref()
                .map(|r| r.other_user().to_string())
                .unwrap_or_else(|| user.to_string()),
            other_device_id: req
                .as_ref()
                .and_then(|r| r.other_device_id().map(|d| d.to_string())),
            we_started: req
                .as_ref()
                .map(|r| r.we_started())
                .unwrap_or_else(|| {
                    sas.as_ref()
                        .map(|s| s.we_started())
                        .or_else(|| qr.as_ref().map(|q| q.we_started()))
                        .unwrap_or(false)
                }),
            phase: phase.to_owned(),
            emoji,
            qr_code,
            cancel_reason: cancel_info.map(|c| c.cancel_code().to_string()),
        }))
    }

    pub fn accept_verification(
        &self,
        user_id: &str,
        flow_id: &str,
    ) -> Result<Option<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("accept verification")?;
        let user = parse_user_id(user_id)?;
        let req = self
            .machine
            .get_verification_request(&user, flow_id)
            .ok_or_else(|| {
                NativeError::new(
                    NativeErrorCode::UnknownVerification,
                    "no verification request with this id",
                )
            })?;
        req.accept_with_methods(supported_verification_methods())
            .map(outgoing_verification_request_dto)
            .transpose()
    }

    pub async fn start_sas(
        &self,
        user_id: &str,
        flow_id: &str,
    ) -> Result<Option<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("start SAS verification")?;
        let user = parse_user_id(user_id)?;
        let req = self
            .machine
            .get_verification_request(&user, flow_id)
            .ok_or_else(|| {
                NativeError::new(
                    NativeErrorCode::UnknownVerification,
                    "no verification request with this id",
                )
            })?;
        let started = req.start_sas().await.map_err(map_crypto_store_error)?;
        started
            .map(|(_, out)| outgoing_verification_request_dto(out))
            .transpose()
    }

    pub fn accept_sas(
        &self,
        user_id: &str,
        flow_id: &str,
    ) -> Result<Option<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("accept SAS verification")?;
        let user = parse_user_id(user_id)?;
        let sas = self.lookup_sas(&user, flow_id).ok_or_else(|| {
            NativeError::new(
                NativeErrorCode::UnknownVerification,
                "no emoji comparison with this id",
            )
        })?;
        sas.accept()
            .map(outgoing_verification_request_dto)
            .transpose()
    }

    pub async fn confirm_sas(
        &self,
        user_id: &str,
        flow_id: &str,
    ) -> Result<Vec<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("confirm SAS verification")?;
        let user = parse_user_id(user_id)?;
        let sas = self.lookup_sas(&user, flow_id).ok_or_else(|| {
            NativeError::new(
                NativeErrorCode::UnknownVerification,
                "no emoji comparison with this id",
            )
        })?;
        let (requests, sig_req) = sas.confirm().await.map_err(map_crypto_store_error)?;
        let mut out = requests
            .into_iter()
            .map(outgoing_verification_request_dto)
            .collect::<Result<Vec<_>, _>>()?;
        if let Some(sig) = sig_req {
            out.push(signature_upload_dto(None, &sig)?);
        }
        Ok(out)
    }

    pub fn cancel_verification(
        &self,
        user_id: &str,
        flow_id: &str,
        code: Option<&str>,
    ) -> Result<Option<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("cancel verification")?;
        let user = parse_user_id(user_id)?;
        let req = self.machine.get_verification_request(&user, flow_id);
        let from_req = req.as_ref().and_then(|r| match r.state() {
            VerificationRequestState::Transitioned { verification, .. } => Some(verification),
            _ => None,
        });
        let verif = from_req.or_else(|| self.machine.get_verification(&user, flow_id));

        if let Some(Verification::SasV1(sas)) = &verif {
            if !sas.is_cancelled() && !sas.is_done() {
                let out = match code {
                    Some(c) => sas.cancel_with_code(c.into()),
                    None => sas.cancel(),
                };
                return out.map(outgoing_verification_request_dto).transpose();
            }
        }
        if let Some(Verification::QrV1(qr)) = &verif {
            if !qr.is_cancelled() && !qr.is_done() {
                let out = match code {
                    Some(c) => qr.cancel_with_code(c.into()),
                    None => qr.cancel(),
                };
                return out.map(outgoing_verification_request_dto).transpose();
            }
        }
        if let Some(req) = req {
            return req
                .cancel()
                .map(outgoing_verification_request_dto)
                .transpose();
        }
        Err(NativeError::new(
            NativeErrorCode::UnknownVerification,
            "no verification with this id",
        ))
    }

    pub async fn show_qr_code(&self, user_id: &str, flow_id: &str) -> Result<bool, NativeError> {
        self.ensure_read_write("show QR code")?;
        let user = parse_user_id(user_id)?;
        let req = self
            .machine
            .get_verification_request(&user, flow_id)
            .ok_or_else(|| {
                NativeError::new(
                    NativeErrorCode::UnknownVerification,
                    "no verification request with this id",
                )
            })?;
        let qr = req
            .generate_qr_code()
            .await
            .map_err(map_crypto_store_error)?;
        Ok(qr.is_some())
    }

    pub async fn scan_qr_code(
        &self,
        user_id: &str,
        flow_id: &str,
        data: &[u8],
    ) -> Result<Option<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("scan QR code")?;
        let user = parse_user_id(user_id)?;
        if data.is_empty() || data.len() > MAX_QR_BYTES {
            return Err(NativeError::invalid_argument("not a QR code's bytes"));
        }
        let req = self
            .machine
            .get_verification_request(&user, flow_id)
            .ok_or_else(|| {
                NativeError::new(
                    NativeErrorCode::UnknownVerification,
                    "no verification request with this id",
                )
            })?;
        let scan = QrVerificationData::from_bytes(data.to_vec())
            .map_err(|e| NativeError::invalid_argument(format!("invalid QR bytes: {e}")))?;
        let qr = req
            .scan_qr_code(scan)
            .await
            .map_err(|e| NativeError::invalid_argument(e.to_string()))?;
        match qr {
            Some(q) => q
                .reciprocate()
                .map(outgoing_verification_request_dto)
                .transpose(),
            None => Ok(None),
        }
    }

    pub fn confirm_qr_scanned(
        &self,
        user_id: &str,
        flow_id: &str,
    ) -> Result<Vec<OutgoingRequestDto>, NativeError> {
        self.ensure_read_write("confirm QR scanned")?;
        let user = parse_user_id(user_id)?;
        let req = self.machine.get_verification_request(&user, flow_id);
        let from_req = req.as_ref().and_then(|r| match r.state() {
            VerificationRequestState::Transitioned { verification, .. } => Some(verification),
            _ => None,
        });
        let verif = from_req.or_else(|| self.machine.get_verification(&user, flow_id));
        let Some(Verification::QrV1(qr)) = verif else {
            return Err(NativeError::new(
                NativeErrorCode::UnknownVerification,
                "no QR verification with this id",
            ));
        };
        match qr.confirm_scanning() {
            Some(out) => Ok(vec![outgoing_verification_request_dto(out)?]),
            None => Ok(Vec::new()),
        }
    }

    pub async fn prekey_health(&self) -> Result<CorePrekeyHealthDto, NativeError> {
        let health = self
            .machine
            .hybrid_prekey_health()
            .await
            .map_err(map_crypto_store_error)?;
        Ok(CorePrekeyHealthDto {
            needs_retirement: health.needs_retirement,
            waiting_for_upload: health.waiting_for_upload,
            waiting_reports: u64::from(health.waiting_reports),
            rotation_held_back: health.rotation_held_back.map(|r| format!("{r:?}")),
            last_error: health.last_error.map(|e| e.to_string()),
        })
    }

    pub async fn retire_after_restore(&self, force: bool) -> Result<(), NativeError> {
        self.ensure_read_write("retire prekeys after restore")?;
        if !force {
            let health = self
                .machine
                .hybrid_prekey_health()
                .await
                .map_err(map_crypto_store_error)?;
            if !health.needs_retirement {
                return Err(NativeError::new(
                    NativeErrorCode::RetirementNotNeeded,
                    "the prekeys' health does not report needsRetirement: retiring now would lose first messages on their way",
                ));
            }
        }
        self.machine
            .hybrid_retire_after_restore()
            .await
            .map_err(map_olm_error)
    }

    pub async fn room_key_counts(&self) -> Result<RoomKeyCountsDto, NativeError> {
        let counts = self
            .machine
            .backup_machine()
            .room_key_counts()
            .await
            .map_err(map_crypto_store_error)?;
        Ok(RoomKeyCountsDto {
            total: u64::try_from(counts.total).unwrap_or(u64::MAX),
            backed_up: u64::try_from(counts.backed_up).unwrap_or(u64::MAX),
        })
    }

    // ---- Durable SQLite KV accessors (paired with DriverStorage) ----

    pub fn kv_get(&self, key: &str) -> Result<Option<Vec<u8>>, NativeError> {
        self.require_kv()?.get(key)
    }

    pub fn kv_set(&self, key: &str, value: &[u8]) -> Result<(), NativeError> {
        self.require_kv()?.set(key, value)
    }

    pub fn kv_delete(&self, key: &str) -> Result<(), NativeError> {
        self.require_kv()?.delete(key)
    }

    pub fn kv_keys_with_prefix(&self, prefix: &str) -> Result<Vec<String>, NativeError> {
        self.require_kv()?.keys_with_prefix(prefix)
    }

    pub fn kv_write_batch(&self, entries: &[KvWriteEntry]) -> Result<(), NativeError> {
        let decoded = entries
            .iter()
            .map(|e| {
                let bytes = match &e.value_base64 {
                    Some(b64) => Some(
                        base64::engine::general_purpose::STANDARD
                            .decode(b64)
                            .map_err(|err| NativeError::invalid_argument(format!("invalid base64 KV value: {err}")))?,
                    ),
                    None => None,
                };
                Ok((e.key.clone(), bytes))
            })
            .collect::<Result<Vec<_>, NativeError>>()?;
        self.require_kv()?.write_batch(&decoded)
    }

    pub fn kv_clear(&self) -> Result<(), NativeError> {
        self.require_kv()?.clear()
    }

    fn require_kv(&self) -> Result<&NativeKvStore, NativeError> {
        self.kv
            .as_ref()
            .ok_or_else(|| NativeError::failed("no durable KV store on an in-memory machine"))
    }

    fn lookup_sas(&self, user_id: &UserId, flow_id: &str) -> Option<matrix_sdk_crypto::Sas> {
        let req = self.machine.get_verification_request(user_id, flow_id);
        let from_req = req.as_ref().and_then(|r| match r.state() {
            VerificationRequestState::Transitioned { verification, .. } => Some(verification),
            _ => None,
        });
        let verif = from_req.or_else(|| self.machine.get_verification(user_id, flow_id));
        match verif {
            Some(Verification::SasV1(sas)) => Some(*sas),
            _ => None,
        }
    }
}

fn derive_sqlite_key(passphrase: &str) -> Result<Zeroizing<[u8; 32]>, NativeError> {
    if passphrase.is_empty() {
        return Err(NativeError::invalid_argument("passphrase must not be empty"));
    }
    let hk = Hkdf::<Sha256>::new(Some(b"hybrid-native-crypto-store-v1"), passphrase.as_bytes());
    let mut key = Zeroizing::new([0u8; 32]);
    hk.expand(b"sqlite-store-key-v1", key.as_mut())
        .map_err(|_| NativeError::failed("HKDF key derivation failed"))?;
    Ok(key)
}

fn verify_passphrase_mode(store_dir: &Path, passphrase: Option<&str>) -> Result<(), NativeError> {
    let db_path = store_dir.join(CRYPTO_DB_FILENAME);
    if !db_path.exists() {
        return Ok(());
    }
    let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| NativeError::store_unavailable(format!("failed to inspect crypto db: {e}")))?;
    conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;")
        .map_err(|e| NativeError::store_unavailable(format!("failed to configure crypto db inspection: {e}")))?;

    let kv_exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| NativeError::store_unavailable(format!("failed to inspect crypto db schema: {e}")))?;
    if !kv_exists {
        return Ok(());
    }

    let has_cipher: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM kv WHERE key = 'cipher')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| NativeError::store_unavailable(format!("failed to inspect crypto db cipher: {e}")))?;
    let has_account: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM kv WHERE key = 'account')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| NativeError::store_unavailable(format!("failed to inspect crypto db account: {e}")))?;

    if has_cipher && passphrase.is_none() {
        return Err(NativeError::wrong_passphrase(
            "store is encrypted and requires a passphrase",
        ));
    }
    if !has_cipher && has_account && passphrase.is_some() {
        return Err(NativeError::wrong_passphrase(
            "store was created without a passphrase",
        ));
    }
    Ok(())
}

fn verify_decrypt_only_crypto_db(
    store_dir: &Path,
    passphrase: Option<&str>,
) -> Result<(), NativeError> {
    let db_path = store_dir.join(CRYPTO_DB_FILENAME);
    let conn = open_sqlite_read_only(&db_path)
        .map_err(|e| NativeError::store_unavailable(format!("failed to inspect crypto db: {e}")))?;

    let kv_exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| NativeError::store_unavailable(format!("failed to inspect crypto db schema: {e}")))?;
    if !kv_exists {
        return Err(NativeError::store_incomplete(
            "crypto store schema is not initialized",
        ));
    }

    let has_account: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM kv WHERE key = 'account')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| NativeError::store_unavailable(format!("failed to inspect crypto db account: {e}")))?;
    if !has_account {
        return Err(NativeError::store_incomplete(
            "crypto store account has not been initialized",
        ));
    }

    let has_cipher: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM kv WHERE key = 'cipher')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| NativeError::store_unavailable(format!("failed to inspect crypto db cipher: {e}")))?;

    if has_cipher && passphrase.is_none() {
        return Err(NativeError::wrong_passphrase(
            "store is encrypted and requires a passphrase",
        ));
    }
    if !has_cipher && passphrase.is_some() {
        return Err(NativeError::wrong_passphrase(
            "store was created without a passphrase",
        ));
    }
    Ok(())
}

fn parse_user_id(user_id: &str) -> Result<OwnedUserId, NativeError> {
    OwnedUserId::try_from(user_id)
        .map_err(|e| NativeError::invalid_argument(format!("invalid user id: {e}")))
}

fn parse_device_id(device_id: &str) -> Result<OwnedDeviceId, NativeError> {
    if device_id.is_empty() {
        return Err(NativeError::invalid_argument("deviceId must not be empty"));
    }
    Ok(OwnedDeviceId::from(device_id))
}

fn parse_room_id(room_id: &str) -> Result<OwnedRoomId, NativeError> {
    OwnedRoomId::try_from(room_id)
        .map_err(|e| NativeError::invalid_argument(format!("invalid room id: {e}")))
}

fn parse_users(users: &[String]) -> Result<Vec<OwnedUserId>, NativeError> {
    users.iter().map(|u| parse_user_id(u)).collect()
}

fn parse_content_object<T>(content_json: &str) -> Result<Raw<T>, NativeError> {
    let object: Map<String, Value> = serde_json::from_str(content_json).map_err(|e| {
        NativeError::invalid_argument(format!("the event content must be a JSON object: {e}"))
    })?;
    let raw = to_raw_value(&object)
        .map_err(|e| NativeError::invalid_argument(format!("invalid event content: {e}")))?;
    Ok(Raw::from_json(raw))
}

fn supported_verification_methods() -> Vec<VerificationMethod> {
    vec![
        VerificationMethod::SasV1,
        VerificationMethod::QrCodeShowV1,
        VerificationMethod::QrCodeScanV1,
        VerificationMethod::ReciprocateV1,
    ]
}

fn scrub_to_device_event(mut event: Value) -> Value {
    let Some(event_type) = event.get("type").and_then(Value::as_str).map(ToOwned::to_owned) else {
        return event;
    };
    let Some(content) = event.get("content").and_then(Value::as_object) else {
        return event;
    };
    if event_type == "m.room_key" || event_type == "m.forwarded_room_key" {
        let mut scrubbed = Map::new();
        for k in ["algorithm", "room_id", "session_id"] {
            if let Some(v) = content.get(k) {
                scrubbed.insert(k.to_owned(), v.clone());
            }
        }
        event["content"] = Value::Object(scrubbed);
    } else if event_type == "m.secret.send" || event_type == "io.element.msc4385.secret.push" {
        let mut scrubbed = Map::new();
        if let Some(v) = content.get("request_id") {
            scrubbed.insert("request_id".to_owned(), v.clone());
        }
        event["content"] = Value::Object(scrubbed);
    }
    event
}

fn outgoing_request_dto(req: OutgoingRequest) -> Result<OutgoingRequestDto, NativeError> {
    let id = req.request_id().to_string();
    match req.request() {
        AnyOutgoingRequest::KeysUpload(r) => {
            let mut map = Map::new();
            if let Some(dk) = &r.device_keys {
                map.insert("device_keys".to_owned(), serde_json::to_value(dk).map_err(ser_err)?);
            }
            map.insert("one_time_keys".to_owned(), serde_json::to_value(&r.one_time_keys).map_err(ser_err)?);
            map.insert("fallback_keys".to_owned(), serde_json::to_value(&r.fallback_keys).map_err(ser_err)?);
            Ok(OutgoingRequestDto {
                kind: "keys-upload".to_owned(),
                id: Some(id),
                body: serde_json::to_string(&Value::Object(map)).map_err(ser_err)?,
                event_type: None,
                txn_id: None,
                room_id: None,
            })
        }
        AnyOutgoingRequest::KeysQuery(r) => keys_query_dto(id, r),
        AnyOutgoingRequest::KeysClaim(r) => keys_claim_dto(id, r),
        AnyOutgoingRequest::ToDeviceRequest(r) => to_device_dto(id, r),
        AnyOutgoingRequest::SignatureUpload(r) => signature_upload_dto(Some(id), r),
        AnyOutgoingRequest::RoomMessage(r) => room_message_dto(id, r.as_ref()),
    }
}

fn keys_query_dto(
    id: String,
    r: &matrix_sdk_crypto::types::requests::KeysQueryRequest,
) -> Result<OutgoingRequestDto, NativeError> {
    let mut map = Map::new();
    if let Some(timeout) = &r.timeout {
        let ms = u64::try_from(timeout.as_millis())
            .map_err(|e| NativeError::failed(format!("timeout overflow: {e}")))?;
        map.insert("timeout".to_owned(), Value::from(ms));
    }
    map.insert("device_keys".to_owned(), serde_json::to_value(&r.device_keys).map_err(ser_err)?);
    Ok(OutgoingRequestDto {
        kind: "keys-query".to_owned(),
        id: Some(id),
        body: serde_json::to_string(&Value::Object(map)).map_err(ser_err)?,
        event_type: None,
        txn_id: None,
        room_id: None,
    })
}

fn keys_claim_dto(
    id: String,
    r: &ruma::api::client::keys::claim_keys::v3::Request,
) -> Result<OutgoingRequestDto, NativeError> {
    let mut map = Map::new();
    if let Some(timeout) = &r.timeout {
        let ms = u64::try_from(timeout.as_millis())
            .map_err(|e| NativeError::failed(format!("timeout overflow: {e}")))?;
        map.insert("timeout".to_owned(), Value::from(ms));
    }
    map.insert("one_time_keys".to_owned(), serde_json::to_value(&r.one_time_keys).map_err(ser_err)?);
    Ok(OutgoingRequestDto {
        kind: "keys-claim".to_owned(),
        id: Some(id),
        body: serde_json::to_string(&Value::Object(map)).map_err(ser_err)?,
        event_type: None,
        txn_id: None,
        room_id: None,
    })
}

fn to_device_dto(id: String, r: &OriginalToDeviceRequest) -> Result<OutgoingRequestDto, NativeError> {
    let mut map = Map::new();
    map.insert("messages".to_owned(), serde_json::to_value(&r.messages).map_err(ser_err)?);
    Ok(OutgoingRequestDto {
        kind: "to-device".to_owned(),
        id: Some(id),
        body: serde_json::to_string(&Value::Object(map)).map_err(ser_err)?,
        event_type: Some(r.event_type.to_string()),
        txn_id: Some(r.txn_id.to_string()),
        room_id: None,
    })
}

fn signature_upload_dto(
    id: Option<String>,
    r: &OriginalSignatureUploadRequest,
) -> Result<OutgoingRequestDto, NativeError> {
    Ok(OutgoingRequestDto {
        kind: "signature-upload".to_owned(),
        id,
        body: serde_json::to_string(&r.signed_keys).map_err(ser_err)?,
        event_type: None,
        txn_id: None,
        room_id: None,
    })
}

fn upload_signing_keys_dto(r: &UploadSigningKeysRequest) -> Result<OutgoingRequestDto, NativeError> {
    let mut map = Map::new();
    map.insert("master_key".to_owned(), serde_json::to_value(&r.master_key).map_err(ser_err)?);
    map.insert("self_signing_key".to_owned(), serde_json::to_value(&r.self_signing_key).map_err(ser_err)?);
    map.insert("user_signing_key".to_owned(), serde_json::to_value(&r.user_signing_key).map_err(ser_err)?);
    Ok(OutgoingRequestDto {
        kind: "signing-keys-upload".to_owned(),
        id: None,
        body: serde_json::to_string(&Value::Object(map)).map_err(ser_err)?,
        event_type: None,
        txn_id: None,
        room_id: None,
    })
}

fn room_message_dto(
    id: String,
    r: &OriginalRoomMessageRequest,
) -> Result<OutgoingRequestDto, NativeError> {
    Ok(OutgoingRequestDto {
        kind: "room-message".to_owned(),
        id: Some(id),
        body: serde_json::to_string(&r.content).map_err(ser_err)?,
        event_type: Some(r.content.event_type().to_string()),
        txn_id: Some(r.txn_id.to_string()),
        room_id: Some(r.room_id.to_string()),
    })
}

fn outgoing_verification_request_dto(
    req: OutgoingVerificationRequest,
) -> Result<OutgoingRequestDto, NativeError> {
    let id = req.request_id().to_string();
    match req {
        OutgoingVerificationRequest::ToDevice(r) => to_device_dto(id, &r),
        OutgoingVerificationRequest::InRoom(r) => room_message_dto(id, r.as_ref()),
    }
}

fn room_key_owner(sender_data: &SenderData) -> Option<&UserId> {
    match sender_data {
        SenderData::SenderVerified(k)
        | SenderData::SenderUnverified(k)
        | SenderData::VerificationViolation(k) => Some(&k.user_id),
        SenderData::DeviceInfo { device_keys, .. } => Some(&device_keys.user_id),
        SenderData::UnknownDevice { .. } => None,
    }
}

fn sender_trust(state: &VerificationState) -> Option<&'static str> {
    Some(match state {
        VerificationState::Verified => "verified",
        VerificationState::Unverified(level) => match level {
            VerificationLevel::UnverifiedIdentity => "unverified-identity",
            VerificationLevel::VerificationViolation => "identity-changed",
            VerificationLevel::UnsignedDevice => "unsigned-device",
            VerificationLevel::None(DeviceLinkProblem::MissingDevice) => "unknown-device",
            VerificationLevel::None(DeviceLinkProblem::InsecureSource) => "insecure-source",
            VerificationLevel::MismatchedSender => return None,
        },
    })
}

fn shield_dto(state: ShieldState) -> ShieldDto {
    match state {
        ShieldState::Red { code, message } => ShieldDto {
            color: "red".to_owned(),
            code: Some(format!("{code:?}")),
            message: Some(message.to_owned()),
        },
        ShieldState::Grey { code, message } => ShieldDto {
            color: "grey".to_owned(),
            code: Some(format!("{code:?}")),
            message: Some(message.to_owned()),
        },
        ShieldState::None => ShieldDto {
            color: "none".to_owned(),
            code: None,
            message: None,
        },
    }
}

fn verification_phase(
    req: Option<&VerificationRequest>,
    sas: Option<&matrix_sdk_crypto::Sas>,
    qr: Option<&matrix_sdk_crypto::QrVerification>,
) -> &'static str {
    if req.is_some_and(|r| r.is_cancelled())
        || sas.is_some_and(|s| s.is_cancelled())
        || qr.is_some_and(|q| q.is_cancelled())
    {
        return "cancelled";
    }
    if sas.is_some_and(|s| s.is_done())
        || qr.is_some_and(|q| q.is_done())
        || req.is_some_and(|r| r.is_done())
    {
        return "done";
    }
    if let Some(q) = qr {
        return match q.state() {
            QrVerificationState::Scanned => "qr-scanned-by-other",
            QrVerificationState::Confirmed => "confirmed",
            QrVerificationState::Reciprocated => "qr-reciprocated",
            _ if q.reciprocated() => "qr-reciprocated",
            _ => "qr-shown",
        };
    }
    if let Some(s) = sas {
        if s.have_we_confirmed() {
            return "confirmed";
        }
        if s.can_be_presented() {
            return "emoji";
        }
        if !s.we_started() && !s.has_been_accepted() {
            return "sas-incoming";
        }
        return "sas-started";
    }
    if let Some(r) = req {
        return match r.state() {
            VerificationRequestState::Ready { .. } => "ready",
            VerificationRequestState::Transitioned { .. } => "sas-started",
            VerificationRequestState::Done => "done",
            VerificationRequestState::Cancelled(_) => "cancelled",
            _ => {
                if r.we_started() {
                    "requested"
                } else {
                    "incoming"
                }
            }
        };
    }
    "incoming"
}

fn ser_err(e: serde_json::Error) -> NativeError {
    NativeError::failed(format!("JSON serialization failed: {e}"))
}

fn map_open_store_error(e: OpenStoreError) -> NativeError {
    match e {
        OpenStoreError::InitCipher(_) => NativeError::wrong_passphrase("invalid store passphrase"),
        OpenStoreError::CreateDir(_) | OpenStoreError::CreatePool(_) | OpenStoreError::Pool(_) => {
            NativeError::store_unavailable(e.to_string())
        }
        other => NativeError::failed(other.to_string()),
    }
}

fn map_crypto_store_error(e: CryptoStoreError) -> NativeError {
    match e {
        CryptoStoreError::MismatchedAccount { .. } => NativeError::invalid_argument(e.to_string()),
        CryptoStoreError::Backend(ref err)
            if matches!(
                err.downcast_ref::<ReadOnlyStoreError>(),
                Some(ReadOnlyStoreError::Sqlite(_))
            ) =>
        {
            NativeError::store_unavailable(e.to_string())
        }
        other => NativeError::failed(other.to_string()),
    }
}

fn map_olm_error(e: OlmError) -> NativeError {
    match &e {
        OlmError::SessionRecipientCollectionError(err) => match err {
            SessionRecipientCollectionError::CrossSigningNotSetup => {
                NativeError::new(NativeErrorCode::CrossSigningNotSetUp, e.to_string())
            }
            SessionRecipientCollectionError::SendingFromUnverifiedDevice => {
                NativeError::new(NativeErrorCode::OwnDeviceNotVerified, e.to_string())
            }
            SessionRecipientCollectionError::VerifiedUserChangedIdentity(_) => {
                NativeError::new(NativeErrorCode::IdentityChanged, e.to_string())
            }
            SessionRecipientCollectionError::VerifiedUserHasUnsignedDevice(_) => {
                NativeError::failed(e.to_string())
            }
        },
        OlmError::Store(CryptoStoreError::MismatchedAccount { .. }) => {
            NativeError::invalid_argument(e.to_string())
        }
        OlmError::Hybrid(pqolm_err) => {
            let msg = pqolm_err.to_string();
            if msg.to_ascii_lowercase().contains("upload") {
                NativeError::new(NativeErrorCode::KeysWaitingForUpload, e.to_string())
            } else {
                NativeError::failed(e.to_string())
            }
        }
        _ => {
            let msg = e.to_string();
            if msg.to_ascii_lowercase().contains("changed their identity") {
                NativeError::new(NativeErrorCode::IdentityChanged, msg)
            } else {
                NativeError::failed(msg)
            }
        }
    }
}

fn map_megolm_error(e: MegolmError) -> NativeError {
    match &e {
        MegolmError::MissingRoomKey(withheld) => NativeError::with_withheld(
            NativeErrorCode::MissingKey,
            e.to_string(),
            withheld.as_ref().map(|w| w.as_str().to_owned()),
        ),
        MegolmError::Decryption(matrix_sdk_crypto::vodozemac::megolm::DecryptionError::UnknownMessageIndex(..))
        | MegolmError::MismatchedIdentityKeys(_) => {
            NativeError::new(NativeErrorCode::MissingKey, e.to_string())
        }
        MegolmError::SenderIdentityNotTrusted(VerificationLevel::MismatchedSender) => {
            NativeError::new(NativeErrorCode::SenderMismatch, e.to_string())
        }
        _ => NativeError::new(NativeErrorCode::DecryptionFailed, e.to_string()),
    }
}
