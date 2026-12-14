#![forbid(unsafe_code)]

use std::{
    path::Path,
    sync::{Arc, Mutex},
};

use hybrid_crypto_core::{
    NativeError, NativeErrorCode, NativeKvStore, NativeMachine, RoomEncryptionOptionsDto,
    STORE_READY_KEY, SyncInputDto, destroy_store, kv_store_exists,
};
use hybrid_olm_glue::ROOM_ALGORITHM;
use serde_json::Value;
use tokio::runtime::{Builder, Runtime};
use zeroize::Zeroizing;

uniffi::setup_scaffolding!();

/// Redacted, typed FFI error surface. Never leaks passphrases, key bytes, or plaintext.
#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum FfiCryptoError {
    #[error("store unavailable: {message}")]
    StoreUnavailable { message: String },
    #[error("store not ready: {message}")]
    StoreNotReady { message: String },
    #[error("wrong passphrase: {message}")]
    WrongPassphrase { message: String },
    #[error("store incomplete: {message}")]
    StoreIncomplete { message: String },
    #[error("unshared room: {message}")]
    UnsharedRoom { message: String },
    #[error("unencrypted room: {message}")]
    UnencryptedRoom { message: String },
    #[error("untrusted device: {message}")]
    UntrustedDevice { message: String },
    #[error("identity changed: {message}")]
    IdentityChanged { message: String },
    #[error("missing key: {message}")]
    MissingKey { message: String },
    #[error("algorithm refused: {message}")]
    AlgorithmRefused { message: String },
    #[error("invalid input: {message}")]
    InvalidInput { message: String },
    #[error("crypto failed: {message}")]
    CryptoFailed { message: String },
    #[error("client closed: {message}")]
    Closed { message: String },
}

fn redact_message(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return fallback.to_owned();
    }
    let single_line = trimmed.lines().next().unwrap_or(fallback);
    if single_line.len() > 160 {
        let mut end = 160;
        while !single_line.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &single_line[..end])
    } else {
        single_line.to_owned()
    }
}

fn map_native_error(err: NativeError) -> FfiCryptoError {
    match err.code {
        NativeErrorCode::StoreUnavailable => FfiCryptoError::StoreUnavailable {
            message: redact_message(&err.message, "store is unavailable"),
        },
        NativeErrorCode::StoreIncomplete => FfiCryptoError::StoreIncomplete {
            message: redact_message(&err.message, "store is incomplete"),
        },
        NativeErrorCode::WrongPassphrase => FfiCryptoError::WrongPassphrase {
            message: "invalid or missing store passphrase".to_owned(),
        },
        NativeErrorCode::RoomKeyNotShared => FfiCryptoError::UnsharedRoom {
            message: redact_message(&err.message, "room key has not been shared"),
        },
        NativeErrorCode::NotHybrid => FfiCryptoError::AlgorithmRefused {
            message: redact_message(&err.message, "only the hybrid algorithm is permitted"),
        },
        NativeErrorCode::OwnDeviceNotVerified | NativeErrorCode::CrossSigningNotSetUp => {
            FfiCryptoError::UntrustedDevice {
                message: redact_message(&err.message, "device or cross-signing trust check failed"),
            }
        }
        NativeErrorCode::SenderMismatch => FfiCryptoError::UntrustedDevice {
            message: redact_message(&err.message, "event sender could not be verified"),
        },
        NativeErrorCode::IdentityChanged => FfiCryptoError::IdentityChanged {
            message: redact_message(&err.message, "user identity changed and requires approval"),
        },
        NativeErrorCode::MissingKey => FfiCryptoError::MissingKey {
            message: match err.withheld_code {
                Some(code) => format!("missing room key (withheld: {code})"),
                None => "missing room key".to_owned(),
            },
        },
        NativeErrorCode::InvalidArgument => FfiCryptoError::InvalidInput {
            message: redact_message(&err.message, "invalid input"),
        },
        NativeErrorCode::DecryptionFailed => FfiCryptoError::CryptoFailed {
            message: "failed to decrypt room event".to_owned(),
        },
        NativeErrorCode::ModuleStopped => FfiCryptoError::Closed {
            message: "crypto client is closed".to_owned(),
        },
        NativeErrorCode::RetirementNotNeeded
        | NativeErrorCode::KeysWaitingForUpload
        | NativeErrorCode::SettingsWritten
        | NativeErrorCode::UnknownVerification
        | NativeErrorCode::Failed => FfiCryptoError::CryptoFailed {
            message: redact_message(&err.message, "crypto operation failed"),
        },
    }
}

