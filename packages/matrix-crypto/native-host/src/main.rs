#![forbid(unsafe_code)]

use std::{
    panic::AssertUnwindSafe,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::FutureExt;
use hybrid_crypto_core::{
    KvWriteEntry, NativeError, NativeErrorCode, NativeKvStore, NativeMachine,
    RoomEncryptionOptionsDto, SyncInputDto, destroy_kv_store, destroy_store,
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter, Stdout},
    sync::{Mutex, RwLock},
};
use zeroize::{Zeroize, Zeroizing};

/// Maximum NDJSON request line size (80 MiB, comfortably above Matrix's 64 MiB response cap).
const MAX_LINE_BYTES: usize = 80 * 1024 * 1024;

static STOPPED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RpcRequest {
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RpcError {
    code: NativeErrorCode,
    message: String,
    withheld_code: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RpcResponse {
    id: Value,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<RpcError>,
}

impl RpcResponse {
    fn success(id: Value, result: Value) -> Self {
        Self { id, ok: true, result: Some(result), error: None }
    }

    fn failure(id: Value, err: NativeError) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(RpcError {
                code: err.code,
                message: err.message,
                withheld_code: err.withheld_code,
            }),
        }
    }
}

#[derive(Default)]
struct HostState {
    kv: Option<(PathBuf, NativeKvStore)>,
    machine: Option<Arc<NativeMachine>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KvOpenParams {
    store_dir: String,
    #[serde(default)]
    read_only: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KvGetParams {
    key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KvSetParams {
    key: String,
    value_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KvPrefixParams {
    prefix: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KvBatchParams {
    entries: Vec<KvWriteEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoreDirParams {
    store_dir: String,
}

fn deserialize_zeroizing_opt<'de, D>(deserializer: D) -> Result<Option<Zeroizing<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(|opt| opt.map(Zeroizing::new))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenParams {
    store_dir: Option<String>,
    user_id: String,
    device_id: String,
    #[serde(default, deserialize_with = "deserialize_zeroizing_opt")]
    passphrase: Option<Zeroizing<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MarkSentParams {
    id: String,
    kind: String,
    response_body: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsersParams {
    users: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomIdParams {
    room_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetRoomEncryptionParams {
    room_id: String,
    options: RoomEncryptionOptionsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShareRoomKeyParams {
    room_id: String,
    users: Vec<String>,
    options: RoomEncryptionOptionsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptRoomEventParams {
    room_id: String,
    event_type: String,
    content_json: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptStateEventParams {
    room_id: String,
    event_type: String,
    state_key: String,
    content_json: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecryptRoomEventParams {
    room_id: String,
    event_json: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserIdParams {
    user_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestVerificationParams {
    user_id: String,
    device_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FlowParams {
    user_id: String,
    flow_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelVerificationParams {
    user_id: String,
    flow_id: String,
    code: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScanQrParams {
    user_id: String,
    flow_id: String,
    data_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RetireParams {
    force: bool,
}

enum LineRead {
    Line(Vec<u8>),
    Eof,
    TooLarge,
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<LineRead> {
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(if line.is_empty() { LineRead::Eof } else { LineRead::Line(line) });
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if line.len() + take > max_bytes {
                line.zeroize();
                reader.consume(take);
                return Ok(LineRead::TooLarge);
            }
            line.extend_from_slice(&available[..pos]);
            reader.consume(take);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(LineRead::Line(line));
        }
        let len = available.len();
        if line.len() + len > max_bytes {
            line.zeroize();
            return Ok(LineRead::TooLarge);
        }
        line.extend_from_slice(available);
        reader.consume(len);
    }
}

fn parse_params<T: for<'de> Deserialize<'de>>(params: Value) -> Result<T, NativeError> {
    serde_json::from_value(params)
        .map_err(|e| NativeError::invalid_argument(format!("invalid RPC params: {e}")))
}

fn to_json<T: Serialize>(value: T) -> Result<Value, NativeError> {
    serde_json::to_value(value).map_err(|e| NativeError::failed(format!("JSON encode failed: {e}")))
}

async fn require_machine(state: &RwLock<HostState>) -> Result<Arc<NativeMachine>, NativeError> {
    state
        .read()
        .await
        .machine
        .clone()
        .ok_or_else(|| NativeError::failed("machine is not open"))
}

async fn require_kv(state: &RwLock<HostState>) -> Result<NativeKvStore, NativeError> {
    state
        .read()
        .await
        .kv
        .as_ref()
        .map(|(_, kv)| kv.clone())
        .ok_or_else(|| NativeError::failed("KV store is not open"))
}

async fn dispatch(
    state: &RwLock<HostState>,
    method: &str,
    params: Value,
) -> Result<(Value, bool), NativeError> {
    if STOPPED.load(Ordering::SeqCst) {
        return Err(NativeError::new(
            NativeErrorCode::ModuleStopped,
            "native host stopped after panic",
        ));
    }

    match method {
        "shutdown" => {
            let mut guard = state.write().await;
            guard.machine = None;
            guard.kv = None;
            Ok((Value::Null, true))
        }
        "kv_open" => {
            let p: KvOpenParams = parse_params(params)?;
            let dir = PathBuf::from(&p.store_dir);
            let kv = if p.read_only {
                NativeKvStore::open_read_only(&dir)?
            } else {
                NativeKvStore::open(&dir, None)?
            };
            let canonical = kv
                .lock()
                .map(|l| l.canonical_dir().to_path_buf())
                .unwrap_or_else(|| std::fs::canonicalize(&dir).unwrap_or(dir));
            let mut guard = state.write().await;
            guard.kv = Some((canonical, kv));
            Ok((Value::Null, false))
        }
        "kv_close" => {
            let mut guard = state.write().await;
            guard.kv = None;
            Ok((Value::Null, false))
        }
        "kv_destroy" => {
            let p: StoreDirParams = parse_params(params)?;
            destroy_kv_store(Path::new(&p.store_dir))?;
            Ok((Value::Null, false))
        }
        "destroy_store" => {
            let p: StoreDirParams = parse_params(params)?;
            destroy_store(Path::new(&p.store_dir))?;
            Ok((Value::Null, false))
        }
        "kv_get" => {
            let p: KvGetParams = parse_params(params)?;
            let kv = require_kv(state).await?;
            let val = kv.get(&p.key)?.map(|bytes| STANDARD.encode(bytes));
            Ok((json!({ "valueBase64": val }), false))
        }
        "kv_set" => {
            let p: KvSetParams = parse_params(params)?;
            let kv = require_kv(state).await?;
            let bytes = STANDARD
                .decode(&p.value_base64)
                .map_err(|e| NativeError::invalid_argument(format!("invalid base64: {e}")))?;
            kv.set(&p.key, &bytes)?;
            Ok((Value::Null, false))
        }
        "kv_delete" => {
            let p: KvGetParams = parse_params(params)?;
            let kv = require_kv(state).await?;
            kv.delete(&p.key)?;
            Ok((Value::Null, false))
        }
        "kv_keys_with_prefix" => {
            let p: KvPrefixParams = parse_params(params)?;
            let kv = require_kv(state).await?;
            Ok((to_json(kv.keys_with_prefix(&p.prefix)?)?, false))
        }
        "kv_write_batch" => {
            let p: KvBatchParams = parse_params(params)?;
            let kv = require_kv(state).await?;
            let decoded = p
                .entries
                .into_iter()
                .map(|e| {
                    let bytes = match e.value_base64 {
                        Some(b64) => Some(STANDARD.decode(&b64).map_err(|err| {
                            NativeError::invalid_argument(format!("invalid base64: {err}"))
                        })?),
                        None => None,
                    };
                    Ok((e.key, bytes))
                })
                .collect::<Result<Vec<_>, NativeError>>()?;
            kv.write_batch(&decoded)?;
            Ok((Value::Null, false))
        }
        "kv_clear" => {
            let kv = require_kv(state).await?;
            kv.clear()?;
            Ok((Value::Null, false))
        }
        "open" => {
            let p: OpenParams = parse_params(params)?;
            let mut guard = state.write().await;
            if guard.machine.is_some() {
                return Err(NativeError::failed("machine is already open"));
            }
            let machine = match p.store_dir.as_deref() {
                Some(dir_str) => {
                    let existing_kv = guard.kv.as_ref().and_then(|(canon, kv)| {
                        if kv.is_read_only() || kv.lock().is_none() {
                            return None;
                        }
                        let req_canon = std::fs::canonicalize(dir_str).ok()?;
                        if *canon == req_canon {
                            Some(kv.clone())
                        } else {
                            None
                        }
                    });
                    NativeMachine::open_with_existing_kv(
                        Path::new(dir_str),
                        &p.user_id,
                        &p.device_id,
                        p.passphrase.as_deref().map(String::as_str),
                        existing_kv,
                    )
                    .await?
                }
                None => NativeMachine::open_in_memory(&p.user_id, &p.device_id).await?,
            };
            let info = machine.open_info();
            guard.machine = Some(Arc::new(machine));
            Ok((to_json(info)?, false))
        }
        "close" => {
            let mut guard = state.write().await;
            guard.machine = None;
            Ok((Value::Null, false))
        }
        "identity_keys" => {
            let m = require_machine(state).await?;
            Ok((to_json(m.identity_keys())?, false))
        }
        "receive_sync_changes" => {
            let input: SyncInputDto = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.receive_sync_changes(input).await?)?, false))
        }
        "outgoing_requests" => {
            let m = require_machine(state).await?;
            Ok((to_json(m.outgoing_requests().await?)?, false))
        }
        "mark_request_as_sent" => {
            let p: MarkSentParams = parse_params(params)?;
            let m = require_machine(state).await?;
            m.mark_request_as_sent(&p.id, &p.kind, &p.response_body).await?;
            Ok((Value::Null, false))
        }
        "update_tracked_users" => {
            let p: UsersParams = parse_params(params)?;
            let m = require_machine(state).await?;
            m.update_tracked_users(&p.users).await?;
            Ok((Value::Null, false))
        }
        "query_keys_for_users" => {
            let p: UsersParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.query_keys_for_users(&p.users).await?)?, false))
        }
        "get_missing_sessions" => {
            let p: UsersParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.get_missing_sessions(&p.users).await?)?, false))
        }
        "set_room_encryption" => {
            let p: SetRoomEncryptionParams = parse_params(params)?;
            let m = require_machine(state).await?;
            m.set_room_encryption(&p.room_id, p.options).await?;
            Ok((Value::Null, false))
        }
        "get_room_encryption" => {
            let p: RoomIdParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.get_room_encryption(&p.room_id).await?)?, false))
        }
        "share_room_key" => {
            let p: ShareRoomKeyParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.share_room_key(&p.room_id, &p.users, p.options).await?)?, false))
        }
        "encrypt_room_event" => {
            let p: EncryptRoomEventParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.encrypt_room_event(&p.room_id, &p.event_type, &p.content_json).await?)?, false))
        }
        "encrypt_state_event" => {
            let p: EncryptStateEventParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((
                to_json(
                    m.encrypt_state_event(&p.room_id, &p.event_type, &p.state_key, &p.content_json)
                        .await?,
                )?,
                false,
            ))
        }
        "discard_room_key" => {
            let p: RoomIdParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.discard_room_key(&p.room_id).await?)?, false))
        }
        "decrypt_room_event" => {
            let p: DecryptRoomEventParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.decrypt_room_event(&p.room_id, &p.event_json).await?)?, false))
        }
        "identity" => {
            let p: UserIdParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.identity(&p.user_id).await?)?, false))
        }
        "pin_identity" => {
            let p: UserIdParams = parse_params(params)?;
            let m = require_machine(state).await?;
            m.pin_identity(&p.user_id).await?;
            Ok((Value::Null, false))
        }
        "withdraw_verification" => {
            let p: UserIdParams = parse_params(params)?;
            let m = require_machine(state).await?;
            m.withdraw_verification(&p.user_id).await?;
            Ok((Value::Null, false))
        }
        "devices" => {
            let p: UserIdParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.devices(&p.user_id).await?)?, false))
        }
        "cross_signing_status" => {
            let m = require_machine(state).await?;
            Ok((to_json(m.cross_signing_status().await)?, false))
        }
        "bootstrap_cross_signing" => {
            let m = require_machine(state).await?;
            Ok((to_json(m.bootstrap_cross_signing().await?)?, false))
        }
        "request_missing_secrets" => {
            let m = require_machine(state).await?;
            Ok((to_json(m.request_missing_secrets().await?)?, false))
        }
        "request_verification" => {
            let p: RequestVerificationParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.request_verification(&p.user_id, &p.device_id).await?)?, false))
        }
        "verification" => {
            let p: FlowParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.verification(&p.user_id, &p.flow_id)?)?, false))
        }
        "accept_verification" => {
            let p: FlowParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.accept_verification(&p.user_id, &p.flow_id)?)?, false))
        }
        "start_sas" => {
            let p: FlowParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.start_sas(&p.user_id, &p.flow_id).await?)?, false))
        }
        "accept_sas" => {
            let p: FlowParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.accept_sas(&p.user_id, &p.flow_id)?)?, false))
        }
        "confirm_sas" => {
            let p: FlowParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.confirm_sas(&p.user_id, &p.flow_id).await?)?, false))
        }
        "cancel_verification" => {
            let p: CancelVerificationParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.cancel_verification(&p.user_id, &p.flow_id, p.code.as_deref())?)?, false))
        }
        "show_qr_code" => {
            let p: FlowParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.show_qr_code(&p.user_id, &p.flow_id).await?)?, false))
        }
        "scan_qr_code" => {
            let p: ScanQrParams = parse_params(params)?;
            let bytes = STANDARD
                .decode(&p.data_base64)
                .map_err(|e| NativeError::invalid_argument(format!("invalid QR base64: {e}")))?;
            let m = require_machine(state).await?;
            Ok((to_json(m.scan_qr_code(&p.user_id, &p.flow_id, &bytes).await?)?, false))
        }
        "confirm_qr_scanned" => {
            let p: FlowParams = parse_params(params)?;
            let m = require_machine(state).await?;
            Ok((to_json(m.confirm_qr_scanned(&p.user_id, &p.flow_id)?)?, false))
        }
        "prekey_health" => {
            let m = require_machine(state).await?;
            Ok((to_json(m.prekey_health().await?)?, false))
        }
        "retire_after_restore" => {
            let p: RetireParams = parse_params(params)?;
            let m = require_machine(state).await?;
            m.retire_after_restore(p.force).await?;
            Ok((Value::Null, false))
        }
        "room_key_counts" => {
            let m = require_machine(state).await?;
            Ok((to_json(m.room_key_counts().await?)?, false))
        }
        other => Err(NativeError::invalid_argument(format!("unknown RPC method: {other}"))),
    }
}

