use std::{
    borrow::Cow,
    collections::HashMap,
    fmt,
    path::Path,
    sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock},
};

use async_trait::async_trait;
use matrix_sdk_common::{
    cross_process_lock::CrossProcessLockGeneration,
    ruma::{
        DeviceId, OwnedDeviceId, OwnedRoomId, RoomId, TransactionId, UserId,
        events::secret::request::SecretName,
    },
};
use matrix_sdk_crypto::{
    Account, CryptoStoreError, DeviceData, GossipRequest, SecretInfo, TrackedUser,
    UserIdentityData,
    hybrid_olm_glue::responder::PREKEYS_MARK,
    olm::{
        InboundGroupSession, OlmMessageHash, OutboundGroupSession, PickledAccount,
        PickledCrossSigningIdentity, PickledInboundGroupSession, PickledOutboundGroupSession,
        PickledSession, PrivateCrossSigningIdentity, SenderDataType, Session, StaticAccountData,
    },
    store::{
        CryptoStore,
        types::{
            BackupKeys, Changes, DehydratedDeviceKey, PendingChanges, RoomKeyCounts,
            RoomKeyWithheldEntry, RoomPendingKeyBundleDetails, RoomSettings,
            StoredRoomKeyBundleData,
        },
    },
    vodozemac::Curve25519PublicKey,
};
use matrix_sdk_store_encryption::StoreCipher;
use rusqlite::{Connection, OptionalExtension, params};
use serde::de::DeserializeOwned;
use zeroize::Zeroizing;

use crate::{
    error::NativeError,
    kv::{CRYPTO_DB_FILENAME, open_sqlite_read_only},
};

const HAS_MIGRATED_VERIFICATION_LATCH_KEY: &str = "HAS_MIGRATED_VERIFICATION_LATCH";