fn map_nse_open_error(err: NativeError) -> FfiCryptoError {
    match err.code {
        NativeErrorCode::StoreIncomplete => FfiCryptoError::StoreNotReady {
            message: "store is not ready for decrypt-only access".to_owned(),
        },
        other_code => {
            let _ = other_code;
            map_native_error(err)
        }
    }
}

fn serialize_json<T: serde::Serialize>(value: &T) -> Result<String, FfiCryptoError> {
    serde_json::to_string(value).map_err(|_| FfiCryptoError::CryptoFailed {
        message: "JSON serialization failed".to_owned(),
    })
}

fn parse_room_options(options_json: Option<String>) -> Result<RoomEncryptionOptionsDto, FfiCryptoError> {
    match options_json {
        Some(raw) if !raw.trim().is_empty() => {
            serde_json::from_str(&raw).map_err(|_| FfiCryptoError::InvalidInput {
                message: "invalid room encryption options JSON".to_owned(),
            })
        }
        _ => Ok(RoomEncryptionOptionsDto {
            only_allow_trusted_devices: false,
            encrypt_state_events: false,
            rotation_period_ms: None,
            rotation_period_messages: None,
        }),
    }
}

/// Returns the only permitted room encryption algorithm identifier.
#[uniffi::export]
pub fn hybrid_room_algorithm() -> String {
    ROOM_ALGORITHM.to_owned()
}

/// Acquires `StoreLock` and deletes both KV and crypto SQLite databases in `store_dir`.
#[uniffi::export]
pub fn hybrid_destroy_store(store_dir: String) -> Result<(), FfiCryptoError> {
    if store_dir.trim().is_empty() {
        return Err(FfiCryptoError::InvalidInput {
            message: "store_dir must not be empty".to_owned(),
        });
    }
    destroy_store(Path::new(&store_dir)).map_err(map_native_error)
}

/// Decrypt-only NSE / background push helper.
/// Checks `NativeKvStore::open_read_only` for `"hybrid.store_ready"` first so an
/// uninitialized store fails closed with `StoreNotReady` and writes zero files.
#[uniffi::export]
pub fn hybrid_nse_decrypt_room_event(
    store_dir: String,
    user_id: String,
    device_id: String,
    passphrase: Option<String>,
    room_id: String,
    event_json: String,
) -> Result<String, FfiCryptoError> {
    let passphrase_z = passphrase.map(Zeroizing::new);
    if store_dir.trim().is_empty() {
        return Err(FfiCryptoError::InvalidInput {
            message: "store_dir must not be empty".to_owned(),
        });
    }
    let dir = Path::new(&store_dir);
    if !dir.is_dir() {
        return Err(FfiCryptoError::StoreNotReady {
            message: "store directory does not exist".to_owned(),
        });
    }

    if !kv_store_exists(dir) {
        return Err(FfiCryptoError::StoreNotReady {
            message: "driver KV store is not initialized".to_owned(),
        });
    }
    let kv = NativeKvStore::open_read_only(dir).map_err(map_native_error)?;
    let ready = kv.get(STORE_READY_KEY).map_err(map_native_error)?;
    if ready.as_deref() != Some(b"1") {
        return Err(FfiCryptoError::StoreNotReady {
            message: "store is not ready for decrypt-only access".to_owned(),
        });
    }
    drop(kv);

    let rt = Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| FfiCryptoError::CryptoFailed {
            message: "failed to initialize async runtime".to_owned(),
        })?;

    rt.block_on(async {
        let machine = NativeMachine::open_decrypt_only(
            dir,
            &user_id,
            &device_id,
            passphrase_z.as_deref().map(String::as_str),
        )
        .await
        .map_err(map_nse_open_error)?;

        let result = machine
            .decrypt_room_event(&room_id, &event_json)
            .await
            .map_err(map_native_error);
        drop(machine);
        let decrypted = result?;
        serialize_json(&decrypted)
    })
}

/// Long-lived mobile FFI crypto client owning a Tokio runtime and an exclusive
/// single-writer SQLite `NativeMachine` + `NativeKvStore`.
#[derive(uniffi::Object)]
pub struct HybridCryptoClient {
    runtime: Arc<Runtime>,
    state: Mutex<Option<Arc<NativeMachine>>>,
}

