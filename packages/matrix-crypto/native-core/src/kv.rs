use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions, TryLockError},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};

use crate::error::NativeError;

const KV_DB_FILENAME: &str = "driver-kv.sqlite3";
const WRITER_LOCK_FILENAME: &str = ".writer.lock";
pub const CRYPTO_DB_FILENAME: &str = "matrix-sdk-crypto.sqlite3";

static LOCKED_DIRS: LazyLock<Mutex<HashSet<PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

/// Exclusive single-writer lock on a store directory, enforced both in-process
/// and across OS processes via an advisory file lock on `.writer.lock`.
#[derive(Debug)]
pub struct StoreLock {
    canonical_dir: PathBuf,
    _file: File,
}

impl StoreLock {
    /// Acquires an exclusive non-blocking writer lock on `store_dir`.
    /// Creates `store_dir` if it does not exist yet.
    pub fn acquire(store_dir: &Path) -> Result<Arc<Self>, NativeError> {
        fs::create_dir_all(store_dir).map_err(|e| {
            NativeError::store_unavailable(format!("failed to create store directory: {e}"))
        })?;
        let canonical = fs::canonicalize(store_dir).map_err(|e| {
            NativeError::store_unavailable(format!("failed to resolve store directory: {e}"))
        })?;

        {
            let mut set = LOCKED_DIRS
                .lock()
                .map_err(|_| NativeError::failed("writer lock registry poisoned"))?;
            if set.contains(&canonical) {
                return Err(NativeError::store_unavailable(
                    "store directory is already open by another writer in this process",
                ));
            }
            set.insert(canonical.clone());
        }

        let lock_path = canonical.join(WRITER_LOCK_FILENAME);
        let file = match OpenOptions::new().create(true).read(true).write(true).open(&lock_path) {
            Ok(f) => f,
            Err(e) => {
                if let Ok(mut set) = LOCKED_DIRS.lock() {
                    set.remove(&canonical);
                }
                return Err(NativeError::store_unavailable(format!(
                    "failed to open store writer lock: {e}"
                )));
            }
        };

        if let Err(err) = file.try_lock() {
            if let Ok(mut set) = LOCKED_DIRS.lock() {
                set.remove(&canonical);
            }
            let message = match err {
                TryLockError::WouldBlock => {
                    "store directory is locked by another writer process".to_owned()
                }
                TryLockError::Error(io_err) => format!("failed to lock store directory: {io_err}"),
            };
            return Err(NativeError::store_unavailable(message));
        }

        Ok(Arc::new(Self { canonical_dir: canonical, _file: file }))
    }

    pub fn canonical_dir(&self) -> &Path {
        &self.canonical_dir
    }
}

impl Drop for StoreLock {
    fn drop(&mut self) {
        if let Ok(mut set) = LOCKED_DIRS.lock() {
            set.remove(&self.canonical_dir);
        }
    }
}

/// Durable SQLite key-value store (`driver_kv`) co-located inside a principal's
/// store directory alongside `matrix-sdk-crypto.sqlite3`.
#[derive(Debug, Clone)]
pub struct NativeKvStore {
    conn: Arc<Mutex<Connection>>,
    read_only: bool,
    _lock: Option<Arc<StoreLock>>,
}

impl NativeKvStore {
    /// Opens (or creates) `<store_dir>/driver-kv.sqlite3` in read-write mode,
    /// acquiring `StoreLock` unless one is already provided.
    pub fn open(store_dir: &Path, existing_lock: Option<Arc<StoreLock>>) -> Result<Self, NativeError> {
        let lock = match existing_lock {
            Some(l) => l,
            None => StoreLock::acquire(store_dir)?,
        };
        let db_path = lock.canonical_dir().join(KV_DB_FILENAME);
        let conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(|e| NativeError::store_unavailable(format!("failed to open driver KV db: {e}")))?;

        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;
             PRAGMA busy_timeout = 5000;
             CREATE TABLE IF NOT EXISTS driver_kv (
                 k TEXT PRIMARY KEY NOT NULL,
                 v BLOB NOT NULL
             ) WITHOUT ROWID;",
        )
        .map_err(|e| NativeError::failed(format!("failed to initialize driver KV schema: {e}")))?;

