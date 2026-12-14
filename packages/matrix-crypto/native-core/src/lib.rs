#![forbid(unsafe_code)]

pub mod error;
pub mod kv;
pub mod machine;
pub mod types;

pub use error::{NativeError, NativeErrorCode};
pub use kv::{
    CRYPTO_DB_FILENAME, NativeKvStore, StoreLock, crypto_store_exists, destroy_crypto_store,
    destroy_kv_store, destroy_store,
};
pub use machine::NativeMachine;
pub use types::*;