#[derive(Debug, thiserror::Error)]
pub(crate) enum ReadOnlyStoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("store encryption error: {0}")]
    Encryption(#[from] matrix_sdk_store_encryption::Error),
    #[error("msgpack decode error: {0}")]
    MsgpackDecode(#[from] rmp_serde::decode::Error),
    #[error("msgpack encode error: {0}")]
    MsgpackEncode(#[from] rmp_serde::encode::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("unpickle error: {0}")]
    Unpickle(String),
    #[error("account is missing in decrypt-only store")]
    AccountMissing,
    #[error("unsupported write operation in decrypt-only store: {0}")]
    ReadOnly(&'static str),
    #[error("{0}")]
    Other(String),
}

impl From<ReadOnlyStoreError> for CryptoStoreError {
    fn from(err: ReadOnlyStoreError) -> Self {
        CryptoStoreError::backend(err)
    }
}

/// Strictly read-only SQLite-backed `CryptoStore` for `NativeMachine::open_decrypt_only`.
///
/// Opens `matrix-sdk-crypto.sqlite3` strictly with `SQLITE_OPEN_READ_ONLY`,
/// `PRAGMA query_only = ON`, and `PRAGMA busy_timeout = 5000`, so SQLite never
/// writes to disk or creates `-wal`/`-shm` files. Any transient `OlmMachine`
/// open/decrypt state (`PREKEYS_MARK` or `SenderData` upgrades) stays in memory.
#[derive(Clone)]
pub(crate) struct ReadOnlySqliteCryptoStore {
    conn: Arc<StdMutex<Connection>>,
    store_cipher: Option<Arc<StoreCipher>>,
    static_account: Arc<StdRwLock<Option<StaticAccountData>>>,
    custom_values_overlay: Arc<StdRwLock<HashMap<String, Vec<u8>>>>,
    inbound_overrides: Arc<StdRwLock<HashMap<(OwnedRoomId, String), InboundGroupSession>>>,
}

impl fmt::Debug for ReadOnlySqliteCryptoStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReadOnlySqliteCryptoStore")
            .field("encrypted", &self.store_cipher.is_some())
            .finish_non_exhaustive()
    }
}

impl ReadOnlySqliteCryptoStore {
    pub fn open(store_dir: &Path, derived_key: Option<&[u8]>) -> Result<Self, NativeError> {
        let db_path = store_dir.join(CRYPTO_DB_FILENAME);
        let conn = open_sqlite_read_only(&db_path).map_err(|e| {
            NativeError::store_unavailable(format!("failed to open crypto store read-only: {e}"))
        })?;

        let encrypted_cipher: Option<Vec<u8>> = conn
            .query_row("SELECT value FROM kv WHERE key = 'cipher'", [], |row| row.get(0))
            .optional()
            .map_err(|e| {
                NativeError::store_unavailable(format!("failed to read crypto store cipher: {e}"))
            })?;

        let store_cipher = match (encrypted_cipher, derived_key) {
            (Some(encrypted), Some(key)) => {
                let cipher = StoreCipher::import_with_key(key, &encrypted)
                    .map_err(|_| NativeError::wrong_passphrase("invalid store passphrase"))?;
                Some(Arc::new(cipher))
            }
            (Some(_), None) => {
                return Err(NativeError::wrong_passphrase(
                    "store is encrypted and requires a passphrase",
                ));
            }
            (None, Some(_)) => {
                return Err(NativeError::wrong_passphrase(
                    "store was created without a passphrase",
                ));
            }
            (None, None) => None,
        };

        Ok(Self {
            conn: Arc::new(StdMutex::new(conn)),
            store_cipher,
            static_account: Arc::new(StdRwLock::new(None)),
            custom_values_overlay: Arc::new(StdRwLock::new(HashMap::new())),
            inbound_overrides: Arc::new(StdRwLock::new(HashMap::new())),
        })
    }

    async fn with_conn<T, F>(&self, f: F) -> Result<T, ReadOnlyStoreError>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, ReadOnlyStoreError> + Send + 'static,
    {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|_| {
                ReadOnlyStoreError::Other("read-only crypto sqlite mutex poisoned".to_owned())
            })?;
            f(&guard)
        })
        .await
        .map_err(|e| ReadOnlyStoreError::Other(format!("sqlite blocking task failed: {e}")))?
    }

    fn encode_key(&self, table_name: &str, key: impl AsRef<[u8]>) -> Vec<u8> {
        encode_key_with_cipher(self.store_cipher.as_deref(), table_name, key.as_ref())
    }

    fn decode_value<'a>(&self, value: &'a [u8]) -> Result<Cow<'a, [u8]>, ReadOnlyStoreError> {
        decode_value_with_cipher(self.store_cipher.as_deref(), value)
    }

    fn deserialize_value<T: DeserializeOwned>(&self, value: &[u8]) -> Result<T, ReadOnlyStoreError> {
        let decoded = self.decode_value(value)?;
        Ok(rmp_serde::from_slice(&decoded)?)
    }

    fn deserialize_json<T: DeserializeOwned>(&self, data: &[u8]) -> Result<T, ReadOnlyStoreError> {
        let decoded = self.decode_value(data)?;
        Ok(serde_json::from_slice(&decoded)?)
    }

    fn deserialize_and_unpickle_inbound_group_session(
        &self,
        value: &[u8],
        backed_up: bool,
    ) -> Result<InboundGroupSession, ReadOnlyStoreError> {
        let mut pickle: PickledInboundGroupSession = self.deserialize_value(value)?;
        pickle.backed_up = backed_up;
        InboundGroupSession::from_pickle(pickle)
            .map_err(|e| ReadOnlyStoreError::Unpickle(e.to_string()))
    }

    fn deserialize_key_request(
        &self,
        value: &[u8],
        sent_out: bool,
    ) -> Result<GossipRequest, ReadOnlyStoreError> {
        let mut request: GossipRequest = self.deserialize_value(value)?;
        request.sent_out = sent_out;
        Ok(request)
    }

    fn get_static_account(&self) -> Result<StaticAccountData, ReadOnlyStoreError> {
        self.static_account
            .read()
            .map_err(|_| ReadOnlyStoreError::Other("static account lock poisoned".to_owned()))?
            .clone()
            .ok_or(ReadOnlyStoreError::AccountMissing)
    }

    fn apply_inbound_override(&self, session: InboundGroupSession) -> InboundGroupSession {
        let Ok(guard) = self.inbound_overrides.read() else {
            return session;
        };
        guard
            .get(&(session.room_id().to_owned(), session.session_id().to_owned()))
            .cloned()
            .unwrap_or(session)
    }
}

