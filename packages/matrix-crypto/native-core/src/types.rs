use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IdentityKeysDto {
    pub ed25519: String,
    pub curve25519: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenInfoDto {
    pub user_id: String,
    pub device_id: String,
    pub identity_keys: IdentityKeysDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncInputDto {
    pub to_device: Vec<Value>,
    pub changed: Vec<String>,
    pub left: Vec<String>,
    pub counts: BTreeMap<String, u64>,
    pub unused_fallback: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CoreToDeviceDto {
    Decrypted {
        event: Value,
        sender: String,
        #[serde(rename = "senderDevice")]
        sender_device: Option<String>,
    },
    Plaintext {
        event: Value,
    },
    Undecryptable {
        event: Value,
    },
    Invalid {
        event: Value,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingRequestDto {
    pub kind: String,
    pub id: Option<String>,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub txn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomEncryptionOptionsDto {
    #[serde(default)]
    pub only_allow_trusted_devices: bool,
    #[serde(default)]
    pub encrypt_state_events: bool,
    pub rotation_period_ms: Option<u64>,
    pub rotation_period_messages: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomEncryptionSettingsDto {
    pub algorithm: String,
    pub only_allow_trusted_devices: bool,
    pub encrypt_state_events: bool,
    pub rotation_period_ms: Option<u64>,
    pub rotation_period_messages: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShieldDto {
    pub color: String,
    pub code: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreDecryptedDto {
    pub event: Value,
    pub sender: String,
    pub sender_device: Option<String>,
    pub algorithm: String,
    pub trust: String,
    pub shield_strict: ShieldDto,
    pub shield_lax: ShieldDto,
    pub session_id: String,
    pub message_index: u32,
    pub sender_curve25519_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoreIdentityDto {
    pub own: bool,
    pub master_key: String,
    pub verified: bool,
    pub needs_approval: bool,
    pub verification_violation: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoreDeviceDto {
    pub device_id: String,
    pub display_name: Option<String>,
    pub signed_by_owner: bool,
    pub verified: bool,
    pub blacklisted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoreCrossSigningDto {
    pub has_master: bool,
    pub has_self_signing: bool,
    pub has_user_signing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreBootstrapDto {
    pub keys_upload: Option<OutgoingRequestDto>,
    pub signing_keys: OutgoingRequestDto,
    pub signatures: OutgoingRequestDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerificationEmojiDto {
    pub symbol: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoreVerificationDto {
    pub flow_id: String,
    pub other_user_id: String,
    pub other_device_id: Option<String>,
    pub we_started: bool,
    pub phase: String,
    pub emoji: Option<Vec<VerificationEmojiDto>>,
    pub qr_code: Option<String>,
    pub cancel_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestVerificationResultDto {
    pub flow_id: String,
    pub request: OutgoingRequestDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CorePrekeyHealthDto {
    pub needs_retirement: bool,
    pub waiting_for_upload: bool,
    pub waiting_reports: u64,
    pub rotation_held_back: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomKeyCountsDto {
    pub total: u64,
    pub backed_up: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KvWriteEntry {
    pub key: String,
    /// Base64-encoded bytes, or `None` to delete.
    pub value_base64: Option<String>,
}