impl Drop for HybridCryptoClient {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.state.lock() {
            if let Some(machine) = guard.take() {
                let _entered = self.runtime.enter();
                drop(machine);
            }
        }
    }
}

impl HybridCryptoClient {
    fn machine(&self) -> Result<Arc<NativeMachine>, FfiCryptoError> {
        let guard = self.state.lock().map_err(|_| FfiCryptoError::CryptoFailed {
            message: "client state lock poisoned".to_owned(),
        })?;
        guard.clone().ok_or_else(|| FfiCryptoError::Closed {
            message: "crypto client is closed".to_owned(),
        })
    }

    fn block_on<F, T>(&self, fut: F) -> Result<T, FfiCryptoError>
    where
        F: std::future::Future<Output = Result<T, NativeError>>,
    {
        self.runtime.block_on(fut).map_err(map_native_error)
    }

    async fn map_encrypt_error(
        machine: &NativeMachine,
        room_id: &str,
        err: NativeError,
    ) -> FfiCryptoError {
        if err.code == NativeErrorCode::RoomKeyNotShared {
            if let Ok(None) = machine.get_room_encryption(room_id).await {
                return FfiCryptoError::UnencryptedRoom {
                    message: "room encryption is not configured".to_owned(),
                };
            }
        }
        map_native_error(err)
    }
}

#[uniffi::export]
impl HybridCryptoClient {
    #[uniffi::constructor]
    pub fn open(
        store_dir: String,
        user_id: String,
        device_id: String,
        passphrase: Option<String>,
    ) -> Result<Arc<Self>, FfiCryptoError> {
        let passphrase_z = passphrase.map(Zeroizing::new);
        if store_dir.trim().is_empty() {
            return Err(FfiCryptoError::InvalidInput {
                message: "store_dir must not be empty".to_owned(),
            });
        }
        let runtime = Arc::new(
            Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .map_err(|_| FfiCryptoError::CryptoFailed {
                    message: "failed to initialize async runtime".to_owned(),
                })?,
        );

        let dir = Path::new(&store_dir);
        let machine = runtime
            .block_on(async {
                let kv = NativeKvStore::open(dir, None)?;
                let machine = NativeMachine::open_with_existing_kv(
                    dir,
                    &user_id,
                    &device_id,
                    passphrase_z.as_deref().map(String::as_str),
                    Some(kv),
                )
                .await?;
                machine.kv_set(STORE_READY_KEY, b"1")?;
                Ok::<NativeMachine, NativeError>(machine)
            })
            .map_err(map_native_error)?;

        Ok(Arc::new(Self {
            runtime,
            state: Mutex::new(Some(Arc::new(machine))),
        }))
    }

    pub fn close(&self) -> Result<(), FfiCryptoError> {
        let machine = {
            let mut guard = self.state.lock().map_err(|_| FfiCryptoError::CryptoFailed {
                message: "client state lock poisoned".to_owned(),
            })?;
            guard.take()
        };
        if let Some(m) = machine {
            let _entered = self.runtime.enter();
            drop(m);
        }
        Ok(())
    }

    // ---- Driver KV storage ----

    pub fn kv_get(&self, key: String) -> Result<Option<Vec<u8>>, FfiCryptoError> {
        self.machine()?.kv_get(&key).map_err(map_native_error)
    }

    pub fn kv_set(&self, key: String, value: Vec<u8>) -> Result<(), FfiCryptoError> {
        self.machine()?.kv_set(&key, &value).map_err(map_native_error)
    }

    pub fn kv_delete(&self, key: String) -> Result<(), FfiCryptoError> {
        self.machine()?.kv_delete(&key).map_err(map_native_error)
    }

    pub fn kv_keys_with_prefix(&self, prefix: String) -> Result<Vec<String>, FfiCryptoError> {
        self.machine()?
            .kv_keys_with_prefix(&prefix)
            .map_err(map_native_error)
    }

    pub fn kv_clear(&self) -> Result<(), FfiCryptoError> {
        self.machine()?.kv_clear().map_err(map_native_error)
    }

    // ---- Machine identity & devices ----