fn encode_key_with_cipher(cipher: Option<&StoreCipher>, table_name: &str, bytes: &[u8]) -> Vec<u8> {
    if let Some(store_cipher) = cipher {
        store_cipher.hash_key(table_name, bytes).to_vec()
    } else {
        bytes.to_owned()
    }
}

fn decode_value_with_cipher<'a>(
    cipher: Option<&StoreCipher>,
    value: &'a [u8],
) -> Result<Cow<'a, [u8]>, ReadOnlyStoreError> {
    if let Some(key) = cipher {
        let encrypted = rmp_serde::from_slice(value)?;
        let decrypted = key.decrypt_value_data(encrypted)?;
        Ok(Cow::Owned(decrypted))
    } else {
        Ok(Cow::Borrowed(value))
    }
}

fn get_kv_sync(conn: &Connection, key: &str) -> Result<Option<Vec<u8>>, ReadOnlyStoreError> {
    Ok(conn
        .query_row("SELECT value FROM kv WHERE key = ?1", params![key], |row| row.get(0))
        .optional()?)
}

fn changes_only_updates_inbound_sessions(changes: &Changes) -> bool {
    changes.account.is_none()
        && changes.private_identity.is_none()
        && changes.sessions.is_empty()
        && changes.outbound_group_sessions.is_empty()
        && changes.devices.new.is_empty()
        && changes.devices.changed.is_empty()
        && changes.devices.deleted.is_empty()
        && changes.identities.new.is_empty()
        && changes.identities.changed.is_empty()
        && changes.message_hashes.is_empty()
        && changes.key_requests.is_empty()
        && changes.withheld_session_info.is_empty()
        && changes.room_settings.is_empty()
        && changes.secrets.is_empty()
        && changes.next_batch_token.is_none()
        && changes.backup_decryption_key.is_none()
        && changes.backup_version.is_none()
        && changes.dehydrated_device_pickle_key.is_none()
        && changes.received_room_key_bundles.is_empty()
        && changes.room_key_backups_fully_downloaded.is_empty()
        && changes.rooms_pending_key_bundle.is_empty()
}

#[async_trait]
impl CryptoStore for ReadOnlySqliteCryptoStore {
    type Error = ReadOnlyStoreError;

    async fn load_account(&self) -> Result<Option<Account>, Self::Error> {
        let Some(pickle_bytes) = self.with_conn(|conn| get_kv_sync(conn, "account")).await? else {
            return Err(ReadOnlyStoreError::AccountMissing);
        };
        let pickle: PickledAccount = self.deserialize_value(&pickle_bytes)?;
        let account = Account::from_pickle(pickle)
            .map_err(|e| ReadOnlyStoreError::Unpickle(e.to_string()))?;
        let mut guard = self.static_account.write().map_err(|_| {
            ReadOnlyStoreError::Other("static account lock poisoned".to_owned())
        })?;
        *guard = Some(account.static_data().clone());
        Ok(Some(account))
    }

    async fn load_identity(&self) -> Result<Option<PrivateCrossSigningIdentity>, Self::Error> {
        let Some(bytes) = self.with_conn(|conn| get_kv_sync(conn, "identity")).await? else {
            return Ok(None);
        };
        let pickle: PickledCrossSigningIdentity = self.deserialize_value(&bytes)?;
        let identity = PrivateCrossSigningIdentity::from_pickle(pickle)
            .map_err(|e| ReadOnlyStoreError::Unpickle(e.to_string()))?;
        Ok(Some(identity))
    }

    async fn save_changes(&self, changes: Changes) -> Result<(), Self::Error> {
        if !changes_only_updates_inbound_sessions(&changes) {
            return Err(ReadOnlyStoreError::ReadOnly("save_changes"));
        }
        if changes.inbound_group_sessions.is_empty() {
            return Ok(());
        }
        // `OlmMachine::get_or_update_sender_data` may upgrade `SenderData` in memory
        // during `decrypt_room_event`; keep that upgrade in-memory only, never on disk.
        let mut guard = self.inbound_overrides.write().map_err(|_| {
            ReadOnlyStoreError::Other("inbound session override lock poisoned".to_owned())
        })?;
        for session in changes.inbound_group_sessions {
            guard.insert((session.room_id().to_owned(), session.session_id().to_owned()), session);
        }
        Ok(())
    }