        Ok(Self { conn: Arc::new(Mutex::new(conn)), read_only: false, _lock: Some(lock) })
    }

    /// Opens an existing `<store_dir>/driver-kv.sqlite3` in read-only mode
    /// (for decrypt-only readers).
    pub fn open_read_only(store_dir: &Path) -> Result<Self, NativeError> {
        let db_path = store_dir.join(KV_DB_FILENAME);
        if !db_path.exists() {
            return Err(NativeError::store_unavailable(
                "driver KV database has not been created yet",
            ));
        }
        let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| {
                NativeError::store_unavailable(format!("failed to open driver KV db read-only: {e}"))
            })?;
        conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;")
            .map_err(|e| NativeError::failed(format!("failed to configure read-only KV db: {e}")))?;
        Ok(Self { conn: Arc::new(Mutex::new(conn)), read_only: true, _lock: None })
    }

    pub fn lock(&self) -> Option<Arc<StoreLock>> {
        self._lock.clone()
    }

    pub fn get(&self, key: &str) -> Result<Option<Vec<u8>>, NativeError> {
        let conn = self.conn.lock().map_err(|_| NativeError::failed("KV mutex poisoned"))?;
        conn.query_row("SELECT v FROM driver_kv WHERE k = ?1", params![key], |row| {
            row.get::<_, Vec<u8>>(0)
        })
        .optional()
        .map_err(|e| NativeError::failed(format!("KV get failed: {e}")))
    }

    pub fn set(&self, key: &str, value: &[u8]) -> Result<(), NativeError> {
        if self.read_only {
            return Err(NativeError::failed("KV store is read-only"));
        }
        let conn = self.conn.lock().map_err(|_| NativeError::failed("KV mutex poisoned"))?;
        conn.execute(
            "INSERT INTO driver_kv (k, v) VALUES (?1, ?2)
             ON CONFLICT(k) DO UPDATE SET v = excluded.v",
            params![key, value],
        )
        .map_err(|e| NativeError::failed(format!("KV set failed: {e}")))?;
        Ok(())
    }

    pub fn delete(&self, key: &str) -> Result<(), NativeError> {
        if self.read_only {
            return Err(NativeError::failed("KV store is read-only"));
        }
        let conn = self.conn.lock().map_err(|_| NativeError::failed("KV mutex poisoned"))?;
        conn.execute("DELETE FROM driver_kv WHERE k = ?1", params![key])
            .map_err(|e| NativeError::failed(format!("KV delete failed: {e}")))?;
        Ok(())
    }

    pub fn keys_with_prefix(&self, prefix: &str) -> Result<Vec<String>, NativeError> {
        let conn = self.conn.lock().map_err(|_| NativeError::failed("KV mutex poisoned"))?;
        let mut stmt = conn
            .prepare(
                "SELECT k FROM driver_kv WHERE substr(k, 1, length(?1)) = ?1 ORDER BY k ASC",
            )
            .map_err(|e| NativeError::failed(format!("KV prefix prepare failed: {e}")))?;
        let rows = stmt
            .query_map(params![prefix], |row| row.get::<_, String>(0))
            .map_err(|e| NativeError::failed(format!("KV prefix query failed: {e}")))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| NativeError::failed(format!("KV prefix row failed: {e}")))?);
        }
        Ok(out)
    }

    pub fn write_batch(&self, entries: &[(String, Option<Vec<u8>>)]) -> Result<(), NativeError> {
        if self.read_only {
            return Err(NativeError::failed("KV store is read-only"));
        }
        let mut conn = self.conn.lock().map_err(|_| NativeError::failed("KV mutex poisoned"))?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| NativeError::failed(format!("KV batch transaction failed: {e}")))?;
        {
            let mut upsert = tx
                .prepare_cached(
                    "INSERT INTO driver_kv (k, v) VALUES (?1, ?2)
                     ON CONFLICT(k) DO UPDATE SET v = excluded.v",
                )
                .map_err(|e| NativeError::failed(format!("KV batch upsert prepare failed: {e}")))?;
            let mut delete = tx
                .prepare_cached("DELETE FROM driver_kv WHERE k = ?1")
                .map_err(|e| NativeError::failed(format!("KV batch delete prepare failed: {e}")))?;
            for (k, v) in entries {
                match v {
                    Some(bytes) => {
                        upsert
                            .execute(params![k, bytes])
                            .map_err(|e| NativeError::failed(format!("KV batch upsert failed: {e}")))?;
                    }
                    None => {
                        delete
                            .execute(params![k])
                            .map_err(|e| NativeError::failed(format!("KV batch delete failed: {e}")))?;
                    }
                }
            }
        }
        tx.commit().map_err(|e| NativeError::failed(format!("KV batch commit failed: {e}")))?;
        Ok(())
    }

    pub fn clear(&self) -> Result<(), NativeError> {
        if self.read_only {
            return Err(NativeError::failed("KV store is read-only"));
        }
        let conn = self.conn.lock().map_err(|_| NativeError::failed("KV mutex poisoned"))?;
        conn.execute("DELETE FROM driver_kv", [])
            .map_err(|e| NativeError::failed(format!("KV clear failed: {e}")))?;
        Ok(())
    }
}

/// Checks whether the upstream SQLite crypto store database exists in `store_dir`.
pub fn crypto_store_exists(store_dir: &Path) -> bool {
    store_dir.join(CRYPTO_DB_FILENAME).exists()
}

/// Deletes the `driver_kv` SQLite files from `store_dir` (idempotent).
pub fn destroy_kv_store(store_dir: &Path) -> Result<(), NativeError> {
    let _lock = StoreLock::acquire(store_dir)?;
    for suffix in ["", "-wal", "-shm"] {
        let p = store_dir.join(format!("{KV_DB_FILENAME}{suffix}"));
        if p.exists() {
            fs::remove_file(&p).map_err(|e| {
                NativeError::store_unavailable(format!("failed to delete driver KV file: {e}"))
            })?;
        }
    }
    Ok(())
}

/// Deletes the upstream SQLite crypto database files from `store_dir` (idempotent).
pub fn destroy_crypto_store(store_dir: &Path) -> Result<(), NativeError> {
    if !store_dir.exists() {
        return Ok(());
    }
    let _lock = StoreLock::acquire(store_dir)?;
    for suffix in ["", "-wal", "-shm"] {
        let p = store_dir.join(format!("{CRYPTO_DB_FILENAME}{suffix}"));
        if p.exists() {
            fs::remove_file(&p).map_err(|e| {
                NativeError::store_unavailable(format!("failed to delete crypto store file: {e}"))
            })?;
        }
    }
    Ok(())
}