async fn write_response(
    writer: &Mutex<BufWriter<Stdout>>,
    resp: &RpcResponse,
) -> std::io::Result<()> {
    let mut json_line = serde_json::to_vec(resp).map_err(std::io::Error::other)?;
    json_line.push(b'\n');
    let mut guard = writer.lock().await;
    guard.write_all(&json_line).await?;
    guard.flush().await
}

#[tokio::main]
async fn main() {
    // Redacted panic hook: never emit secrets, passphrases, or payloads to stderr.
    std::panic::set_hook(Box::new(|_| {
        STOPPED.store(true, Ordering::SeqCst);
        let _ = std::io::Write::write_all(&mut std::io::stderr(), b"hybrid-crypto-host: panic\n");
    }));

    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = Arc::new(Mutex::new(BufWriter::new(tokio::io::stdout())));
    let state = Arc::new(RwLock::new(HostState::default()));

    let mut reader = stdin;
    loop {
        match read_bounded_line(&mut reader, MAX_LINE_BYTES).await {
            Ok(LineRead::Eof) => break,
            Ok(LineRead::TooLarge) => {
                let _ = write_response(
                    &stdout,
                    &RpcResponse::failure(
                        Value::Null,
                        NativeError::invalid_argument("RPC frame exceeded maximum size"),
                    ),
                )
                .await;
                break;
            }
            Ok(LineRead::Line(mut bytes)) => {
                if bytes.is_empty() {
                    continue;
                }
                let parsed = serde_json::from_slice::<RpcRequest>(&bytes);
                bytes.zeroize();
                let req = match parsed {
                    Ok(r) => r,
                    Err(e) => {
                        let _ = write_response(
                            &stdout,
                            &RpcResponse::failure(
                                Value::Null,
                                NativeError::invalid_argument(format!("malformed RPC JSON: {e}")),
                            ),
                        )
                        .await;
                        continue;
                    }
                };
                let id = req.id.clone();
                let outcome = AssertUnwindSafe(dispatch(&state, &req.method, req.params))
                    .catch_unwind()
                    .await;
                let (resp, should_exit) = match outcome {
                    Ok(Ok((val, exit_now))) => (RpcResponse::success(id, val), exit_now),
                    Ok(Err(err)) => {
                        let exit_now = err.code == NativeErrorCode::ModuleStopped;
                        (RpcResponse::failure(id, err), exit_now)
                    }
                    Err(_) => {
                        STOPPED.store(true, Ordering::SeqCst);
                        (
                            RpcResponse::failure(
                                id,
                                NativeError::new(
                                    NativeErrorCode::ModuleStopped,
                                    "native host panicked",
                                ),
                            ),
                            true,
                        )
                    }
                };
                if write_response(&stdout, &resp).await.is_err() || should_exit {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    let mut guard = state.write().await;
    guard.machine = None;
    guard.kv = None;
}