    async fn save_pending_changes(&self, _changes: PendingChanges) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly("save_pending_changes"))
    }

    async fn save_inbound_group_sessions(
        &self,
        _sessions: Vec<InboundGroupSession>,
        _backed_up_to_version: Option<&str>,
    ) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly("save_inbound_group_sessions"))
    }

    async fn get_sessions(&self, sender_key: &str) -> Result<Option<Vec<Session>>, Self::Error> {
        let device_keys = self.get_own_device().await?.as_device_keys().clone();
        let encoded_sender_key = self.encode_key("session", sender_key.as_bytes());
        let rows: Vec<Vec<u8>> = self
            .with_conn(move |conn| {
                let mut stmt = conn.prepare("SELECT data FROM session WHERE sender_key = ?1")?;
                let items = stmt
                    .query_map(params![encoded_sender_key], |row| row.get::<_, Vec<u8>>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;

        let mut sessions = Vec::new();
        for bytes in rows {
            let pickle: PickledSession = self.deserialize_value(&bytes)?;
            if let Some(session) = Session::from_stored(device_keys.clone(), pickle)
                .map_err(|e| ReadOnlyStoreError::Unpickle(e.to_string()))?
            {
                sessions.push(session);
            }
        }
        if sessions.is_empty() {
            Ok(None)
        } else {
            Ok(Some(sessions))
        }
    }

    async fn get_inbound_group_session(
        &self,
        room_id: &RoomId,
        session_id: &str,
    ) -> Result<Option<InboundGroupSession>, Self::Error> {
        {
            let guard = self.inbound_overrides.read().map_err(|_| {
                ReadOnlyStoreError::Other("inbound session override lock poisoned".to_owned())
            })?;
            if let Some(session) = guard.get(&(room_id.to_owned(), session_id.to_owned())) {
                return Ok(Some(session.clone()));
            }
        }

        let encoded_session_id = self.encode_key("inbound_group_session", session_id);
        let row: Option<(Vec<u8>, Vec<u8>, bool)> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT room_id, data, backed_up FROM inbound_group_session WHERE session_id = ?1",
                        params![encoded_session_id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()?)
            })
            .await?;

        let Some((room_id_from_db, data, backed_up)) = row else {
            return Ok(None);
        };
        let encoded_room_id = self.encode_key("inbound_group_session", room_id.as_bytes());
        if encoded_room_id != room_id_from_db {
            return Ok(None);
        }

        Ok(Some(
            self.deserialize_and_unpickle_inbound_group_session(&data, backed_up)?,
        ))
    }

    async fn get_withheld_info(
        &self,
        room_id: &RoomId,
        session_id: &str,
    ) -> Result<Option<RoomKeyWithheldEntry>, Self::Error> {
        let encoded_room_id = self.encode_key("direct_withheld_info", room_id);
        let encoded_session_id = self.encode_key("direct_withheld_info", session_id);
        let row: Option<Vec<u8>> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT data FROM direct_withheld_info WHERE session_id = ?1 AND room_id = ?2",
                        params![encoded_session_id, encoded_room_id],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .await?;
        row.map(|bytes| self.deserialize_json(&bytes)).transpose()
    }

    async fn get_withheld_sessions_by_room_id(
        &self,
        room_id: &RoomId,
    ) -> Result<Vec<RoomKeyWithheldEntry>, Self::Error> {
        let encoded_room_id = self.encode_key("direct_withheld_info", room_id);
        let rows: Vec<Vec<u8>> = self
            .with_conn(move |conn| {
                let mut stmt =
                    conn.prepare("SELECT data FROM direct_withheld_info WHERE room_id = ?1")?;
                let items = stmt
                    .query_map(params![encoded_room_id], |row| row.get::<_, Vec<u8>>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter().map(|bytes| self.deserialize_json(bytes)).collect()
    }

    async fn get_inbound_group_sessions(&self) -> Result<Vec<InboundGroupSession>, Self::Error> {
        let rows: Vec<(Vec<u8>, bool)> = self
            .with_conn(|conn| {
                let mut stmt = conn.prepare("SELECT data, backed_up FROM inbound_group_session")?;
                let items = stmt
                    .query_map([], |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, bool>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter()
            .map(|(data, backed_up)| {
                let session =
                    self.deserialize_and_unpickle_inbound_group_session(data, *backed_up)?;
                Ok(self.apply_inbound_override(session))
            })
            .collect()
    }

    async fn inbound_group_session_counts(
        &self,
        _backup_version: Option<&str>,
    ) -> Result<RoomKeyCounts, Self::Error> {
        self.with_conn(|conn| {
            let total: usize =
                conn.query_row("SELECT count(*) FROM inbound_group_session", [], |row| row.get(0))?;
            let backed_up: usize = conn.query_row(
                "SELECT count(*) FROM inbound_group_session WHERE backed_up = TRUE",
                [],
                |row| row.get(0),
            )?;
            Ok(RoomKeyCounts { total, backed_up })
        })
        .await
    }

    async fn get_inbound_group_sessions_by_room_id(
        &self,
        room_id: &RoomId,
    ) -> Result<Vec<InboundGroupSession>, Self::Error> {
        let encoded_room_id = self.encode_key("inbound_group_session", room_id.as_bytes());
        let rows: Vec<(Vec<u8>, bool)> = self
            .with_conn(move |conn| {
                let mut stmt = conn.prepare(
                    "SELECT data, backed_up FROM inbound_group_session WHERE room_id = ?1",
                )?;
                let items = stmt
                    .query_map(params![encoded_room_id], |row| {
                        Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, bool>(1)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter()
            .map(|(data, backed_up)| {
                let session =
                    self.deserialize_and_unpickle_inbound_group_session(data, *backed_up)?;
                Ok(self.apply_inbound_override(session))
            })
            .collect()
    }

    async fn get_inbound_group_sessions_for_device_batch(
        &self,
        curve_key: Curve25519PublicKey,
        sender_data_type: SenderDataType,
        after_session_id: Option<String>,
        limit: usize,
    ) -> Result<Vec<InboundGroupSession>, Self::Error> {
        let encoded_sender_key = self.encode_key("inbound_group_session", curve_key.to_base64());
        let encoded_after = after_session_id
            .map(|id| self.encode_key("inbound_group_session", id))
            .unwrap_or_default();
        let sdt = sender_data_type as u8;
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);

        let rows: Vec<(Vec<u8>, bool)> = self
            .with_conn(move |conn| {
                let mut stmt = conn.prepare(
                    "SELECT data, backed_up
                     FROM inbound_group_session
                     WHERE sender_key = ?1
                       AND sender_data_type = ?2
                       AND session_id > ?3
                     ORDER BY session_id
                     LIMIT ?4",
                )?;
                let items = stmt
                    .query_map(
                        params![encoded_sender_key, sdt, encoded_after, limit_i64],
                        |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, bool>(1)?)),
                    )?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter()
            .map(|(data, backed_up)| {
                let session =
                    self.deserialize_and_unpickle_inbound_group_session(data, *backed_up)?;
                Ok(self.apply_inbound_override(session))
            })
            .collect()
    }

    async fn inbound_group_sessions_for_backup(
        &self,
        _backup_version: &str,
        limit: usize,
    ) -> Result<Vec<InboundGroupSession>, Self::Error> {
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows: Vec<Vec<u8>> = self
            .with_conn(move |conn| {
                let mut stmt = conn.prepare(
                    "SELECT data FROM inbound_group_session WHERE backed_up = FALSE LIMIT ?1",
                )?;
                let items = stmt
                    .query_map(params![limit_i64], |row| row.get::<_, Vec<u8>>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter()
            .map(|data| {
                let session = self.deserialize_and_unpickle_inbound_group_session(data, false)?;
                Ok(self.apply_inbound_override(session))
            })
            .collect()
    }

    async fn mark_inbound_group_sessions_as_backed_up(
        &self,
        _backup_version: &str,
        _room_and_session_ids: &[(&RoomId, &str)],
    ) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly(
            "mark_inbound_group_sessions_as_backed_up",
        ))
    }

    async fn reset_backup_state(&self) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly("reset_backup_state"))
    }

    async fn load_backup_keys(&self) -> Result<BackupKeys, Self::Error> {
        let (version_bytes, recovery_bytes) = self
            .with_conn(|conn| {
                let v = get_kv_sync(conn, "backup_version_v1")?;
                let r = get_kv_sync(conn, "recovery_key_v1")?;
                Ok((v, r))
            })
            .await?;
        let backup_version = version_bytes
            .as_deref()
            .map(|b| self.deserialize_value(b))
            .transpose()?;
        let decryption_key = recovery_bytes
            .as_deref()
            .map(|b| self.deserialize_value(b))
            .transpose()?;
        Ok(BackupKeys {
            backup_version,
            decryption_key,
        })
    }

    async fn load_dehydrated_device_pickle_key(
        &self,
    ) -> Result<Option<DehydratedDeviceKey>, Self::Error> {
        let bytes = self
            .with_conn(|conn| get_kv_sync(conn, "dehydrated_device_pickle_key"))
            .await?;
        bytes
            .as_deref()
            .map(|b| self.deserialize_value(b))
            .transpose()
    }

    async fn delete_dehydrated_device_pickle_key(&self) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly(
            "delete_dehydrated_device_pickle_key",
        ))
    }

    async fn get_outbound_group_session(
        &self,
        room_id: &RoomId,
    ) -> Result<Option<OutboundGroupSession>, Self::Error> {
        let encoded_room_id = self.encode_key("outbound_group_session", room_id.as_bytes());
        let row: Option<Vec<u8>> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT data FROM outbound_group_session WHERE room_id = ?1",
                        params![encoded_room_id],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .await?;
        let Some(bytes) = row else {
            return Ok(None);
        };
        let account_info = self.get_static_account()?;
        let pickle: PickledOutboundGroupSession = self.deserialize_json(&bytes)?;
        let session = OutboundGroupSession::from_pickle(
            account_info.device_id,
            account_info.identity_keys,
            pickle,
        )
        .map_err(|e| ReadOnlyStoreError::Unpickle(e.to_string()))?;
        Ok(Some(session))
    }

    async fn load_tracked_users(&self) -> Result<Vec<TrackedUser>, Self::Error> {
        let rows: Vec<Vec<u8>> = self
            .with_conn(|conn| {
                let mut stmt = conn.prepare("SELECT data FROM tracked_user")?;
                let items = stmt
                    .query_map([], |row| row.get::<_, Vec<u8>>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter().map(|b| self.deserialize_value(b)).collect()
    }

    async fn save_tracked_users(&self, _users: &[(&UserId, bool)]) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly("save_tracked_users"))
    }

    async fn get_device(
        &self,
        user_id: &UserId,
        device_id: &DeviceId,
    ) -> Result<Option<DeviceData>, Self::Error> {
        let encoded_user_id = self.encode_key("device", user_id.as_bytes());
        let encoded_device_id = self.encode_key("device", device_id.as_bytes());
        let row: Option<Vec<u8>> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT data FROM device WHERE user_id = ?1 AND device_id = ?2",
                        params![encoded_user_id, encoded_device_id],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .await?;
        row.as_deref()
            .map(|b| self.deserialize_value(b))
            .transpose()
    }

    async fn get_user_devices(
        &self,
        user_id: &UserId,
    ) -> Result<HashMap<OwnedDeviceId, DeviceData>, Self::Error> {
        let encoded_user_id = self.encode_key("device", user_id.as_bytes());
        let rows: Vec<Vec<u8>> = self
            .with_conn(move |conn| {
                let mut stmt = conn.prepare("SELECT data FROM device WHERE user_id = ?1")?;
                let items = stmt
                    .query_map(params![encoded_user_id], |row| row.get::<_, Vec<u8>>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter()
            .map(|b| {
                let device: DeviceData = self.deserialize_value(b)?;
                Ok((device.device_id().to_owned(), device))
            })
            .collect()
    }

    async fn get_own_device(&self) -> Result<DeviceData, Self::Error> {
        let account_info = self.get_static_account()?;
        self.get_device(&account_info.user_id, &account_info.device_id)
            .await?
            .ok_or_else(|| {
                ReadOnlyStoreError::Other("own device missing in decrypt-only store".to_owned())
            })
    }

    async fn get_user_identity(
        &self,
        user_id: &UserId,
    ) -> Result<Option<UserIdentityData>, Self::Error> {
        let encoded_user_id = self.encode_key("identity", user_id.as_bytes());
        let row: Option<Vec<u8>> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT data FROM identity WHERE user_id = ?1",
                        params![encoded_user_id],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .await?;
        row.as_deref()
            .map(|b| self.deserialize_value(b))
            .transpose()
    }

    async fn is_message_known(&self, message_hash: &OlmMessageHash) -> Result<bool, Self::Error> {
        let encoded = rmp_serde::to_vec(message_hash)?;
        let count: i64 = self
            .with_conn(move |conn| {
                Ok(conn.query_row(
                    "SELECT count(*) FROM olm_hash WHERE data = ?1",
                    params![encoded],
                    |row| row.get(0),
                )?)
            })
            .await?;
        Ok(count > 0)
    }

    async fn get_outgoing_secret_requests(
        &self,
        request_id: &TransactionId,
    ) -> Result<Option<GossipRequest>, Self::Error> {
        let encoded_id = self.encode_key("key_requests", request_id.as_bytes());
        let row: Option<(Vec<u8>, bool)> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT data, sent_out FROM key_requests WHERE request_id = ?1",
                        params![encoded_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?)
            })
            .await?;
        row.map(|(data, sent_out)| self.deserialize_key_request(&data, sent_out))
            .transpose()
    }

    async fn get_secret_request_by_info(
        &self,
        secret_info: &SecretInfo,
    ) -> Result<Option<GossipRequest>, Self::Error> {
        let encoded_info = self.encode_key("key_requests", secret_info.as_key());
        let row: Option<(Vec<u8>, bool)> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT data, sent_out FROM key_requests WHERE info = ?1",
                        params![encoded_info],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?)
            })
            .await?;
        row.map(|(data, sent_out)| self.deserialize_key_request(&data, sent_out))
            .transpose()
    }

    async fn get_unsent_secret_requests(&self) -> Result<Vec<GossipRequest>, Self::Error> {
        let rows: Vec<Vec<u8>> = self
            .with_conn(|conn| {
                let mut stmt =
                    conn.prepare("SELECT data FROM key_requests WHERE sent_out = FALSE")?;
                let items = stmt
                    .query_map([], |row| row.get::<_, Vec<u8>>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter()
            .map(|data| self.deserialize_key_request(data, false))
            .collect()
    }

    async fn delete_outgoing_secret_requests(
        &self,
        _request_id: &TransactionId,
    ) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly(
            "delete_outgoing_secret_requests",
        ))
    }

    async fn get_secrets_from_inbox(
        &self,
        secret_name: &SecretName,
    ) -> Result<Vec<Zeroizing<String>>, Self::Error> {
        let encoded_name = self.encode_key("secrets_inbox", secret_name.to_string());
        let rows: Vec<Vec<u8>> = self
            .with_conn(move |conn| {
                let mut stmt =
                    conn.prepare("SELECT secret FROM secrets_inbox WHERE secret_name = ?1")?;
                let items = stmt
                    .query_map(params![encoded_name], |row| row.get::<_, Vec<u8>>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter()
            .map(|b| self.deserialize_json::<String>(b).map(Zeroizing::new))
            .collect()
    }

    async fn delete_secrets_from_inbox(&self, _secret_name: &SecretName) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly("delete_secrets_from_inbox"))
    }

    async fn get_room_settings(
        &self,
        room_id: &RoomId,
    ) -> Result<Option<RoomSettings>, Self::Error> {
        let encoded_room_id = self.encode_key("room_settings", room_id.as_bytes());
        let row: Option<Vec<u8>> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT data FROM room_settings WHERE room_id = ?1",
                        params![encoded_room_id],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .await?;
        row.as_deref()
            .map(|b| self.deserialize_value(b))
            .transpose()
    }

    async fn get_received_room_key_bundle_data(
        &self,
        room_id: &RoomId,
        user_id: &UserId,
    ) -> Result<Option<StoredRoomKeyBundleData>, Self::Error> {
        let encoded_room_id = self.encode_key("received_room_key_bundle", room_id);
        let encoded_user_id = self.encode_key("received_room_key_bundle", user_id);
        let row: Option<Vec<u8>> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT bundle_data FROM received_room_key_bundle WHERE room_id = ?1 AND sender_user_id = ?2",
                        params![encoded_room_id, encoded_user_id],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .await?;
        row.as_deref()
            .map(|b| self.deserialize_value(b))
            .transpose()
    }

    async fn get_pending_key_bundle_details_for_room(
        &self,
        room_id: &RoomId,
    ) -> Result<Option<RoomPendingKeyBundleDetails>, Self::Error> {
        let encoded_room_id = self.encode_key("rooms_pending_key_bundle", room_id.as_bytes());
        let row: Option<Vec<u8>> = self
            .with_conn(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT data FROM rooms_pending_key_bundle WHERE room_id = ?1",
                        params![encoded_room_id],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .await?;
        row.as_deref()
            .map(|b| self.deserialize_value(b))
            .transpose()
    }

    async fn get_all_rooms_pending_key_bundles(
        &self,
    ) -> Result<Vec<RoomPendingKeyBundleDetails>, Self::Error> {
        let rows: Vec<Vec<u8>> = self
            .with_conn(|conn| {
                let mut stmt = conn.prepare("SELECT data FROM rooms_pending_key_bundle")?;
                let items = stmt
                    .query_map([], |row| row.get::<_, Vec<u8>>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(items)
            })
            .await?;
        rows.iter().map(|b| self.deserialize_value(b)).collect()
    }

    async fn has_downloaded_all_room_keys(&self, room_id: &RoomId) -> Result<bool, Self::Error> {
        let encoded_room_id = self.encode_key("room_key_backups_fully_downloaded", room_id);
        self.with_conn(move |conn| {
            Ok(conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM room_key_backups_fully_downloaded WHERE room_id = ?1)",
                params![encoded_room_id],
                |row| row.get(0),
            )?)
        })
        .await
    }

    async fn get_custom_value(&self, key: &str) -> Result<Option<Vec<u8>>, Self::Error> {
        {
            let guard = self.custom_values_overlay.read().map_err(|_| {
                ReadOnlyStoreError::Other("custom values overlay lock poisoned".to_owned())
            })?;
            if let Some(val) = guard.get(key) {
                return Ok(Some(val.clone()));
            }
        }

        let key_owned = key.to_owned();
        let Some(serialized) = self
            .with_conn(move |conn| get_kv_sync(conn, &key_owned))
            .await?
        else {
            return Ok(None);
        };
        let value = self.decode_value(&serialized)?.into_owned();
        Ok(Some(value))
    }

    async fn set_custom_value(&self, key: &str, value: Vec<u8>) -> Result<(), Self::Error> {
        if key == PREKEYS_MARK || key == HAS_MIGRATED_VERIFICATION_LATCH_KEY {
            let mut guard = self.custom_values_overlay.write().map_err(|_| {
                ReadOnlyStoreError::Other("custom values overlay lock poisoned".to_owned())
            })?;
            guard.insert(key.to_owned(), value);
            return Ok(());
        }
        Err(ReadOnlyStoreError::ReadOnly("set_custom_value"))
    }

    async fn remove_custom_value(&self, _key: &str) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly("remove_custom_value"))
    }

    async fn try_take_leased_lock(
        &self,
        _lease_duration_ms: u32,
        _key: &str,
        _holder: &str,
    ) -> Result<Option<CrossProcessLockGeneration>, Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly("try_take_leased_lock"))
    }

    async fn next_batch_token(&self) -> Result<Option<String>, Self::Error> {
        let Some(bytes) = self
            .with_conn(|conn| get_kv_sync(conn, "next_batch_token"))
            .await?
        else {
            return Ok(None);
        };
        self.deserialize_value(&bytes)
    }

    async fn delete_next_batch_token(&self) -> Result<(), Self::Error> {
        Err(ReadOnlyStoreError::ReadOnly("delete_next_batch_token"))
    }

    async fn close(&self) -> Result<(), Self::Error> {
        Ok(())
    }

    async fn reopen(&self) -> Result<(), Self::Error> {
        Ok(())
    }

    async fn get_size(&self) -> Result<Option<usize>, Self::Error> {
        self.with_conn(|conn| {
            let page_size: usize = conn.query_row("PRAGMA page_size;", [], |row| row.get(0))?;
            let total_pages: usize =
                conn.query_row("PRAGMA page_count;", [], |row| row.get(0))?;
            Ok(Some(total_pages.saturating_mul(page_size)))
        })
        .await
    }
}