    pub fn identity_json(&self) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        serialize_json(&m.open_info())
    }

    pub fn user_identity_json(&self, user_id: String) -> Result<Option<String>, FfiCryptoError> {
        let m = self.machine()?;
        let id = self.block_on(m.identity(&user_id))?;
        id.map(|v| serialize_json(&v)).transpose()
    }

    pub fn devices_json(&self, user_id: String) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let devs = self.block_on(m.devices(&user_id))?;
        serialize_json(&devs)
    }

    // ---- Rooms & encryption/decryption ----

    pub fn set_room_encryption(
        &self,
        room_id: String,
        options_json: Option<String>,
    ) -> Result<(), FfiCryptoError> {
        let m = self.machine()?;
        let options = parse_room_options(options_json)?;
        self.block_on(m.set_room_encryption(&room_id, options))
    }

    pub fn get_room_encryption_json(
        &self,
        room_id: String,
    ) -> Result<Option<String>, FfiCryptoError> {
        let m = self.machine()?;
        let settings = self.block_on(m.get_room_encryption(&room_id))?;
        settings.map(|s| serialize_json(&s)).transpose()
    }

    pub fn share_room_key(
        &self,
        room_id: String,
        user_ids: Vec<String>,
        options_json: Option<String>,
    ) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let options = parse_room_options(options_json)?;
        let reqs = self.block_on(m.share_room_key(&room_id, &user_ids, options))?;
        serialize_json(&reqs)
    }

    pub fn discard_room_key(&self, room_id: String) -> Result<bool, FfiCryptoError> {
        let m = self.machine()?;
        self.block_on(m.discard_room_key(&room_id))
    }

    pub fn encrypt_room_event(
        &self,
        room_id: String,
        event_type: String,
        content_json: String,
    ) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        self.runtime.block_on(async {
            match m
                .encrypt_room_event(&room_id, &event_type, &content_json)
                .await
            {
                Ok(cipher) => Ok(cipher),
                Err(err) => Err(Self::map_encrypt_error(&m, &room_id, err).await),
            }
        })
    }

    pub fn encrypt_state_event(
        &self,
        room_id: String,
        event_type: String,
        state_key: String,
        content_json: String,
    ) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        self.runtime.block_on(async {
            match m
                .encrypt_state_event(&room_id, &event_type, &state_key, &content_json)
                .await
            {
                Ok(cipher) => Ok(cipher),
                Err(err) => Err(Self::map_encrypt_error(&m, &room_id, err).await),
            }
        })
    }

    pub fn decrypt_room_event(
        &self,
        room_id: String,
        event_json: String,
    ) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let dec = self.block_on(m.decrypt_room_event(&room_id, &event_json))?;
        serialize_json(&dec)
    }

    // ---- Sync & key requests ----

    pub fn receive_sync_changes(&self, sync_input_json: String) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let val: Value =
            serde_json::from_str(&sync_input_json).map_err(|_| FfiCryptoError::InvalidInput {
                message: "invalid sync input JSON".to_owned(),
            })?;
        let input: SyncInputDto =
            serde_json::from_value(val).map_err(|_| FfiCryptoError::InvalidInput {
                message: "invalid sync input shape".to_owned(),
            })?;
        let processed = self.block_on(m.receive_sync_changes(input))?;
        serialize_json(&processed)
    }

    pub fn outgoing_requests_json(&self) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let reqs = self.block_on(m.outgoing_requests())?;
        serialize_json(&reqs)
    }

    pub fn mark_request_as_sent(
        &self,
        id: String,
        kind: String,
        response_body: String,
    ) -> Result<(), FfiCryptoError> {
        let m = self.machine()?;
        self.block_on(m.mark_request_as_sent(&id, &kind, &response_body))
    }

    pub fn update_tracked_users(&self, user_ids: Vec<String>) -> Result<(), FfiCryptoError> {
        let m = self.machine()?;
        self.block_on(m.update_tracked_users(&user_ids))
    }

    pub fn query_keys_for_users_json(
        &self,
        user_ids: Vec<String>,
    ) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let req = self.block_on(m.query_keys_for_users(&user_ids))?;
        serialize_json(&req)
    }

    pub fn get_missing_sessions_json(
        &self,
        user_ids: Vec<String>,
    ) -> Result<Option<String>, FfiCryptoError> {
        let m = self.machine()?;
        let req = self.block_on(m.get_missing_sessions(&user_ids))?;
        req.map(|r| serialize_json(&r)).transpose()
    }

    // ---- Cross-signing, hybrid upkeep & acknowledgement ----

    pub fn cross_signing_status_json(&self) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let status = self.runtime.block_on(m.cross_signing_status());
        serialize_json(&status)
    }

    /// Always bootstraps without resetting existing keys (`reset = false` inside core).
    pub fn bootstrap_cross_signing(&self) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let boot = self.block_on(m.bootstrap_cross_signing())?;
        serialize_json(&boot)
    }

    pub fn prekey_health_json(&self) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let health = self.block_on(m.prekey_health())?;
        serialize_json(&health)
    }

    pub fn retire_after_restore(&self, force: bool) -> Result<(), FfiCryptoError> {
        let m = self.machine()?;
        self.block_on(m.retire_after_restore(force))
    }

    pub fn room_key_counts_json(&self) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let counts = self.block_on(m.room_key_counts())?;
        serialize_json(&counts)
    }

    pub fn acknowledge_identity_change(
        &self,
        user_id: String,
        action: String,
    ) -> Result<(), FfiCryptoError> {
        let m = self.machine()?;
        match action.as_str() {
            "pin" | "pin_current_master_key" => self.block_on(m.pin_identity(&user_id)),
            "withdraw" | "withdraw_verification" => {
                self.block_on(m.withdraw_verification(&user_id))
            }
            _ => Err(FfiCryptoError::InvalidInput {
                message: "action must be 'pin' or 'withdraw'".to_owned(),
            }),
        }
    }

    // ---- Interactive verification ----

    pub fn request_verification_json(
        &self,
        user_id: String,
        device_id: String,
    ) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let res = self.block_on(m.request_verification(&user_id, &device_id))?;
        serialize_json(&res)
    }

    pub fn verification_json(
        &self,
        user_id: String,
        flow_id: String,
    ) -> Result<Option<String>, FfiCryptoError> {
        let m = self.machine()?;
        let v = m
            .verification(&user_id, &flow_id)
            .map_err(map_native_error)?;
        v.map(|dto| serialize_json(&dto)).transpose()
    }

    pub fn accept_verification_json(
        &self,
        user_id: String,
        flow_id: String,
    ) -> Result<Option<String>, FfiCryptoError> {
        let m = self.machine()?;
        let req = m
            .accept_verification(&user_id, &flow_id)
            .map_err(map_native_error)?;
        req.map(|dto| serialize_json(&dto)).transpose()
    }

    pub fn start_sas_json(
        &self,
        user_id: String,
        flow_id: String,
    ) -> Result<Option<String>, FfiCryptoError> {
        let m = self.machine()?;
        let req = self.block_on(m.start_sas(&user_id, &flow_id))?;
        req.map(|dto| serialize_json(&dto)).transpose()
    }

    pub fn accept_sas_json(
        &self,
        user_id: String,
        flow_id: String,
    ) -> Result<Option<String>, FfiCryptoError> {
        let m = self.machine()?;
        let req = m
            .accept_sas(&user_id, &flow_id)
            .map_err(map_native_error)?;
        req.map(|dto| serialize_json(&dto)).transpose()
    }

    pub fn confirm_sas_json(
        &self,
        user_id: String,
        flow_id: String,
    ) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let reqs = self.block_on(m.confirm_sas(&user_id, &flow_id))?;
        serialize_json(&reqs)
    }

    pub fn cancel_verification_json(
        &self,
        user_id: String,
        flow_id: String,
        code: Option<String>,
    ) -> Result<Option<String>, FfiCryptoError> {
        let m = self.machine()?;
        let req = m
            .cancel_verification(&user_id, &flow_id, code.as_deref())
            .map_err(map_native_error)?;
        req.map(|dto| serialize_json(&dto)).transpose()
    }

    pub fn show_qr_code(&self, user_id: String, flow_id: String) -> Result<bool, FfiCryptoError> {
        let m = self.machine()?;
        self.block_on(m.show_qr_code(&user_id, &flow_id))
    }

    pub fn scan_qr_code_json(
        &self,
        user_id: String,
        flow_id: String,
        data: Vec<u8>,
    ) -> Result<Option<String>, FfiCryptoError> {
        let m = self.machine()?;
        let req = self.block_on(m.scan_qr_code(&user_id, &flow_id, &data))?;
        req.map(|dto| serialize_json(&dto)).transpose()
    }

    pub fn confirm_qr_scanned_json(
        &self,
        user_id: String,
        flow_id: String,
    ) -> Result<String, FfiCryptoError> {
        let m = self.machine()?;
        let reqs = m
            .confirm_qr_scanned(&user_id, &flow_id)
            .map_err(map_native_error)?;
        serialize_json(&reqs)
    }
}
