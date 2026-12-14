use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Typed error codes matching `CoreErrorCode` in `packages/chat-crypto/src/core.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NativeErrorCode {
    ModuleStopped,
    InvalidArgument,
    RoomKeyNotShared,
    NotHybrid,
    SenderMismatch,
    MissingKey,
    DecryptionFailed,
    CrossSigningNotSetUp,
    OwnDeviceNotVerified,
    IdentityChanged,
    RetirementNotNeeded,
    KeysWaitingForUpload,
    SettingsWritten,
    UnknownVerification,
    StoreUnavailable,
    StoreIncomplete,
    WrongPassphrase,
    Failed,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("{code:?}: {message}")]
pub struct NativeError {
    pub code: NativeErrorCode,
    pub message: String,
    pub withheld_code: Option<String>,
}

impl NativeError {
    pub fn new(code: NativeErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), withheld_code: None }
    }

    pub fn with_withheld(
        code: NativeErrorCode,
        message: impl Into<String>,
        withheld_code: Option<String>,
    ) -> Self {
        Self { code, message: message.into(), withheld_code }
    }

    pub fn invalid_argument(message: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::InvalidArgument, message)
    }

    pub fn wrong_passphrase(message: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::WrongPassphrase, message)
    }

    pub fn store_unavailable(message: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::StoreUnavailable, message)
    }

    pub fn store_incomplete(message: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::StoreIncomplete, message)
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::new(NativeErrorCode::Failed, message)
    }
}
