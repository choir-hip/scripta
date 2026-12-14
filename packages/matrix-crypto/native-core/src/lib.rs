#![forbid(unsafe_code)]

pub mod error;
pub mod kv;
pub mod machine;
mod read_only_store;
pub mod types;

pub use error::{NativeError, NativeErrorCode};
pub use kv::{
    CRYPTO_DB_FILENAME, NativeKvStore, STORE_READY_KEY, StoreLock, crypto_store_exists,
    destroy_crypto_store, destroy_kv_store, destroy_store, kv_store_exists,
};
pub use machine::NativeMachine;
pub use types::*;
